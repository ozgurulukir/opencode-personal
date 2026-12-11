import { Binary } from "@opencode-ai/core/util/binary"
import { produce, reconcile, type SetStoreFunction, type Store } from "solid-js/store"
import type {
  Message,
  Part,
  PermissionRequest,
  Project,
  QuestionRequest,
  Session,
  SessionStatus,
  SnapshotFileDiff,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import type { State, VcsCache } from "./types"
import { trimSessions } from "./session-trim"
import { dropSessionCaches } from "./session-cache"
import { diffs as list } from "@/utils/diffs"
import { applyToShadow, reconcileShadowWindow } from "./session-shadow"

type MessageEvent = { id?: string; type: string; properties?: unknown }

export function applyGlobalEvent(input: {
  event: { type: string; properties?: unknown }
  project: Project[]
  setGlobalProject: (next: Project[] | ((draft: Project[]) => Project[])) => void
  refresh: () => void
}) {
  if (input.event.type === "global.disposed" || input.event.type === "server.connected") {
    input.refresh()
    return
  }

  if (input.event.type !== "project.updated") return
  const properties = input.event.properties as Project
  const result = Binary.search(input.project, properties.id, (s) => s.id)
  if (result.found) {
    input.setGlobalProject(
      produce((draft) => {
        draft[result.index] = { ...draft[result.index], ...properties }
      }),
    )
    return
  }
  input.setGlobalProject(
    produce((draft) => {
      draft.splice(result.index, 0, properties)
    }),
  )
}

function cleanupSessionCaches(
  setStore: SetStoreFunction<State>,
  sessionID: string,
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void,
) {
  if (!sessionID) return
  setSessionTodo?.(sessionID, undefined)
  setStore(
    produce((draft) => {
      dropSessionCaches(draft, [sessionID])
    }),
  )
}

const pendingPatchesByDir = new Map<string, Map<string, Partial<Session>>>()
const MAX_PENDING_PATCHES_PER_DIR = 100

export function getPendingSessionPatch(directory: string, sessionID: string): Partial<Session> | undefined {
  return pendingPatchesByDir.get(directory)?.get(sessionID)
}

export function clearPendingSessionPatch(directory: string, sessionID: string): void {
  const map = pendingPatchesByDir.get(directory)
  if (!map) return
  map.delete(sessionID)
  if (map.size === 0) pendingPatchesByDir.delete(directory)
}

export function clearPendingSessionPatchesForDirectory(directory: string): void {
  if (!directory) return
  pendingPatchesByDir.delete(directory)
}

export function setPendingSessionPatch(directory: string, sessionID: string, patch: Partial<Session>): void {
  if (!directory || !sessionID) return
  let map = pendingPatchesByDir.get(directory)
  if (!map) {
    map = new Map()
    pendingPatchesByDir.set(directory, map)
  }
  if (map.size >= MAX_PENDING_PATCHES_PER_DIR && !map.has(sessionID)) {
    const oldest = map.keys().next().value
    if (oldest) map.delete(oldest)
  }
  const existing = map.get(sessionID)
  map.set(sessionID, {
    ...existing,
    ...patch,
    ...(patch.time ? { time: { ...existing?.time, ...patch.time } } : {}),
  })
}

export function cleanupDroppedSessionCaches(
  store: Store<State>,
  setStore: SetStoreFunction<State>,
  next: Session[],
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void,
  preserve?: string[],
) {
  const keep = new Set(next.map((item) => item.id))
  if (preserve) {
    for (const id of preserve) if (id) keep.add(id)
  }
  // Runs on every session.created event and sessions load. Collect into a Set
  // in single passes — the previous spread + indexOf dedupe was O(N^2) over all
  // cached sessions and parts.
  const stale = new Set<string>()
  for (const keys of [
    Object.keys(store.message),
    Object.keys(store.session_diff),
    Object.keys(store.todo),
    Object.keys(store.permission),
    Object.keys(store.question),
    Object.keys(store.session_status),
  ]) {
    for (const sessionID of keys) if (!keep.has(sessionID)) stale.add(sessionID)
  }
  // Parts are keyed by messageID; recover their sessionIDs (the first part of
  // each entry carries it) so part-only sessions are dropped too.
  for (const parts of Object.values(store.part)) {
    const sessionID = parts?.find((part) => !!part?.sessionID)?.sessionID
    if (sessionID && !keep.has(sessionID)) stale.add(sessionID)
  }
  if (stale.size === 0) return
  for (const sessionID of stale) {
    setSessionTodo?.(sessionID, undefined)
  }
  setStore(
    produce((draft) => {
      dropSessionCaches(draft, stale)
    }),
  )
}

function handleSessionCreated(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  info: Session
  directory?: string
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
  preserve?: string[]
}) {
  if (!input.info?.id) return
  const pending = input.directory ? getPendingSessionPatch(input.directory, input.info.id) : undefined
  if (pending && input.directory) clearPendingSessionPatch(input.directory, input.info.id)
  const sessionInfo = pending
    ? {
        ...input.info,
        ...pending,
        ...(pending.time ? { time: { ...input.info.time, ...pending.time } } : {}),
      }
    : input.info

  const result = Binary.search(input.store.session, sessionInfo.id, (s) => s.id)
  if (result.found) {
    input.setStore("session", result.index, reconcile(sessionInfo))
    return
  }
  const next = input.store.session.slice()
  next.splice(result.index, 0, sessionInfo)
  const trimmed = trimSessions(next, {
    limit: input.store.limit,
    permission: input.store.permission,
    preserve: input.preserve,
  })
  input.setStore("session", reconcile(trimmed, { key: "id" }))
  cleanupDroppedSessionCaches(input.store, input.setStore, trimmed, input.setSessionTodo, input.preserve)
  if (!sessionInfo.parentID) input.setStore("sessionTotal", (value) => value + 1)
}

