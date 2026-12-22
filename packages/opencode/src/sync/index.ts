import { Database } from "@/storage/db"
import { eq } from "drizzle-orm"
import { GlobalBus } from "@/bus/global"
import { Bus as ProjectBus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import type { InstanceContext } from "@/project/instance"
import { EventSequenceTable, EventTable } from "./event.sql"
import type { WorkspaceID } from "@/control-plane/schema"
import { EventID } from "./schema"
import { Flag } from "@opencode-ai/core/flag/flag"
import * as Log from "@opencode-ai/core/util/log"
import { Context, DateTime, Effect, Layer, Schema as EffectSchema } from "effect"
import type { DeepMutable } from "@opencode-ai/core/schema"
import { makeRuntime } from "@/effect/run-service"
import { serviceUse } from "@/effect/service-use"
import { InstanceState } from "@/effect/instance-state"
import { errorData } from "@/util/error"

// Keep `Event["data"]` mutable because projectors mutate the persisted shape
// when writing to the database. Bus payloads (`Properties`) stay readonly —
// subscribers only read.

export type Definition<
  Type extends string = string,
  Schema extends EffectSchema.Top = EffectSchema.Top,
  BusSchema extends EffectSchema.Top = Schema,
> = {
  type: Type
  version: number
  aggregate: string
  schema: Schema
  // Bus event payload schema. Defaults to `schema` unless `busSchema` was
  // passed at definition time (see `session.updated`, whose projector
  // expands the persisted data to a `{ sessionID, info }` bus payload).
  properties: BusSchema
  // Reconstructs the type form of persisted data before it reaches the
  // projector. `EventTable` stores the encoded form, so replayed rows are fed
  // back through this hook to restore things like `DateTime` instances that
  // JSON serialization flattened. Live runs pass already-typed data, so the
  // hook must be idempotent.
  readonly revive?: (data: unknown) => unknown
  // When false the event is broadcast live (projection + bus/SSE) but never
  // written to `EventTable`/`EventSequenceTable` — it vanishes on replay.
  // For high-frequency delta events where a durable End/success event carries
  // the full result anyway; recording one row per streamed token would grow
  // the log without bound.
  readonly persist?: boolean
}

export type Event<Def extends Definition = Definition> = {
  id: string
  seq: number
  aggregateID: string
  data: DeepMutable<EffectSchema.Schema.Type<Def["schema"]>>
}

export type Properties<Def extends Definition = Definition> = EffectSchema.Schema.Type<Def["properties"]>

export type SerializedEvent<Def extends Definition = Definition> = Event<Def> & { type: string }

type ProjectorFunc = (db: Database.TxOrDb, data: unknown, event: Event) => void
type ConvertEvent = (type: string, data: Event["data"]) => unknown | Promise<unknown>
type PublishContext = {
  instance?: InstanceContext
  workspace?: WorkspaceID
}

export interface Interface {
  readonly run: <Def extends Definition>(
    def: Def,
    data: Event<Def>["data"],
    options?: { publish?: boolean },
  ) => Effect.Effect<void>
  // Emits several events atomically: every seq read + projection shares one
  // "immediate" transaction, so a crash can never leave a prefix applied.
  // Entry defs may differ per slot; data is typed against its own def.
  readonly runBatch: <const Defs extends readonly [Definition, ...Definition[]]>(
    entries: { readonly [K in keyof Defs]: { readonly def: Defs[K]; readonly data: Event<Defs[K]>["data"] } },
    options?: { publish?: boolean },
  ) => Effect.Effect<void>
  readonly replay: (
    event: SerializedEvent,
    options?: { publish: boolean; ownerID?: string },
  ) => Effect.Effect<"applied" | "duplicate" | "fenced">
  readonly replayAll: (
    events: SerializedEvent[],
    options?: { publish: boolean; ownerID?: string },
  ) => Effect.Effect<string | undefined>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SyncEvent") {}

// Signals an expected, client-caused validation failure (unknown event type,
// sequence mismatch, cross-aggregate batch) thrown inside Effect generators.
// HTTP handlers use `instanceof` to map these to a declared 400 while letting
// infrastructure faults keep their sanitized 500; do not rename or replace
// with a plain Error.
export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SyncValidationError"
  }
}

