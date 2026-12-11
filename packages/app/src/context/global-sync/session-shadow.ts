import { produce } from "solid-js/store"
import type { Message, Part, SessionMessage } from "@opencode-ai/sdk/v2/client"
import * as SessionReducer from "@opencode-ai/sdk/v2/session-reducer"
import { sessionMessagesToV1 } from "./v2-adapter"

/**
 * Plain per-session shadow state for the shared session reducer core (#736).
 *
 * The Solid store keeps V1-shaped `Message`/`Part` slices for the renderer;
 * the live event stream now runs through the shared core into a plain
 * `SessionMessage[]` shadow (same representation the server projector
 * persists). After each event, only the touched window is converted back
 * through `sessionMessagesToV1` and reconciled into the store, so load-path
 * and event-path shapes stay identical by construction.
 *
 * Seeding: `seedSessionShadow`/`mergeSessionShadow` are called from the
 * load paths (`sync.tsx` `loadMessages`, `prefetch-pump.ts`) with the
 * ascending page that was just written to the store. Unseeded sessions
 * (store pre-populated by tests or optimistic inserts) reconcile by merging
 * the shadow window into whatever the store already holds.
 */

export type ShadowState = SessionReducer.MemoryState

/**
 * Shadows are keyed by the owning Solid store object (WeakMap): the app has
 * one store per directory, tests create many — keying by store keeps each
 * store's stream isolated and lets dropped stores be garbage-collected.
 */
const shadowsByStore = new WeakMap<object, Map<string, ShadowState>>()

function shadowsFor(store: object): Map<string, ShadowState> {
  let map = shadowsByStore.get(store)
  if (!map) {
    map = new Map()
    shadowsByStore.set(store, map)
  }
  return map
}

export function getSessionShadow(store: object, sessionID: string): ShadowState | undefined {
  if (!sessionID) return undefined
  return shadowsByStore.get(store)?.get(sessionID)
}

/** Seed (or replace) the shadow from a freshly loaded ascending page. */
export function seedSessionShadow(store: object, sessionID: string, messages: SessionMessage[]): void {
  if (!sessionID) return
  shadowsFor(store).set(sessionID, { messages: [...messages] })
}

export function dropSessionShadow(store: object, sessionID: string): void {
  if (!sessionID) return
  shadowsByStore.get(store)?.delete(sessionID)
}

export function clearSessionShadows(store: object): void {
  shadowsByStore.delete(store)
}

/**
 * Merge a freshly loaded ascending page into the shadow: loaded rows win for
 * ids already present (the server is source of truth on load), rows the
 * stream appended after the page snapshot survive. Order is by creation
 * time, then id — the same insertion order the server keeps.
 */
export function mergeSessionShadow(store: object, sessionID: string, messages: SessionMessage[]): ShadowState {
  if (!sessionID) return { messages: [] }
  const shadows = shadowsFor(store)
  const existing = shadows.get(sessionID)
  if (!existing) {
    const state = { messages: [...messages] }
    shadows.set(sessionID, state)
    return state
  }
  const byID = new Map(existing.messages.map((message) => [message.id, message] as const))
  for (const message of messages) byID.set(message.id, message)
  existing.messages = [...byID.values()].sort(
    (a, b) => a.time.created - b.time.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  return existing
}

export type TouchedWindow = {
  /** V2 message ids the core appended or updated during this event. */
  ids: Set<string>
  /** Session message ids whose shadow rows were removed (none today). */
  removed: Set<string>
}

/**
 * Run one wire event through the shared core against the session shadow.
 * Returns the touched V2 ids so the caller can reconcile just that window
 * into the Solid store.
 */
export function applyToShadow(
  store: object,
  sessionID: string,
  event: SessionReducer.SessionMessageEvent,
): { state: ShadowState; touched: TouchedWindow } {
  const shadows = shadowsFor(store)
  const state = shadows.get(sessionID) ?? { messages: [] as SessionMessage[] }
  if (!shadows.has(sessionID)) shadows.set(sessionID, state)

  const touched: TouchedWindow = { ids: new Set(), removed: new Set() }
  const record = SessionReducer.memory(state)
  const adapter: SessionReducer.Adapter<void> = {
    getCurrentAssistant: () => record.getCurrentAssistant(),
    getCurrentCompaction: () => record.getCurrentCompaction(),
    getCurrentShell: (callID) => record.getCurrentShell(callID),
    updateAssistant: (assistant) => {
      touched.ids.add(assistant.id)
      record.updateAssistant(assistant)
    },
    updateCompaction: (compaction) => {
      touched.ids.add(compaction.id)
      record.updateCompaction(compaction)
    },
    updateShell: (shell) => {
      touched.ids.add(shell.id)
      record.updateShell(shell)
    },
    appendMessage: (message) => {
      touched.ids.add(message.id)
      record.appendMessage(message)
    },
    finish: () => undefined,
  }
  SessionReducer.update(adapter, event)
  return { state, touched }
}

const byID = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function upsertMessages(
  current: Message[] | undefined,
  incoming: Message[],
  removed: Set<string>,
  setMessages: (sessionID: string, next: Message[]) => void,
  sessionID: string,
) {
  if (!current) {
    setMessages(sessionID, [...incoming].sort(byID).filter((message) => !removed.has(message.id)))
    return
  }
  setMessages(
    sessionID,
    produce((draft: Message[]) => {
      for (const info of incoming) {
        const index = draft.findIndex((message) => message.id === info.id)
        if (index >= 0) draft[index] = info
        else draft.splice(insertionIndex(draft, info.id), 0, info)
      }
      for (let i = draft.length - 1; i >= 0; i--) {
        if (removed.has(draft[i]!.id)) draft.splice(i, 1)
      }
    }) as unknown as Message[],
  )
}

function upsertParts(
  current: Part[] | undefined,
  incoming: Part[],
  setParts: (messageID: string, next: Part[]) => void,
  messageID: string,
) {
  if (!current) {
    setParts(messageID, [...incoming].sort(byID))
    return
  }
  setParts(
    messageID,
    produce((draft: Part[]) => {
      // Replace semantics: the converted window is authoritative for this
      // message, so parts the core dropped (retry cleanup, failed
      // compaction) disappear instead of lingering as stale entries.
      draft.length = 0
      for (const part of incoming) draft.push(part)
      draft.sort(byID)
    }) as unknown as Part[],
  )
}

function insertionIndex<T extends { id: string }>(list: T[], id: string): number {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (list[mid]!.id < id) lo = mid + 1
    else hi = mid
  }
  return lo
}


