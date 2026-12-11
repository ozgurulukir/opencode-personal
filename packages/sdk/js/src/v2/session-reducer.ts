import type {
  Prompt,
  SessionMessage,
  SessionMessageAssistant,
  SessionMessageCompaction,
  SessionMessageShell,
  SessionMessageToolStateCompleted,
} from "./client.js"
import { eventTime } from "./event-time.js"

/**
 * Shared session event → projection reducer core (#736).
 *
 * One pure implementation owns the semantics that used to exist twice:
 * the server projector (`packages/opencode/src/v2/session-message-updater.ts`,
 * SQLite + in-memory adapters) and the web client store
 * (`packages/app/src/context/global-sync/event-reducer.ts`). Both run this
 * core over plain JSON-compatible `session.next.*` events and only differ in
 * their adapter/environment concerns:
 *
 * - Server adapters persist `SessionMessage` rows (SQLite) or keep them in
 *   memory; the server translates its Schema-class messages/events to and
 *   from the plain JSON shapes used here at the adapter boundary.
 * - The web client keeps a plain `SessionMessage[]` shadow per session and
 *   reconciles the touched window into its SolidJS V1-shaped store through
 *   `sessionMessagesToLegacy` (`v2/legacy.ts`).
 *
 * The wire event schema is unchanged: events are `{ id, type, data }` with
 * epoch-millis timestamps (legacy ISO strings / DateTime objects are
 * tolerated via `eventTime`, mirroring the client normalizer; unparseable
 * timestamps fall back to `Date.now()` rather than throwing).
 *
 * Shared semantics owned here: tool-input dedupe (incl. the retryable
 * provider-failure re-emit), pending → running → completed/error tool
 * transitions, step-started completing the prior assistant, shell/synthetic
 * handling, retry cleanup (clearing the failed attempt's content), and
 * compaction summary folding.
 */

export type SessionMessageEvent = {
  id: string
  type: string
  metadata?: Record<string, unknown>
  data: Record<string, unknown>
}

export type MemoryState = {
  messages: SessionMessage[]
}

export interface Adapter<Result> {
  readonly getCurrentAssistant: () => SessionMessageAssistant | undefined
  readonly getCurrentCompaction: () => SessionMessageCompaction | undefined
  readonly getCurrentShell: (callID: string) => SessionMessageShell | undefined
  readonly updateAssistant: (assistant: SessionMessageAssistant) => void
  readonly updateCompaction: (compaction: SessionMessageCompaction) => void
  readonly updateShell: (shell: SessionMessageShell) => void
  readonly appendMessage: (message: SessionMessage) => void
  readonly finish: () => Result
}

export const LEGACY_MESSAGE_ID = "opencodeLegacyMessageID"

type ModelRef = SessionMessageAssistant["model"]
type ToolContent = Extract<SessionMessageAssistant["content"][number], { type: "tool" }>
type ProviderMeta = NonNullable<ToolContent["provider"]>

const timeOf = (value: unknown): number => eventTime(value)

/**
 * Tool `called` payloads normally carry a parsed input record, but providers
 * can emit JSON-encoded (or doubly-encoded) strings. Running states require a
 * record — an unparseable string becomes `{}` instead of blanking the tool.
 * The server applies the same normalization on decode
 * (`SessionMessage.normalizeToolInput`); mirroring it here keeps the strict
 * server write path from throwing inside the projector transaction and
 * rolling back the whole event.
 */
function toolInputOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value !== "string") return {}
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    if (typeof parsed === "string") {
      const nested: unknown = JSON.parse(parsed)
      if (nested && typeof nested === "object" && !Array.isArray(nested)) return nested as Record<string, unknown>
    }
  } catch {
    // fall through to {}
  }
  return {}
}

function modelOf(value: unknown): ModelRef {
  const model = (value ?? {}) as { id?: unknown; providerID?: unknown; variant?: unknown }
  return {
    id: typeof model.id === "string" ? model.id : "",
    providerID: typeof model.providerID === "string" ? model.providerID : "",
    variant: typeof model.variant === "string" ? model.variant : "default",
  }
}