export const layer = Layer.effect(Service)(
  Effect.gen(function* () {
    const replay: Interface["replay"] = Effect.fn("SyncEvent.replay")(function* (event, options) {
      const def = registry.get(event.type)
      if (!def) {
        throw new ValidationError(`Unknown event type: ${event.type}`)
      }

      const publish = !!options?.publish
      const context = publish
        ? {
            instance: yield* InstanceState.context,
            workspace: yield* InstanceState.workspaceID,
          }
        : undefined

      // Like `run()` below, the seq read and the apply must share one
      // "immediate" transaction. Concurrent replay sources (SSE loop, HTTP
      // /sync/replay, reconnect history) could otherwise both pass the gap
      // check and drop or double-apply events for the same aggregate.
      let status: "applied" | "duplicate" | "fenced" = "duplicate"
      Database.transaction(
        (tx) => {
          const row = tx
            .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, event.aggregateID))
            .get()

          const latest = row?.seq ?? -1
          if (event.seq <= latest) {
            status = "duplicate"
            return
          }

          if (row?.ownerID && row.ownerID !== options?.ownerID) {
            log.warn("sync replay fenced by sequence owner", {
              aggregateID: event.aggregateID,
              ownerID: row.ownerID,
              callerOwnerID: options?.ownerID ?? null,
            })
            status = "fenced"
            return
          }

          const expected = latest + 1
          if (event.seq !== expected) {
            throw new ValidationError(
              `Sequence mismatch for aggregate "${event.aggregateID}": expected ${expected}, got ${event.seq}`,
            )
          }

          process(def, event, { publish, context })
          status = "applied"
        },
        {
          behavior: "immediate",
        },
      )
      return status
    })

    const replayAll: Interface["replayAll"] = Effect.fn("SyncEvent.replayAll")(function* (events, options) {
      const source = events[0]?.aggregateID
      if (!source) return undefined
      if (events.some((item) => item.aggregateID !== source)) {
        throw new ValidationError("Replay events must belong to the same session")
      }
      const start = events[0].seq
      for (const [i, item] of events.entries()) {
        const seq = start + i
        if (item.seq !== seq) {
          throw new ValidationError(`Replay sequence mismatch at index ${i}: expected ${seq}, got ${item.seq}`)
        }
      }
      for (const item of events) {
        const result = yield* replay(item, options)
        if (result === "fenced") {
          throw new ValidationError(
            `Replay fenced by sequence owner for aggregate "${item.aggregateID}" at seq ${item.seq}`,
          )
        }
      }
      return source
    })

    const run: Interface["run"] = Effect.fn("SyncEvent.run")(function* (def, data, options) {
      const agg = (data as Record<string, string>)[def.aggregate]
      // This should never happen: we've enforced it via typescript in
      // the definition
      if (agg == null) {
        throw new Error(`SyncEvent.run: "${def.aggregate}" required but not found: ${JSON.stringify(data)}`)
      }

      if (def.version !== versions.get(def.type)) {
        throw new Error(`SyncEvent.run: running old versions of events is not allowed: ${def.type}`)
      }

      const { publish = true } = options || {}
      const context = publish
        ? {
            instance: yield* InstanceState.context,
            workspace: yield* InstanceState.workspaceID,
          }
        : undefined

      // Note that this is an "immediate" transaction which is critical.
      // We need to make sure we can safely read and write with nothing
      // else changing the data from under us
      Database.transaction(
        (tx) => {
          const id = EventID.ascending()
          const row = tx
            .select({ seq: EventSequenceTable.seq })
            .from(EventSequenceTable)
            .where(eq(EventSequenceTable.aggregate_id, agg))
            .get()
          const seq = row?.seq != null ? row.seq + 1 : 0

          const event = { id, seq, aggregateID: agg, data }
          process(def, event, { publish, context })
        },
        {
          behavior: "immediate",
        },
      )
    })

    const runBatch: Interface["runBatch"] = Effect.fn("SyncEvent.runBatch")(function* (entries, options) {
      // Validate every entry up-front (mirroring run()) so a validation defect
      // can never abort the shared transaction halfway through the batch.
      for (const entry of entries) {
        const agg = (entry.data as Record<string, string>)[entry.def.aggregate]
        if (agg == null) {
          throw new Error(
            `SyncEvent.runBatch: "${entry.def.aggregate}" required but not found: ${JSON.stringify(entry.data)}`,
          )
        }
        if (entry.def.version !== versions.get(entry.def.type)) {
          throw new Error(`SyncEvent.runBatch: running old versions of events is not allowed: ${entry.def.type}`)
        }
      }

      const { publish = true } = options || {}
      const context = publish
        ? {
            instance: yield* InstanceState.context,
            workspace: yield* InstanceState.workspaceID,
          }
        : undefined

      // One "immediate" transaction for the whole batch. Each per-event seq
      // read + projection joins it (Database.transaction reuses the ambient
      // tx), matching run()'s per-event guarantees while keeping the batch
      // atomic with respect to concurrent writers.
      Database.transaction(
        (tx) => {
          for (const entry of entries as readonly { def: Definition; data: Event<Definition>["data"] }[]) {
            const agg = (entry.data as Record<string, string>)[entry.def.aggregate]
            const id = EventID.ascending()
            const row = tx
              .select({ seq: EventSequenceTable.seq })
              .from(EventSequenceTable)
              .where(eq(EventSequenceTable.aggregate_id, agg))
              .get()
            const seq = row?.seq != null ? row.seq + 1 : 0
            const event = { id, seq, aggregateID: agg, data: entry.data }
            process(entry.def, event, { publish, context })
          }
        },
        {
          behavior: "immediate",
        },
      )
    })

    const remove: Interface["remove"] = Effect.fn("SyncEvent.remove")(function* (aggregateID) {
      Database.transaction((tx) => {
        tx.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
        tx.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
      })
    })

    return Service.of({
      run,
      runBatch,
      replay,
      replayAll,
      remove,
    })
  }),
)