/**
 * Convert the touched window to V1 shapes and merge it into the store
 * slices (keyed reconcile semantics, mirroring the old Binary.search
 * insert/upsert helpers). Returns the V1 message ids written, in window
 * order, so callers can run client-only follow-ups (optimistic resolution).
 */
export function reconcileShadowWindow(input: {
  sessionID: string
  state: ShadowState
  touched: TouchedWindow
  messages: Record<string, Message[] | undefined>
  parts: Record<string, Part[] | undefined>
  setMessages: (sessionID: string, next: Message[]) => void
  setParts: (messageID: string, next: Part[]) => void
}): string[] {
  const { sessionID, state, touched } = input
  if (!sessionID || touched.ids.size === 0) return []

  // Window = touched messages plus their immediate predecessor (turn
  // context: parentID for assistants, wrapper context for shell/compaction,
  // latest-user target for synthetic comment notes).
  const windowIDs = new Set<string>()
  for (const id of touched.ids) {
    windowIDs.add(id)
  }
  const ordered = [...state.messages]
  const firstTouched = ordered.findIndex((message) => touched.ids.has(message.id))
  if (firstTouched > 0) windowIDs.add(ordered[firstTouched - 1]!.id)
  // A synthetic folds onto the latest user message, which may precede the
  // touched index by more than one row.
  const lastUser = [...ordered].reverse().find((message) => message.type === "user")
  if (lastUser && touched.ids.has(ordered[ordered.length - 1]?.id ?? "")) windowIDs.add(lastUser.id)
  for (const message of ordered) {
    if (message.type === "synthetic" && touched.ids.has(message.id)) {
      const target = [...ordered].reverse().find((entry) => entry.type === "user")
      if (target) windowIDs.add(target.id)
    }
  }

  const window = ordered.filter((message) => windowIDs.has(message.id))
  const converted = sessionMessagesToV1(window, sessionID)

  // The legacy shell wrapper assistant mirrors the old event handler, which
  // stamped `time.completed` on shell end; the load-path converter leaves it
  // unset, so stamp it here from the shadow shell row.
  const shellCompleted = new Map<string, number>()
  for (const message of window) {
    if (message.type === "shell" && message.time.completed !== undefined) {
      shellCompleted.set(`${message.id}:assistant`, message.time.completed)
    }
  }
  for (const info of converted.session) {
    const completed = shellCompleted.get(info.id)
    if (completed !== undefined && info.role === "assistant" && info.time.completed === undefined) {
      info.time.completed = completed
    }
  }

  const written: string[] = []
  for (const info of converted.session) written.push(info.id)

  // Merge in place (draft mutation) so existing store array identities stay
  // valid for readers holding a reference, mirroring the old Binary.search
  // upsert helpers. Message/part slices are id-sorted.
  upsertMessages(input.messages[sessionID], converted.session, touched.removed, input.setMessages, sessionID)
  for (const [messageID, parts] of Object.entries(converted.part)) {
    upsertParts(input.parts[messageID], parts, input.setParts, messageID)
  }
  for (const id of touched.removed) {
    upsertParts(input.parts[id], [], input.setParts, id)
    upsertParts(input.parts[`${id}:assistant`], [], input.setParts, `${id}:assistant`)
  }

  return written
}