function handleSessionUpdated(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  info: Partial<Session>
  sessionID: string
  directory?: string
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
}) {
  // `info` is a partial patch (no `id`) for session updates such as title, summary,
  // and revert — reconcile by the event's sessionID and merge into the existing entry
  // so unrelated fields survive. Searching by `info.id` fails for partial patches and
  // leaves sessions stale (e.g. undo can't reflect a `session.revert`).
  const result = Binary.search(input.store.session, input.sessionID, (s) => s.id)
  if (input.info.time?.archived) {
    // `info` is a partial patch and may omit `parentID`; use the stored session's
    // value so archiving a subagent does not wrongly decrement the root total.
    const parentID = result.found ? input.store.session[result.index].parentID : input.info.parentID
    if (input.directory) clearPendingSessionPatch(input.directory, input.sessionID)
    if (result.found) {
      input.setStore(
        "session",
        produce((draft) => {
          draft.splice(result.index, 1)
        }),
      )
    }
    cleanupSessionCaches(input.setStore, input.sessionID, input.setSessionTodo)
    if (parentID) return
    input.setStore("sessionTotal", (value) => Math.max(0, value - 1))
    return
  }
  const merged = { ...input.info, id: input.sessionID }
  if (result.found) {
    if (input.directory) clearPendingSessionPatch(input.directory, input.sessionID)
    input.setStore(
      "session",
      produce((draft) => {
        Object.assign(draft[result.index], merged, {
          ...(input.info.time ? { time: { ...draft[result.index].time, ...input.info.time } } : {}),
        })
      }),
    )
    return
  }
  // Unknown updates can be partial and do not contain enough data to create a
  // valid session. Buffer the patch so when the session is loaded or created,
  // the patch is merged instead of dropped.
  if (input.directory) {
    setPendingSessionPatch(input.directory, input.sessionID, input.info)
  }
}

function handleSessionDeleted(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  info: Session
  directory?: string
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
}) {
  if (!input.info?.id) return
  if (input.directory) clearPendingSessionPatch(input.directory, input.info.id)
  const result = Binary.search(input.store.session, input.info.id, (s) => s.id)
  if (result.found) {
    input.setStore(
      "session",
      produce((draft) => {
        draft.splice(result.index, 1)
      }),
    )
  }
  cleanupSessionCaches(input.setStore, input.info.id, input.setSessionTodo)
  if (input.info.parentID) return
  input.setStore("sessionTotal", (value) => Math.max(0, value - 1))
}

function handleSessionDiff(input: { setStore: SetStoreFunction<State>; sessionID: string; diff: SnapshotFileDiff[] }) {
  input.setStore("session_diff", input.sessionID, reconcile(list(input.diff), { key: "file" }))
}

function handleTodoUpdated(input: {
  setStore: SetStoreFunction<State>
  sessionID: string
  todos: Todo[]
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
}) {
  input.setStore("todo", input.sessionID, reconcile(input.todos, { key: "id" }))
  input.setSessionTodo?.(input.sessionID, input.todos)
}

function handleSessionStatus(input: { setStore: SetStoreFunction<State>; sessionID: string; status: SessionStatus }) {
  input.setStore("session_status", input.sessionID, reconcile(input.status))
}