export const defaultLayer = layer

export const use = serviceUse(Service)

const runtime = makeRuntime(Service, defaultLayer)

export const registry = new Map<string, Definition>()
let projectors: Map<Definition, ProjectorFunc> | undefined
const versions = new Map<string, number>()
let frozen = false
let convertEvent: ConvertEvent
const log = Log.create({ service: "sync" })

export function reset() {
  frozen = false
  projectors = undefined
  convertEvent = (_, data) => data
}

export function init(input: { projectors: Array<[Definition, ProjectorFunc]>; convertEvent?: ConvertEvent }) {
  projectors = new Map(input.projectors)

  // Install all the latest event defs to the bus. We only ever emit
  // latest versions from code, and keep around old versions for
  // replaying. Replaying does not go through the bus, and it
  // simplifies the bus to only use unversioned latest events
  for (let [type, version] of versions.entries()) {
    let def = registry.get(versionedType(type, version))!

    BusEvent.define(def.type, def.properties)
  }

  // Freeze the system so it clearly errors if events are defined
  // after `init` which would cause bugs
  frozen = true
  convertEvent = input.convertEvent ?? ((_, data) => data)
}

export function versionedType<A extends string>(type: A): A
export function versionedType<A extends string, B extends number>(type: A, version: B): `${A}/${B}`
export function versionedType(type: string, version?: number) {
  return version ? `${type}.${version}` : type
}

export function define<
  Type extends string,
  Agg extends string,
  Schema extends EffectSchema.Top,
  BusSchema extends EffectSchema.Top = Schema,
>(input: {
  type: Type
  version: number
  aggregate: Agg
  schema: Schema
  busSchema?: BusSchema
  revive?: (data: unknown) => unknown
  persist?: boolean
}): Definition<Type, Schema, BusSchema> {
  if (frozen) {
    throw new Error("Error defining sync event: sync system has been frozen")
  }

  const def = {
    type: input.type,
    version: input.version,
    aggregate: input.aggregate,
    schema: input.schema,
    properties: (input.busSchema ?? input.schema) as BusSchema,
    revive: input.revive,
    persist: input.persist ?? true,
  }

  versions.set(def.type, Math.max(def.version, versions.get(def.type) || 0))

  registry.set(versionedType(def.type, def.version), def)

  return def
}

/**
 * Registers a projector for a sync event. Projectors MUST read the `data`
 * argument — the revived, canonical-form payload `process()` passes — and not
 * `event.data`, which is the raw pre-revival value on replay and would bypass
 * `def.revive`. `projectors-next.ts` already complies.
 */
export function project<Def extends Definition>(
  def: Def,
  func: (db: Database.TxOrDb, data: Event<Def>["data"], event: Event<Def>) => void,
): [Definition, ProjectorFunc] {
  return [def, func as ProjectorFunc]
}

/**
 * Recursively converts `DateTime` instances to epoch millis so event payloads
 * are JSON-safe on the wire AND in storage. Used at two seams: the publish path
 * (`process()`) so the SSE payload matches the declared schemas, and the
 * `EventTable` insert so persisted rows round-trip exactly (raw `DateTime`
 * `toJSON`s to an ISO string, which projectors cannot rebuild a `DateTime.Utc`
 * from — `def.revive` handles replay). The declared V2 event schemas type
 * timestamps as `V2Schema.DateTimeUtcFromMillis` (millis), but `SyncEvent.run`
 * receives raw `DateTime` values. Deliberately NOT a full schema encode:
 * `encodeUnknownSync` strips fields the schema doesn't declare, which would drop
 * undeclared payload fields V1 consumers read.
 */
export function encodeDateTimes(value: unknown): unknown {
  if (DateTime.isDateTime(value)) return DateTime.toEpochMillis(value)
  if (Array.isArray(value)) return value.map(encodeDateTimes)
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeDateTimes(item)]))
  }
  return value
}