function legacyMetadata(
  metadata: Record<string, unknown> | undefined,
  legacyMessageID: unknown,
): Record<string, unknown> | undefined {
  if (typeof legacyMessageID !== "string" || !legacyMessageID) return metadata
  return { ...metadata, [LEGACY_MESSAGE_ID]: legacyMessageID }
}

function latestTool(assistant: SessionMessageAssistant | undefined, callID: string): ToolContent | undefined {
  if (!assistant) return undefined
  // ⚡ Bolt Optimization: Using backward loop instead of .findLast() to avoid GC pressure and O(N) traversal overhead
  for (let i = assistant.content.length - 1; i >= 0; i--) {
    const item = assistant.content[i]
    if (item?.type === "tool" && item.id === callID) return item
  }
  return undefined
}

function hasTool(assistant: SessionMessageAssistant | undefined, callID: string): boolean {
  return assistant?.content.some((item) => item.type === "tool" && item.id === callID) ?? false
}

function latestText(assistant: SessionMessageAssistant) {
  // ⚡ Bolt Optimization: Using backward loop instead of .findLast() to avoid GC pressure and O(N) traversal overhead
  for (let i = assistant.content.length - 1; i >= 0; i--) {
    const item = assistant.content[i]
    if (item?.type === "text") return item
  }
  return undefined
}

