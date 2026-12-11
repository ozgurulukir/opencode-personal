import * as DateTime from "effect/DateTime"
import { Schema } from "effect"
import * as SessionReducer from "@opencode-ai/sdk/v2/session-reducer"
import type { SessionMessage as JsonSessionMessage } from "@opencode-ai/sdk/v2/client"
import { SessionEvent } from "./session-event"
import { SessionMessage } from "./session-message"

export type MemoryState = {
  messages: SessionMessage.Message[]
}

export interface Adapter<Result> {
  readonly getCurrentAssistant: () => SessionMessage.Assistant | undefined
  readonly getCurrentCompaction: () => SessionMessage.Compaction | undefined
  readonly getCurrentShell: (callID: string) => SessionMessage.Shell | undefined
  readonly updateAssistant: (assistant: SessionMessage.Assistant) => void
  readonly updateCompaction: (compaction: SessionMessage.Compaction) => void
  readonly updateShell: (shell: SessionMessage.Shell) => void
  readonly appendMessage: (message: SessionMessage.Message) => void
  readonly finish: () => Result
}

function walkTimes(value: unknown, convert: (ms: unknown) => unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => walkTimes(entry, convert))
  if (!value || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "time" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const time: Record<string, unknown> = {}
      for (const [field, ms] of Object.entries(entry as Record<string, unknown>)) time[field] = convert(ms)
      out[key] = time
    } else {
      out[key] = walkTimes(entry, convert)
    }
  }
  return out
}

const encodeTimes = (value: unknown): unknown =>
  walkTimes(value, (ms) => (DateTime.isDateTime(ms) ? DateTime.toEpochMillis(ms) : ms))

// Server `time` fields are epoch-millis numbers (DateTimeUtcFromMillis is a
// decode/encode pair), so JSON messages revive by number alone; only event
// timestamps arrive as DateTime and are encoded to numbers above.
const reviveTimes = (value: unknown): unknown => value

function toJsonEvent(event: SessionEvent.Event): SessionReducer.SessionMessageEvent {
  const raw = event as unknown as { id: string; type: string; metadata?: Record<string, unknown>; data: Record<string, unknown> }
  return {
    id: raw.id,
    type: raw.type,
    ...(raw.metadata ? { metadata: raw.metadata } : {}),
    data: encodeTimes(raw.data) as Record<string, unknown>,
  }
}

function toJsonMessage(message: SessionMessage.Message): JsonSessionMessage {
  return encodeTimes(message) as JsonSessionMessage
}

function toServerMessage(message: JsonSessionMessage): SessionMessage.Message {
  return Schema.decodeUnknownSync(SessionMessage.Message)(reviveTimes(message))
}

function wrapAdapter<Result>(adapter: Adapter<Result>): SessionReducer.Adapter<Result> {
  return {
    getCurrentAssistant: () => {
      const current = adapter.getCurrentAssistant()
      return current ? (toJsonMessage(current) as Extract<JsonSessionMessage, { type: "assistant" }>) : undefined
    },
    getCurrentCompaction: () => {
      const current = adapter.getCurrentCompaction()
      return current ? (toJsonMessage(current) as Extract<JsonSessionMessage, { type: "compaction" }>) : undefined
    },
    getCurrentShell: (callID) => {
      const current = adapter.getCurrentShell(callID)
      return current ? (toJsonMessage(current) as Extract<JsonSessionMessage, { type: "shell" }>) : undefined
    },
    updateAssistant: (assistant) => adapter.updateAssistant(toServerMessage(assistant) as SessionMessage.Assistant),
    updateCompaction: (compaction) =>
      adapter.updateCompaction(toServerMessage(compaction) as SessionMessage.Compaction),
    updateShell: (shell) => adapter.updateShell(toServerMessage(shell) as SessionMessage.Shell),
    appendMessage: (message) => adapter.appendMessage(toServerMessage(message)),
    finish: () => adapter.finish(),
  }
}

export function memory(state: MemoryState): Adapter<MemoryState> {
  const activeAssistantIndex = () => {
    // ⚡ Bolt Optimization: Using backward loop instead of .findLastIndex() to avoid GC pressure and O(N) traversal overhead
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const message = state.messages[i]
      if (message?.type === "assistant" && !message.time.completed) return i
    }
    return -1
  }
  const activeCompactionIndex = () => {
    // ⚡ Bolt Optimization: Using backward loop instead of .findLastIndex() to avoid GC pressure and O(N) traversal overhead
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i]?.type === "compaction") return i
    }
    return -1
  }
  const activeShellIndex = (callID: string) => {
    // ⚡ Bolt Optimization: Using backward loop instead of .findLastIndex() to avoid GC pressure and O(N) traversal overhead
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const message = state.messages[i]
      if (message?.type === "shell" && message.callID === callID) return i
    }
    return -1
  }

  return {
    getCurrentAssistant() {
      const index = activeAssistantIndex()
      if (index < 0) return
      const assistant = state.messages[index]
      return assistant?.type === "assistant" ? assistant : undefined
    },
    getCurrentCompaction() {
      const index = activeCompactionIndex()
      if (index < 0) return
      const compaction = state.messages[index]
      return compaction?.type === "compaction" ? compaction : undefined
    },
    getCurrentShell(callID) {
      const index = activeShellIndex(callID)
      if (index < 0) return
      const shell = state.messages[index]
      return shell?.type === "shell" ? shell : undefined
    },
    updateAssistant(assistant) {
      const index = activeAssistantIndex()
      if (index < 0) return
      const current = state.messages[index]
      if (current?.type !== "assistant") return
      state.messages[index] = assistant
    },
    updateCompaction(compaction) {
      const index = activeCompactionIndex()
      if (index < 0) return
      const current = state.messages[index]
      if (current?.type !== "compaction") return
      state.messages[index] = compaction
    },
    updateShell(shell) {
      const index = activeShellIndex(shell.callID)
      if (index < 0) return
      const current = state.messages[index]
      if (current?.type !== "shell") return
      state.messages[index] = shell
    },
    appendMessage(message) {
      state.messages.push(message)
    },
    finish() {
      return state
    },
  }
}

export function update<Result>(adapter: Adapter<Result>, event: SessionEvent.Event): Result {
  return SessionReducer.update(wrapAdapter(adapter), toJsonEvent(event))
}

export * as SessionMessageUpdater from "./session-message-updater"