function process<Def extends Definition>(
  def: Def,
  event: Event<Def>,
  options: { publish: boolean; context?: PublishContext },
) {
  if (projectors == null) {
    throw new Error("No projectors available. Call `SyncEvent.init` to install projectors")
  }

  const projector = projectors.get(def)
  if (!projector) {
    throw new Error(`Projector not found for event: ${def.type}`)
  }

  // Reconstruct the type form the projector expects. Live runs hand us typed
  // data (the hook is a no-op); replayed rows carry the encoded form (e.g.
  // ISO-reserialized `DateTime`s) and are revived here. Everything downstream
  // — projector, storage, publish — derives from this one value.
  const data = def.revive ? def.revive(event.data) : event.data

  Database.transaction((tx) => {
    projector(tx, data, event)

    if (Flag.OPENCODE_EXPERIMENTAL_WORKSPACES && def.persist !== false) {
      tx.insert(EventSequenceTable)
        .values({
          aggregate_id: event.aggregateID,
          seq: event.seq,
        })
        .onConflictDoUpdate({
          target: EventSequenceTable.aggregate_id,
          set: { seq: event.seq },
        })
        .run()
      tx.insert(EventTable)
        .values({
          id: event.id,
          seq: event.seq,
          aggregate_id: event.aggregateID,
          type: versionedType(def.type, def.version),
          data: encodeDateTimes(data) as Record<string, unknown>,
        })
        .run()
    }

    // Publishes are post-commit best-effort: the event is already recorded,
    // so a throwing bus/GlobalBus listener must not fail `run` (the caller may
    // be mid-LLM-step) nor skip subsequent work. Isolation lives here — not
    // only in Database.runEffects — because a defect thrown inside the bus
    // runtime's fiber can resurface asynchronously past the caller's try/catch.
    Database.effect(() => {
      if (!options?.publish) return
      try {
        if (!options.context?.instance) {
          throw new Error("SyncEvent.process: publish requires instance context")
        }

        const result = convertEvent(def.type, data)
        // EventTable stores the encoded form (epoch millis). Raw `DateTime`
        // instances do NOT round-trip (`toJSON` → ISO string); `def.revive`
        // reconstructs the type form for projectors on replay.
        const publish = (data: unknown) =>
          ProjectBus.publish(def, encodeDateTimes(data) as Properties<Def>, { id: event.id })
        // ProjectBus.publish is a runPromise wrapper: it always returns a
        // promise, so both branches need the rejection guard (an async
        // convertEvent adds a stage before publish).
        const published = result instanceof Promise ? result.then(publish) : Promise.resolve(publish(result))
        published.catch((error) =>
          log.error("event publish failed", { type: def.type, id: event.id, error: errorData(error) }),
        )

        GlobalBus.emit("event", {
          directory: options.context.instance.directory,
          project: options.context.instance.project.id,
          workspace: options.context.workspace,
          payload: {
            type: "sync",
            syncEvent: {
              type: versionedType(def.type, def.version),
              ...event,
            },
          },
        })
      } catch (error) {
        log.error("event publish failed", { type: def.type, id: event.id, error: errorData(error) })
      }
    })
  })
}

export function replay(event: SerializedEvent, options?: { publish: boolean; ownerID?: string }) {
  return runtime.runSync((sync) => sync.replay(event, options))
}

export function replayAll(events: SerializedEvent[], options?: { publish: boolean; ownerID?: string }) {
  return runtime.runSync((sync) => sync.replayAll(events, options))
}

export function run<Def extends Definition>(def: Def, data: Event<Def>["data"], options?: { publish?: boolean }) {
  return runtime.runSync((sync) => sync.run(def, data, options))
}

export function remove(aggregateID: string) {
  return runtime.runSync((sync) => sync.remove(aggregateID))
}

export function claim(aggregateID: string, ownerID: string) {
  Database.use((db) =>
    db
      .update(EventSequenceTable)
      .set({ owner_id: ownerID })
      .where(eq(EventSequenceTable.aggregate_id, aggregateID))
      .run(),
  )
}

// Declares the GlobalBus wire shape, which is the nested sync envelope from
// `process()` below (`{ type: "sync", syncEvent: { type, id, seq, ... } }`).
// The SSE handler stringifies raw GlobalBus events with no runtime encode
// step, so the envelope fields must mirror the emitter — this feeds the
// `/global/event` OpenAPI schema and the generated SDK types. (`data`
// reuses `def.schema` as before; raw DateTime instances can still reach the
// wire encoded as ISO strings on the live path — pre-existing, see
// `encodeDateTimes` for the storage-side handling.)
export function effectPayloads() {
  return registry
    .entries()
    .map(([type, def]) =>
      EffectSchema.Struct({
        type: EffectSchema.Literal("sync"),
        syncEvent: EffectSchema.Struct({
          type: EffectSchema.Literal(type),
          id: EffectSchema.String,
          seq: EffectSchema.Finite,
          aggregateID: EffectSchema.String,
          data: def.schema,
        }),
      }).annotate({ identifier: `SyncEvent.${type}` }),
    )
    .toArray()
}

export * as SyncEvent from "."