// ── V2 message events → shared reducer core → V1 store slices ──
// The `session.next.*` message events are owned by the shared reducer core
// (@opencode-ai/sdk/v2/session-reducer, #736): the event runs through the
// core into a plain per-session shadow, then the touched window is converted
// with `sessionMessagesToV1` and reconciled into the Solid slices
// (session-shadow.ts). Genuinely client-only concerns stay local below:
// session list/total, permissions, questions, vcs, optimistic prompt
// resolution, pending patch buffers, cache trimming, lsp/disposal routing.

const INSERT_EVENT_TYPES = new Set([
  "session.next.prompted",
  "session.next.shell.started",
  "session.next.step.started",
  "session.next.compaction.started",
])


// Missing/empty event ids are a client wiring bug — the server bus always
// assigns ids. Dropping the insert keeps the id-indexed slices from
// corrupting (""); the optimistic entry (prompted) stays visible.
function requireEventID(event: MessageEvent): string | undefined {
  if (event.id) return event.id
  console.warn(`[event-reducer] ${event.type} missing event.id; dropping insert`)
  return undefined
}

function handleMessageEvent(
  input: {
    store: Store<State>
    setStore: SetStoreFunction<State>
    resolveOptimistic?: (sessionID: string, text: string) => void
  },
  event: MessageEvent,
) {
  const props = (event.properties ?? {}) as Record<string, unknown>
  const sessionID = typeof props.sessionID === "string" ? props.sessionID : undefined
  if (!sessionID) return
  if (INSERT_EVENT_TYPES.has(event.type) && !requireEventID(event)) return

  const { state, touched } = applyToShadow(input.store, sessionID, {
    id: event.id ?? "",
    type: event.type,
    data: props,
  })
  const written = reconcileShadowWindow({
    sessionID,
    state,
    touched,
    messages: input.store.message,
    parts: input.store.part,
    setMessages: (id, next) => input.setStore("message", id, next),
    setParts: (id, next) => input.setStore("part", id, next),
  })

  // Optimistic prompt confirmation is client-only: a real prompted message
  // evicts the optimistic entry with matching text (matched by prompt text,
  // not message id — V2 ids are server event ids).
  if (event.type === "session.next.prompted" && written.length > 0) {
    const prompt = props.prompt as { text?: unknown } | undefined
    if (typeof prompt?.text === "string") input.resolveOptimistic?.(sessionID, prompt.text)
  }
}

function handleVcsBranchUpdated(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  branch?: string
  vcsCache?: VcsCache
}) {
  if (input.store.vcs?.branch === input.branch) return
  const next = { ...input.store.vcs, branch: input.branch }
  input.setStore("vcs", next)
  if (input.vcsCache) input.vcsCache.setStore("value", next)
}

function handlePermissionAsked(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  permission: PermissionRequest
}) {
  const permissions = input.store.permission[input.permission.sessionID]
  if (!permissions) {
    input.setStore("permission", input.permission.sessionID, [input.permission])
    return
  }
  const result = Binary.search(permissions, input.permission.id, (p) => p.id)
  if (result.found) {
    input.setStore("permission", input.permission.sessionID, result.index, reconcile(input.permission))
    return
  }
  input.setStore(
    "permission",
    input.permission.sessionID,
    produce((draft) => {
      draft.splice(result.index, 0, input.permission)
    }),
  )
}

function handlePermissionReplied(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  sessionID: string
  requestID: string
}) {
  const permissions = input.store.permission[input.sessionID]
  if (!permissions) return
  const result = Binary.search(permissions, input.requestID, (p) => p.id)
  if (!result.found) return
  input.setStore(
    "permission",
    input.sessionID,
    produce((draft) => {
      draft.splice(result.index, 1)
    }),
  )
}

function handleQuestionAsked(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  question: QuestionRequest
}) {
  const questions = input.store.question[input.question.sessionID]
  if (!questions) {
    input.setStore("question", input.question.sessionID, [input.question])
    return
  }
  const result = Binary.search(questions, input.question.id, (q) => q.id)
  if (result.found) {
    input.setStore("question", input.question.sessionID, result.index, reconcile(input.question))
    return
  }
  input.setStore(
    "question",
    input.question.sessionID,
    produce((draft) => {
      draft.splice(result.index, 0, input.question)
    }),
  )
}

function handleQuestionRepliedRejected(input: {
  store: Store<State>
  setStore: SetStoreFunction<State>
  sessionID: string
  requestID: string
}) {
  const questions = input.store.question[input.sessionID]
  if (!questions) return
  const result = Binary.search(questions, input.requestID, (q) => q.id)
  if (!result.found) return
  input.setStore(
    "question",
    input.sessionID,
    produce((draft) => {
      draft.splice(result.index, 1)
    }),
  )
}