function latestReasoning(assistant: SessionMessageAssistant, reasoningID: string) {
  // ⚡ Bolt Optimization: Using backward loop instead of .findLast() to avoid GC pressure and O(N) traversal overhead
  for (let i = assistant.content.length - 1; i >= 0; i--) {
    const item = assistant.content[i]
    if (item?.type === "reasoning" && item.id === reasoningID) return item
  }
  return undefined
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

export function update<Result>(adapter: Adapter<Result>, event: SessionMessageEvent): Result {
  const data = event.data
  const text = (value: unknown): string => (typeof value === "string" ? value : "")
  const withAssistant = (fn: (assistant: SessionMessageAssistant) => void) => {
    const current = adapter.getCurrentAssistant()
    if (!current) return
    fn(current)
    adapter.updateAssistant(current)
  }

  switch (event.type) {
    case "session.next.agent.switched": {
      adapter.appendMessage({
        id: event.id,
        type: "agent-switched",
        ...(event.metadata ? { metadata: event.metadata } : {}),
        agent: text(data.agent),
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.model.switched": {
      adapter.appendMessage({
        id: event.id,
        type: "model-switched",
        ...(event.metadata ? { metadata: event.metadata } : {}),
        model: modelOf(data.model),
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.prompted": {
      const prompt = (data.prompt ?? {}) as Prompt
      adapter.appendMessage({
        id: event.id,
        type: "user",
        ...(legacyMetadata(event.metadata, data.legacyMessageID)
          ? { metadata: legacyMetadata(event.metadata, data.legacyMessageID) }
          : {}),
        text: prompt.text ?? "",
        ...(prompt.files ? { files: prompt.files } : {}),
        ...(prompt.agents ? { agents: prompt.agents } : {}),
        ...(prompt.subtask ? { subtask: prompt.subtask } : {}),
        agent: text(data.agent),
        model: modelOf(data.model),
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.synthetic": {
      adapter.appendMessage({
        id: event.id,
        type: "synthetic",
        ...(event.metadata ? { metadata: event.metadata } : {}),
        sessionID: text(data.sessionID),
        text: text(data.text),
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.shell.started": {
      // Tool-side bash projects its tool item before Shell.Started fires
      // (tool-input-start → tool-call → executor → Shell.Started), so a
      // matching tool item means this row would duplicate the assistant's
      // bash block. `!` shell (no tool item) keeps appending as before.
      if (hasTool(adapter.getCurrentAssistant(), text(data.callID))) break
      adapter.appendMessage({
        id: event.id,
        type: "shell",
        ...(event.metadata ? { metadata: event.metadata } : {}),
        callID: text(data.callID),
        command: text(data.command),
        output: "",
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.shell.ended": {
      const shell = adapter.getCurrentShell(text(data.callID))
      if (shell) {
        shell.output = text(data.output)
        shell.time.completed = timeOf(data.timestamp)
        adapter.updateShell(shell)
      }
      break
    }
    case "session.next.step.started": {
      const current = adapter.getCurrentAssistant()
      if (current) {
        current.time.completed = timeOf(data.timestamp)
        adapter.updateAssistant(current)
      }
      adapter.appendMessage({
        id: event.id,
        type: "assistant",
        ...(typeof data.legacyMessageID === "string" && data.legacyMessageID
          ? { metadata: { [LEGACY_MESSAGE_ID]: data.legacyMessageID } }
          : {}),
        agent: text(data.agent),
        model: modelOf(data.model),
        time: { created: timeOf(data.timestamp) },
        content: [],
        ...(typeof data.snapshot === "string" && data.snapshot ? { snapshot: { start: data.snapshot } } : {}),
      })
      break
    }
    case "session.next.step.ended": {
      withAssistant((assistant) => {
        assistant.time.completed = timeOf(data.timestamp)
        // Mirror the former server projector: an ended step clears failure /
        // retry markers instead of leaving them on the projected row.
        delete assistant.error
        if (typeof data.finish === "string") assistant.finish = data.finish
        else delete assistant.finish
        if (typeof data.cost === "number") assistant.cost = data.cost
        else delete assistant.cost
        if (data.tokens && typeof data.tokens === "object") {
          assistant.tokens = data.tokens as SessionMessageAssistant["tokens"]
        } else {
          delete assistant.tokens
        }
        if (typeof data.snapshot === "string" && data.snapshot) {
          assistant.snapshot = { ...assistant.snapshot, end: data.snapshot }
        } else {
          delete assistant.snapshot
        }
      })
      break
    }
    case "session.next.step.failed": {
      withAssistant((assistant) => {
        assistant.time.completed = timeOf(data.timestamp)
        assistant.finish = "error"
        assistant.error = data.error as SessionMessageAssistant["error"]
        delete assistant.cost
        delete assistant.tokens
        delete assistant.snapshot
      })
      break
    }
    case "session.next.text.started": {
      withAssistant((assistant) => {
        assistant.content.push({ type: "text", text: "" })
      })
      break
    }
    case "session.next.text.delta": {
      withAssistant((assistant) => {
        const match = latestText(assistant)
        if (match) match.text += text(data.delta)
      })
      break
    }
    case "session.next.text.ended": {
      withAssistant((assistant) => {
        const match = latestText(assistant)
        if (match) match.text = text(data.text)
      })
      break
    }
    case "session.next.tool.input.started": {
      // Secondary dedupe: a retryable provider failure can re-emit
      // tool.input.started for a callID that already has a tool item.
      if (hasTool(adapter.getCurrentAssistant(), text(data.callID))) break
      withAssistant((assistant) => {
        assistant.content.push({
          type: "tool",
          id: text(data.callID),
          name: text(data.name),
          time: { created: timeOf(data.timestamp) },
          state: { status: "pending", input: "" },
        })
      })
      break
    }
    case "session.next.tool.input.delta": {
      withAssistant((assistant) => {
        const match = latestTool(assistant, text(data.callID))
        if (match && match.state.status === "pending") match.state.input += text(data.delta)
      })
      break
    }
    case "session.next.tool.input.ended": {
      break
    }
    case "session.next.tool.called": {
      withAssistant((assistant) => {
        const match = latestTool(assistant, text(data.callID))
        if (!match) return
        match.provider = data.provider as ProviderMeta
        match.time.ran = timeOf(data.timestamp)
        const progress = match.state.status === "running" ? match.state : undefined
        match.state = {
          status: "running",
          input: toolInputOf(data.input),
          structured: progress?.structured ?? {},
          content: progress?.content ?? [],
        }
      })
      break
    }
    case "session.next.tool.progress": {
      withAssistant((assistant) => {
        const match = latestTool(assistant, text(data.callID))
        if (!match) return
        const structured = (data.structured ?? {}) as Record<string, unknown>
        const content = (Array.isArray(data.content) ? data.content : []) as Extract<
          ToolContent["state"],
          { status: "running" }
        >["content"]
        const state = match.state
        if (state.status === "pending") {
          match.state = {
            status: "running",
            input: {},
            structured,
            content: [...content],
          }
          return
        }
        if (state.status !== "running") return
        state.structured = structured
        state.content = [...content]
      })
      break
    }
    case "session.next.tool.success": {
      withAssistant((assistant) => {
        const match = latestTool(assistant, text(data.callID))
        if (!match || match.state.status !== "running") return
        match.provider = data.provider as ProviderMeta
        match.time.completed = timeOf(data.timestamp)
        const content = Array.isArray(data.content) ? data.content : []
        const attachments = content
          .filter(
            (item): item is { type: "file"; uri: string; mime: string; name?: string } =>
              !!item && typeof item === "object" && (item as { type?: unknown }).type === "file",
          )
          .map((item) => ({ uri: item.uri, mime: item.mime, ...(item.name === undefined ? {} : { name: item.name }) }))
        const state: SessionMessageToolStateCompleted = {
          status: "completed",
          input: match.state.input,
          structured: (data.structured ?? {}) as Record<string, unknown>,
          content: [...content] as SessionMessageToolStateCompleted["content"],
          ...(attachments.length ? { attachments } : {}),
        }
        match.state = state
      })
      break
    }
    case "session.next.tool.failed": {
      withAssistant((assistant) => {
        const match = latestTool(assistant, text(data.callID))
        if (!match || match.state.status !== "running") return
        match.provider = data.provider as ProviderMeta
        match.time.completed = timeOf(data.timestamp)
        match.state = {
          status: "error",
          error: data.error as Extract<ToolContent["state"], { status: "error" }>["error"],
          input: match.state.input,
          structured: match.state.structured,
          content: match.state.content,
        }
      })
      break
    }
    case "session.next.reasoning.started": {
      withAssistant((assistant) => {
        assistant.content.push({
          type: "reasoning",
          id: text(data.reasoningID),
          text: "",
        })
      })
      break
    }
    case "session.next.reasoning.delta": {
      withAssistant((assistant) => {
        const match = latestReasoning(assistant, text(data.reasoningID))
        if (match) match.text += text(data.delta)
      })
      break
    }
    case "session.next.reasoning.ended": {
      withAssistant((assistant) => {
        const match = latestReasoning(assistant, text(data.reasoningID))
        // Older/corrupt payloads may omit `text`; keep the streamed deltas
        // rather than blanking reasoning the UI `.trim()`s.
        if (match && typeof data.text === "string") match.text = data.text
      })
      break
    }
    case "session.next.retried": {
      // A retry re-runs the whole stream from the start. The failed attempt's
      // projected content (partial text / tool / reasoning items) is still on
      // the in-flight assistant; leaving it there makes the retry's fresh items
      // duplicate it. Mirror the V1 part cleanup
      // (processor.ts discardFailedAttemptParts): drop everything the failed
      // attempt projected so the retry starts from empty content.
      const current = adapter.getCurrentAssistant()
      if (current) {
        current.content = []
        adapter.updateAssistant(current)
      }
      break
    }
    case "session.next.compaction.started": {
      adapter.appendMessage({
        id: event.id,
        type: "compaction",
        ...(event.metadata ? { metadata: event.metadata } : {}),
        reason: data.reason === "manual" ? "manual" : "auto",
        summary: "",
        time: { created: timeOf(data.timestamp) },
      })
      break
    }
    case "session.next.compaction.delta": {
      const current = adapter.getCurrentCompaction()
      if (current) {
        current.summary += text(data.text)
        adapter.updateCompaction(current)
      }
      break
    }
    case "session.next.compaction.ended": {
      const current = adapter.getCurrentCompaction()
      if (current) {
        current.summary = text(data.text)
        // Mirror the former server projector: absent optional fields clear
        // any marker a prior (failed) attempt left on the row.
        if (typeof data.include === "string") current.include = data.include
        else delete current.include
        if (data.status === "ok" || data.status === "failed") current.status = data.status
        else delete current.status
        if (typeof data.error === "string") current.error = data.error
        else delete current.error
        adapter.updateCompaction(current)
      }
      break
    }
    default: {
      // Lifecycle events (session.next.updated/deleted/status/todo/diff/
      // permission.*) carry session metadata and do not project into
      // SessionMessage rows; unknown types are ignored so a newer wire event
      // cannot crash older consumers.
      break
    }
  }

  return adapter.finish()
}

export * as SessionReducer from "./session-reducer.js"
