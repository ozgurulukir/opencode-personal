import { and, asc, eq, gt, lte } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { Database } from "@/storage/db"
import { MessageV2 } from "./message-v2"
import { MessageID, PartID, SessionID } from "./schema"
import { MessageTable, PartTable, SessionHistoryChangeTable, SessionRevisionTable, SessionTable } from "./session.sql"

// Bounded per-instance LRU. Sessions outside the window are reloaded from the
// DB on next access; their revision/change rows remain authoritative in SQLite.
const MAX_SESSIONS = 16
// Above this many changes, a full reload is cheaper than patching one row at a
// time (and bounds the change-log scan). The migration's retention sweep keeps
// at most this many rows per session.
const MAX_PATCH_CHANGES = 500
const EMPTY: readonly MessageV2.WithParts[] = Object.freeze([])

export interface Stats {
  hits: number
  misses: number
  messagesHydrated: number
  partsHydrated: number
  entries: number
}

export interface Interface {
  /** Chronological (ascending MessageID) full history. */
  readonly read: (sessionID: SessionID) => Effect.Effect<readonly MessageV2.WithParts[]>
  /** Newest `limit` messages in chronological order, bounded on a cold load. */
  readonly tail: (sessionID: SessionID, limit: number) => Effect.Effect<readonly MessageV2.WithParts[]>
  /** Cached `filterCompacted` view in model-consumption order. */
  readonly compacted: (sessionID: SessionID) => Effect.Effect<readonly MessageV2.WithParts[]>
  readonly revision: (sessionID: SessionID) => Effect.Effect<number>
  readonly get: (input: { sessionID: SessionID; messageID: MessageID }) => Effect.Effect<MessageV2.WithParts | undefined>
  readonly invalidate: (sessionID: SessionID) => Effect.Effect<void>
  readonly stats: () => Effect.Effect<Stats>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionHistory") {}

type MessageRecord = {
  info: MessageV2.Info
  parts: Map<PartID, MessageV2.Part>
  unsorted?: boolean
}

type Entry = {
  revision: number
  messages: Map<MessageID, MessageRecord>
  chronological: readonly MessageV2.WithParts[] | undefined
  compacted: { revision: number; value: readonly MessageV2.WithParts[] } | undefined
  unsorted?: boolean
  /** True when `messages` holds only the newest tail, not full history. */
  partial?: boolean
}

type State = {
  entries: Map<SessionID, Entry>
  stats: Stats
}

type Change = typeof SessionHistoryChangeTable.$inferSelect

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

function materialize(record: MessageRecord): MessageV2.WithParts {
  const parts = Array.from(record.parts.values())
  if (record.unsorted) parts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const result: MessageV2.WithParts = { info: record.info, parts }
  Object.freeze(result.parts)
  Object.freeze(result)
  return result
}

function chronological(entry: Entry): readonly MessageV2.WithParts[] {
  if (!entry.chronological) {
    const items = Array.from(entry.messages.values(), materialize)
    if (entry.unsorted) items.sort((a, b) => (a.info.id < b.info.id ? -1 : a.info.id > b.info.id ? 1 : 0))
    entry.unsorted = false
    for (const record of entry.messages.values()) record.unsorted = false
    entry.chronological = Object.freeze(items)
  }
  return entry.chronological
}

function dbRevision(sessionID: SessionID): number {
  return (
    Database.use((db) =>
      db
        .select({ revision: SessionRevisionTable.revision })
        .from(SessionRevisionTable)
        .where(eq(SessionRevisionTable.session_id, sessionID))
        .get(),
    )?.revision ?? 0
  )
}

function sessionExists(sessionID: SessionID): boolean {
  return (
    Database.use((db) =>
      db.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
    ) !== undefined
  )
}

function hydrate(items: readonly MessageV2.WithParts[], state: State): Map<MessageID, MessageRecord> {
  const messages = new Map<MessageID, MessageRecord>()
  for (const item of items) {
    state.stats.messagesHydrated++
    const parts = new Map<PartID, MessageV2.Part>()
    for (const p of item.parts) {
      state.stats.partsHydrated++
      parts.set(p.id, freeze(p))
    }
    messages.set(item.info.id, { info: freeze(item.info), parts })
  }
  return messages
}

function pruneChanges(sessionID: SessionID, revision: number) {
  Database.use((db) =>
    db
      .delete(SessionHistoryChangeTable)
      .where(
        and(eq(SessionHistoryChangeTable.session_id, sessionID), lte(SessionHistoryChangeTable.revision, revision)),
      )
      .run(),
  )
}

// `current` is read before streaming so it is a conservative lower bound: a
// write committing mid-stream leaves `entry.revision` below the DB revision and
// is picked up by the next refresh instead of permanently poisoning the cache.
function loadAll(sessionID: SessionID, current: number, state: State): Entry {
  state.stats.misses++
  const items = Array.from(MessageV2.stream(sessionID)).reverse()
  const entry: Entry = {
    revision: current,
    messages: hydrate(items, state),
    chronological: undefined,
    compacted: undefined,
  }
  pruneChanges(sessionID, current)
  return entry
}

function loadTail(sessionID: SessionID, current: number, limit: number, state: State): Entry {
  state.stats.misses++
  const { items, more } = MessageV2.page({ sessionID, limit })
  const entry: Entry = {
    revision: current,
    messages: hydrate(items, state),
    chronological: undefined,
    compacted: undefined,
    partial: more,
  }
  pruneChanges(sessionID, current)
  return entry
}

function loadParts(messageID: MessageID, state: State): Map<PartID, MessageV2.Part> {
  const rows = Database.use((db) =>
    db.select().from(PartTable).where(eq(PartTable.message_id, messageID)).orderBy(PartTable.id).all(),
  )
  const result = new Map<PartID, MessageV2.Part>()
  for (const row of rows) {
    state.stats.partsHydrated++
    result.set(row.id, freeze(MessageV2.part(row)))
  }
  return result
}

function applyChanges(sessionID: SessionID, entry: Entry, changes: Change[], current: number, state: State) {
  for (const change of changes) {
    if (change.table_name === "message") {
      const id = MessageID.make(change.row_id)
      if (change.op === "delete") {
        entry.messages.delete(id)
        continue
      }
      const row = Database.use((db) => db.select().from(MessageTable).where(eq(MessageTable.id, id)).get())
      if (!row) {
        entry.messages.delete(id)
        continue
      }
      state.stats.messagesHydrated++
      const existing = entry.messages.get(row.id)
      if (!existing && entry.messages.size > 0) {
        let last: MessageID | undefined
        for (const key of entry.messages.keys()) last = key
        if (last !== undefined && row.id < last) entry.unsorted = true
      }
      entry.messages.set(row.id, {
        info: freeze(MessageV2.info(row)),
        parts: existing?.parts ?? loadParts(row.id, state),
      })
    } else if (change.table_name === "part") {
      const messageID = change.message_id
      const id = PartID.make(change.row_id)
      if (change.op === "delete") {
        entry.messages.get(messageID)?.parts.delete(id)
        continue
      }
      const row = Database.use((db) => db.select().from(PartTable).where(eq(PartTable.id, id)).get())
      if (!row) {
        entry.messages.get(messageID)?.parts.delete(id)
        continue
      }
      const record = entry.messages.get(row.message_id)
      if (!record) continue
      state.stats.partsHydrated++
      if (!record.parts.has(row.id) && record.parts.size > 0) {
        let last: PartID | undefined
        for (const key of record.parts.keys()) last = key
        if (last !== undefined && row.id < last) record.unsorted = true
      }
      record.parts.set(row.id, freeze(MessageV2.part(row)))
    }
  }
  // Changes are consumed; later readers with a newer cached revision never need them.
  pruneChanges(sessionID, current)
}

function refresh(sessionID: SessionID, entry: Entry, current: number, state: State): Entry {
  const changes = Database.use((db) =>
    db
      .select()
      .from(SessionHistoryChangeTable)
      .where(
        and(
          eq(SessionHistoryChangeTable.session_id, sessionID),
          gt(SessionHistoryChangeTable.revision, entry.revision),
          lte(SessionHistoryChangeTable.revision, current),
        ),
      )
      .orderBy(asc(SessionHistoryChangeTable.revision))
      .all(),
  )
  // A gap (pruned log, another instance consumed it, or out-of-band writer)
  // or an oversized patch forces a full reload so we never serve stale data.
  const contiguous =
    changes.length > 0 &&
    changes.length <= MAX_PATCH_CHANGES &&
    changes[0].revision === entry.revision + 1 &&
    changes[changes.length - 1].revision === current
  if (!contiguous) return loadAll(sessionID, current, state)

  applyChanges(sessionID, entry, changes, current, state)
  entry.revision = current
  entry.chronological = undefined
  entry.compacted = undefined
  state.stats.hits++
  return entry
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const stateRef = yield* InstanceState.make(
      Effect.fn("SessionHistory.state")(() =>
        Effect.gen(function* () {
          const state: State = {
            entries: new Map(),
            stats: { hits: 0, misses: 0, messagesHydrated: 0, partsHydrated: 0, entries: 0 },
          }
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              state.entries.clear()
              state.stats.entries = 0
            }),
          )
          return state
        }),
      ),
    )

    const touch = (state: State, sessionID: SessionID) => {
      const entry = state.entries.get(sessionID)
      if (entry) {
        state.entries.delete(sessionID)
        state.entries.set(sessionID, entry)
      }
      return entry
    }

    const put = (state: State, sessionID: SessionID, entry: Entry) => {
      state.entries.delete(sessionID)
      state.entries.set(sessionID, entry)
      while (state.entries.size > MAX_SESSIONS) {
        const oldest = state.entries.keys().next().value
        if (oldest === undefined) break
        state.entries.delete(oldest)
      }
      state.stats.entries = state.entries.size
      return entry
    }

    const forget = (state: State, sessionID: SessionID) => {
      if (state.entries.delete(sessionID)) state.stats.entries = state.entries.size
    }

    const fullSync = (state: State, sessionID: SessionID, existing: Entry | undefined, current: number) => {
      if (existing && !existing.partial) {
        if (existing.revision === current) {
          state.stats.hits++
          return chronological(existing)
        }
        if (current > existing.revision) {
          return chronological(put(state, sessionID, refresh(sessionID, existing, current, state)))
        }
      }
      return chronological(put(state, sessionID, loadAll(sessionID, current, state)))
    }

    const readSync = (state: State, sessionID: SessionID, current = dbRevision(sessionID)) => {
      if (!sessionExists(sessionID)) {
        forget(state, sessionID)
        return EMPTY
      }
      return fullSync(state, sessionID, touch(state, sessionID), current)
    }

    const tailSync = (state: State, sessionID: SessionID, limit: number) => {
      const current = dbRevision(sessionID)
      if (!sessionExists(sessionID)) {
        forget(state, sessionID)
        return EMPTY
      }
      const existing = touch(state, sessionID)
      if (existing && !existing.partial) return fullSync(state, sessionID, existing, current).slice(-limit)
      if (existing && existing.revision === current && existing.messages.size >= limit) {
        state.stats.hits++
        return chronological(existing).slice(-limit)
      }
      return chronological(put(state, sessionID, loadTail(sessionID, current, limit, state)))
    }

    const read = Effect.fn("SessionHistory.read")(function* (sessionID: SessionID) {
      const state = yield* InstanceState.get(stateRef)
      return yield* Effect.sync(() => readSync(state, sessionID))
    })

    const tail = Effect.fn("SessionHistory.tail")(function* (sessionID: SessionID, limit: number) {
      const state = yield* InstanceState.get(stateRef)
      return yield* Effect.sync(() => tailSync(state, sessionID, limit))
    })

    const compacted = Effect.fn("SessionHistory.compacted")(function* (sessionID: SessionID) {
      const state = yield* InstanceState.get(stateRef)
      return yield* Effect.sync(() => {
        const msgs = readSync(state, sessionID)
        const entry = state.entries.get(sessionID)
        if (!entry) return msgs
        if (entry.compacted?.revision === entry.revision) return entry.compacted.value
        // filterCompacted consumes newest-first and breaks at the compaction marker.
        const value = Object.freeze(MessageV2.filterCompacted(Array.from(msgs).reverse()))
        entry.compacted = { revision: entry.revision, value }
        return value
      })
    })

    const revision = Effect.fn("SessionHistory.revision")(function* (sessionID: SessionID) {
      return yield* Effect.sync(() => dbRevision(sessionID))
    })

    const get = Effect.fn("SessionHistory.get")(function* (input: { sessionID: SessionID; messageID: MessageID }) {
      const state = yield* InstanceState.get(stateRef)
      return yield* Effect.sync(() => {
        readSync(state, input.sessionID)
        const record = state.entries.get(input.sessionID)?.messages.get(input.messageID)
        return record ? materialize(record) : undefined
      })
    })

    const invalidate = Effect.fn("SessionHistory.invalidate")(function* (sessionID: SessionID) {
      const state = yield* InstanceState.get(stateRef).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (state) {
        forget(state, sessionID)
        return
      }
      // No instance context (e.g. cleanup outside a directory): drop all entries.
      yield* InstanceState.invalidateAll(stateRef)
    })

    const stats = Effect.fn("SessionHistory.stats")(function* () {
      const state = yield* InstanceState.get(stateRef)
      return { ...state.stats }
    })

    return Service.of({ read, tail, compacted, revision, get, invalidate, stats })
  }),
)

export const defaultLayer = layer

export * as SessionHistory from "./history"