export function applyDirectoryEvent(input: {
  event: MessageEvent
  store: Store<State>
  setStore: SetStoreFunction<State>
  push: (directory: string) => void
  directory: string
  loadLsp: () => void
  vcsCache?: VcsCache
  setSessionTodo?: (sessionID: string, todos: Todo[] | undefined) => void
  resolveOptimistic?: (sessionID: string, text: string) => void
  preserve?: string[]
}) {
  const event = input.event
  const messages = {
    store: input.store,
    setStore: input.setStore,
    resolveOptimistic: input.resolveOptimistic,
  }
  switch (event.type) {
    case "server.instance.disposed": {
      input.push(input.directory)
      return
    }
    case "session.created": {
      handleSessionCreated({
        store: input.store,
        setStore: input.setStore,
        info: (event.properties as { info: Session }).info,
        directory: input.directory,
        setSessionTodo: input.setSessionTodo,
        preserve: input.preserve,
      })
      break
    }
    case "session.updated":
    case "session.next.updated": {
      const props = event.properties as { info?: Partial<Session>; sessionID?: string } | undefined
      const sessionID = props?.sessionID ?? props?.info?.id
      if (!sessionID || !props?.info) break
      handleSessionUpdated({
        store: input.store,
        setStore: input.setStore,
        info: props.info,
        sessionID,
        directory: input.directory,
        setSessionTodo: input.setSessionTodo,
      })
      break
    }
    case "session.deleted":
    case "session.next.deleted": {
      handleSessionDeleted({
        store: input.store,
        setStore: input.setStore,
        info: (event.properties as { info: Session }).info,
        directory: input.directory,
        setSessionTodo: input.setSessionTodo,
      })
      break
    }
    case "session.next.diff": {
      const props = event.properties as { sessionID: string; diff: SnapshotFileDiff[] }
      handleSessionDiff({
        setStore: input.setStore,
        sessionID: props.sessionID,
        diff: props.diff,
      })
      break
    }
    case "session.next.todo": {
      const props = event.properties as { sessionID: string; todos: Todo[] }
      handleTodoUpdated({
        setStore: input.setStore,
        sessionID: props.sessionID,
        todos: props.todos,
        setSessionTodo: input.setSessionTodo,
      })
      break
    }
    case "session.next.status": {
      const props = event.properties as { sessionID: string; status: SessionStatus }
      handleSessionStatus({
        setStore: input.setStore,
        sessionID: props.sessionID,
        status: props.status,
      })
      break
    }
    case "session.next.prompted":
    case "session.next.synthetic":
    case "session.next.shell.started":
    case "session.next.shell.ended":
    case "session.next.step.started":
    case "session.next.step.ended":
    case "session.next.step.failed":
    case "session.next.text.started":
    case "session.next.text.delta":
    case "session.next.text.ended":
    case "session.next.tool.input.started":
    case "session.next.tool.input.delta":
    case "session.next.tool.input.ended":
    case "session.next.tool.called":
    case "session.next.tool.progress":
    case "session.next.tool.success":
    case "session.next.tool.failed":
    case "session.next.reasoning.started":
    case "session.next.reasoning.delta":
    case "session.next.reasoning.ended":
    case "session.next.retried":
    case "session.next.compaction.started":
    case "session.next.compaction.delta":
    case "session.next.compaction.ended":
      handleMessageEvent(messages, event)
      break
    case "vcs.branch.updated": {
      const props = event.properties as { branch?: string }
      handleVcsBranchUpdated({
        store: input.store,
        setStore: input.setStore,
        branch: props.branch,
        vcsCache: input.vcsCache,
      })
      break
    }
    case "session.next.permission.asked": {
      // The payload wraps the whole V1 permission request as `request`, typed
      // `unknown` in the SDK (it is the V1 PermissionRequest shape).
      const request = (event.properties as { request: PermissionRequest }).request
      handlePermissionAsked({
        store: input.store,
        setStore: input.setStore,
        permission: request,
      })
      break
    }
    case "session.next.permission.replied": {
      const props = event.properties as { sessionID: string; requestID: string }
      handlePermissionReplied({
        store: input.store,
        setStore: input.setStore,
        sessionID: props.sessionID,
        requestID: props.requestID,
      })
      break
    }
    case "question.asked": {
      handleQuestionAsked({
        store: input.store,
        setStore: input.setStore,
        question: event.properties as QuestionRequest,
      })
      break
    }
    case "question.replied":
    case "question.rejected": {
      const props = event.properties as { sessionID: string; requestID: string }
      handleQuestionRepliedRejected({
        store: input.store,
        setStore: input.setStore,
        sessionID: props.sessionID,
        requestID: props.requestID,
      })
      break
    }
    case "lsp.updated": {
      input.loadLsp()
      break
    }
  }
}
