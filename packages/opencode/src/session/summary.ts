import { Effect, Layer, Context, Schema, DateTime, Option, Scope, Exit } from "effect"
import { Bus } from "@/bus"
import { SyncEvent } from "@/sync"
import { SessionEvent } from "@/v2/session-event"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage/storage"
import { InstanceState } from "@/effect/instance-state"
import { zod } from "@opencode-ai/core/effect-zod"
import { withStatics } from "@opencode-ai/core/schema"
import * as Log from "@opencode-ai/core/util/log"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { SessionID, MessageID } from "./schema"

const log = Log.create({ service: "session.summary" })

function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = input.slice(1, -1)
  const bytes: number[] = []

  for (let i = 0; i < body.length; i++) {
    const char = body[i]!
    if (char !== "\\") {
      bytes.push(char.charCodeAt(0))
      continue
    }

    const next = body[i + 1]
    if (!next) {
      bytes.push("\\".charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      const chunk = body.slice(i + 1, i + 4)
      const match = chunk.match(/^[0-7]{1,3}/)
      if (!match) {
        bytes.push(next.charCodeAt(0))
        i++
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i += match[0].length
      continue
    }

    const escaped =
      next === "n"
        ? "\n"
        : next === "r"
          ? "\r"
          : next === "t"
            ? "\t"
            : next === "b"
              ? "\b"
              : next === "f"
                ? "\f"
                : next === "v"
                  ? "\v"
                  : next === "\\" || next === '"'
                    ? next
                    : undefined

    bytes.push((escaped ?? next).charCodeAt(0))
    i++
  }

  return Buffer.from(bytes).toString()
}

function normalize(diffs: Snapshot.FileDiff[]) {
  return diffs.map((item) => {
    if (item.file === undefined) return item
    const file = unquoteGitPath(item.file)
    if (file === item.file) return item
    return { ...item, file }
  })
}

export interface Stats {
  calls: number
  commits: number
  diffPairs: string[]
}

export interface Interface {
  readonly summarize: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<void>
  readonly diff: (input: { sessionID: SessionID; messageID?: MessageID }) => Effect.Effect<Snapshot.FileDiff[]>
  readonly computeDiff: (input: { messages: MessageV2.WithParts[] }) => Effect.Effect<Snapshot.FileDiff[]>
  readonly stats: () => Effect.Effect<Stats>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSummary") {}

type CoalesceState = {
  scope: Scope.Closeable
  pending: Map<SessionID, MessageID>
  running: Set<SessionID>
  stats: Stats
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const snapshot = yield* Snapshot.Service
    const storage = yield* Storage.Service
    const bus = yield* Bus.Service
    const sync = yield* SyncEvent.Service

    const coalesce = yield* InstanceState.make<CoalesceState>(
      Effect.fn("SessionSummary.coalesce")(function* () {
        const state: CoalesceState = {
          scope: yield* Scope.make(),
          pending: new Map(),
          running: new Set(),
          stats: { calls: 0, commits: 0, diffPairs: [] },
        }
        yield* Effect.addFinalizer(() =>
          Scope.close(state.scope, Exit.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                state.pending.clear()
                state.running.clear()
                state.stats.calls = 0
                state.stats.commits = 0
                state.stats.diffPairs.length = 0
              }),
            ),
          ),
        )
        return state
      }),
    )

    const computeDiff = Effect.fn("SessionSummary.computeDiff")(function* (input: { messages: MessageV2.WithParts[] }) {
      let from: string | undefined
      let to: string | undefined
      for (const item of input.messages) {
        if (!from) {
          for (const part of item.parts) {
            if (part.type === "step-start" && part.snapshot) {
              from = part.snapshot
              break
            }
          }
        }
        for (const part of item.parts) {
          if (part.type === "step-finish" && part.snapshot) to = part.snapshot
        }
      }
      if (from && to && from !== to) {
        const state = yield* InstanceState.get(coalesce)
        state.stats.diffPairs.push(`${from}:${to}`)
        return yield* snapshot.diffFull(from, to)
      }
      return []
    })

    const diffFull = Effect.fnUntraced(function* (from: string, to: string) {
      const state = yield* InstanceState.get(coalesce)
      state.stats.diffPairs.push(`${from}:${to}`)
      return yield* snapshot.diffFull(from, to)
    })

    const commit = Effect.fn("SessionSummary.commit")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      if (!MessageV2.hasMessages(input.sessionID)) return

      const { from, to } = MessageV2.boundarySnapshots(input.sessionID)
      const diffs = from && to && from !== to ? normalize(yield* diffFull(from, to)) : []
      const cached = yield* storage.read<Snapshot.FileDiff[]>(["session_diff", input.sessionID]).pipe(Effect.option)
      const changed = Option.isNone(cached) || JSON.stringify(normalize(cached.value)) !== JSON.stringify(diffs)

      const messages = MessageV2.messagesForSummary(input)
      const target = messages.find((m) => m.info.id === input.messageID)
      const msgDiffs = target && target.info.role === "user" ? yield* computeDiff({ messages }) : []

      // Keep all side effects in one uninterruptible region so an aborted turn
      // cannot leave session summary totals ahead of the cached diff/events.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (changed) {
            const state = yield* InstanceState.get(coalesce)
            state.stats.commits++
            yield* storage.write(["session_diff", input.sessionID], diffs).pipe(Effect.ignore)
            yield* sessions.setSummary({
              sessionID: input.sessionID,
              summary: {
                additions: diffs.reduce((sum, x) => sum + x.additions, 0),
                deletions: diffs.reduce((sum, x) => sum + x.deletions, 0),
                files: diffs.length,
              },
            })
            yield* bus.publish(Session.Event.Diff, { sessionID: input.sessionID, diff: diffs })
            // Native V2 lifecycle emission is published alongside the V1 event
            yield* sync.run(SessionEvent.DiffUpdated.Sync, {
              sessionID: input.sessionID,
              timestamp: DateTime.makeUnsafe(Date.now()),
              diff: diffs,
            })
          }
          if (target && target.info.role === "user") {
            if (JSON.stringify(target.info.summary?.diffs ?? []) !== JSON.stringify(msgDiffs)) {
              target.info.summary = { ...target.info.summary, diffs: msgDiffs }
              yield* sessions.updateMessage(target.info)
            }
          }
        }),
      )
    })

    // Coalesces all summarize requests for a session into a single worker.
    // A request arriving while a commit is in flight replaces the pending
    // target so the final boundaries are computed once after the last step.
    const summarize = Effect.fn("SessionSummary.summarize")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
    }) {
      const state = yield* InstanceState.get(coalesce)
      state.stats.calls++
      state.pending.set(input.sessionID, input.messageID)
      if (state.running.has(input.sessionID)) return
      state.running.add(input.sessionID)
      yield* Effect.gen(function* () {
        while (true) {
          const messageID = state.pending.get(input.sessionID)
          if (!messageID) return
          state.pending.delete(input.sessionID)
          yield* commit({ sessionID: input.sessionID, messageID }).pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                log.error("summarize failed", { sessionID: input.sessionID, cause })
              }),
            ),
          )
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            state.running.delete(input.sessionID)
          }),
        ),
        Effect.forkIn(state.scope),
      )
    })

    const diff = Effect.fn("SessionSummary.diff")(function* (input: { sessionID: SessionID; messageID?: MessageID }) {
      // Session.diff backfills the cache from snapshot boundaries on a miss,
      // which keeps cold HTTP /session/:id/diff reads authoritative.
      return normalize(yield* sessions.diff(input.sessionID))
    })

    const stats = Effect.fn("SessionSummary.stats")(function* () {
      const state = yield* InstanceState.get(coalesce)
      return { ...state.stats, diffPairs: [...state.stats.diffPairs] }
    })

    return Service.of({ summarize, diff, computeDiff, stats })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(Storage.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(SyncEvent.defaultLayer),
  ),
)

export const DiffInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type DiffInput = Schema.Schema.Type<typeof DiffInput>

export * as SessionSummary from "./summary"
