import type {
  SessionMessage,
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantText,
  SessionMessageAssistantTool,
  Event,
} from "@opencode-ai/sdk/v2"
import { eventTime } from "@opencode-ai/sdk/v2/event-time"

/**
 * The session.next.* events that mutate per-session message state. Extracted
 * verbatim from the former inline switch in sync.tsx so the state machine can
 * be tested directly (no render fixture) and later unified with the server
 * updater's Adapter seam.
 *
 * Deliberately narrower than the server-side SessionMessageUpdater: no
 * `metadata`/`LEGACY_MESSAGE_ID` bookkeeping, no attachment derivation on
 * tool.success, and no agent/model.switched cases — preserving the exact TUI
 * behavior this module was extracted from.
 */
export type MessageSyncEvent = Extract<Event, { type: `session.next.${string}` }>

type ActiveAssistantCache = {
  assistant: SessionMessageAssistant | undefined
  index: number
  head: SessionMessage | undefined
  length: number
  tail: SessionMessage | undefined
}

// Message drafts are caller-owned arrays (plain arrays in tests, stable Solid
// store proxies in the TUI) that persist for a session's lifetime. Caching the
// direct assistant reference survives compaction/shell/prompt unshifts ahead of
// it; head + length + tail checks invalidate the cache whenever the array is
// mutated outside the reducer (e.g. Solid's reconcile) or replaced.
const activeAssistantCaches = new WeakMap<SessionMessage[], ActiveAssistantCache>()

function activeAssistant(messages: SessionMessage[]): SessionMessageAssistant | undefined {
  const cache = activeAssistantCaches.get(messages)
  if (
    cache &&
    messages[0] === cache.head &&
    messages.length === cache.length &&
    messages[messages.length - 1] === cache.tail
  ) {
    if (cache.assistant) {
      if (!cache.assistant.time.completed && messages[cache.index] === cache.assistant) return cache.assistant
    } else {
      return undefined
    }
  }

  let index = -1
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (message.type === "assistant" && !message.time.completed) {
      index = i
      break
    }
  }
  const candidate = index < 0 ? undefined : messages[index]
  const assistant = candidate?.type === "assistant" ? candidate : undefined
  activeAssistantCaches.set(messages, {
    assistant,
    index,
    head: messages[0],
    length: messages.length,
    tail: messages[messages.length - 1],
  })
  return assistant
}

function activeCompaction(messages: SessionMessage[]) {
  const index = messages.findIndex((message) => message.type === "compaction")
  if (index < 0) return
  const compaction = messages[index]
  return compaction?.type === "compaction" ? compaction : undefined
}

function activeShell(messages: SessionMessage[], callID: string) {
  const index = messages.findIndex((message) => message.type === "shell" && message.callID === callID)
  if (index < 0) return
  const shell = messages[index]
  return shell?.type === "shell" ? shell : undefined
}

function latestTool(assistant: SessionMessageAssistant | undefined, callID?: string) {
  return assistant?.content.findLast(
    (item): item is SessionMessageAssistantTool => item.type === "tool" && (callID === undefined || item.id === callID),
  )
}

function latestText(assistant: SessionMessageAssistant | undefined) {
  return assistant?.content.findLast((item): item is SessionMessageAssistantText => item.type === "text")
}

function latestReasoning(assistant: SessionMessageAssistant | undefined, reasoningID: string) {
  return assistant?.content.findLast(
    (item): item is SessionMessageAssistantReasoning => item.type === "reasoning" && item.id === reasoningID,
  )
}

/**
 * Applies one message-state event to the session's message slice **in place**
 * (newest-first ordering, matching the V2 read model). The caller owns the
 * array — a SolidJS store draft — so mutation must stay side-effect free
 * beyond it. Unknown event types are ignored.
 */
export function reduceMessageEvent(messages: SessionMessage[], event: MessageSyncEvent): void {
  switch (event.type) {
    case "session.next.prompted": {
      messages.unshift({
        id: event.id,
        type: "user",
        text: event.properties.prompt.text,
        files: event.properties.prompt.files,
        agents: event.properties.prompt.agents,
        subtask: event.properties.prompt.subtask,
        agent: event.properties.agent,
        model: event.properties.model,
        time: { created: eventTime(event.properties.timestamp) },
      })
      break
    }
    case "session.next.synthetic": {
      messages.unshift({
        id: event.id,
        type: "synthetic",
        sessionID: event.properties.sessionID,
        text: event.properties.text,
        time: { created: eventTime(event.properties.timestamp) },
      })
      break
    }
    case "session.next.shell.started": {
      // Tool-side bash already has a tool item with this callID on the active
      // assistant — unshifting a shell record would render the call twice.
      // `!` shell (no matching tool item) keeps unshifting as before; the
      // later shell.ended then no-ops via activeShell finding no record.
      if (latestTool(activeAssistant(messages), event.properties.callID)) break
      messages.unshift({
        id: event.id,
        type: "shell",
        callID: event.properties.callID,
        command: event.properties.command,
        output: "",
        time: { created: eventTime(event.properties.timestamp) },
      })
      break
    }
    case "session.next.shell.ended": {
      const match = activeShell(messages, event.properties.callID)
      if (!match) return
      match.output = event.properties.output
      match.time.completed = eventTime(event.properties.timestamp)
      break
    }
    case "session.next.step.started": {
      const currentAssistant = activeAssistant(messages)
      if (currentAssistant) currentAssistant.time.completed = eventTime(event.properties.timestamp)
      messages.unshift({
        id: event.id,
        type: "assistant",
        agent: event.properties.agent,
        model: event.properties.model,
        content: [],
        snapshot: event.properties.snapshot ? { start: event.properties.snapshot } : undefined,
        time: { created: eventTime(event.properties.timestamp) },
      })
      break
    }
    case "session.next.step.ended": {
      const currentAssistant = activeAssistant(messages)
      if (!currentAssistant) return
      currentAssistant.time.completed = eventTime(event.properties.timestamp)
      currentAssistant.finish = event.properties.finish
      currentAssistant.cost = event.properties.cost
      currentAssistant.tokens = event.properties.tokens
      if (event.properties.snapshot)
        currentAssistant.snapshot = { ...currentAssistant.snapshot, end: event.properties.snapshot }
      break
    }
    case "session.next.step.failed": {
      const currentAssistant = activeAssistant(messages)
      if (!currentAssistant) return
      currentAssistant.time.completed = eventTime(event.properties.timestamp)
      currentAssistant.finish = "error"
      currentAssistant.error = event.properties.error
      break
    }
    case "session.next.text.started": {
      activeAssistant(messages)?.content.push({ type: "text", text: "" })
      break
    }
    case "session.next.text.delta": {
      const match = latestText(activeAssistant(messages))
      if (match) match.text += event.properties.delta
      break
    }
    case "session.next.text.ended": {
      const match = latestText(activeAssistant(messages))
      if (match) match.text = event.properties.text
      break
    }
    case "session.next.tool.input.started": {
      // Secondary dedupe: a retryable provider failure can re-emit this for a
      // callID that already has a tool item — keep exactly one.
      const assistant = activeAssistant(messages)
      if (assistant && latestTool(assistant, event.properties.callID)) break
      assistant?.content.push({
        type: "tool",
        id: event.properties.callID,
        name: event.properties.name,
        time: { created: eventTime(event.properties.timestamp) },
        state: { status: "pending", input: "" },
      })
      break
    }
    case "session.next.tool.input.delta": {
      const match = latestTool(activeAssistant(messages), event.properties.callID)
      if (match?.state.status === "pending") match.state.input += event.properties.delta
      break
    }
    case "session.next.tool.called": {
      const match = latestTool(activeAssistant(messages), event.properties.callID)
      if (!match) return
      match.time.ran = eventTime(event.properties.timestamp)
      match.provider = event.properties.provider
      const progress = match.state.status === "running" ? match.state : undefined
      match.state = {
        status: "running",
        input: event.properties.input,
        structured: progress?.structured ?? {},
        content: progress?.content ?? [],
      }
      break
    }
    case "session.next.tool.progress": {
      const match = latestTool(activeAssistant(messages), event.properties.callID)
      if (!match) return
      if (match.state.status === "pending") {
        // Tool metadata may arrive from the executor before the provider emits
        // tool.called (the task tool creates its child session in this window).
        // Promote the pending part so the progress payload survives the later
        // called event and the task renderer can navigate to the child.
        match.state = {
          status: "running",
          input: {},
          structured: event.properties.structured,
          content: [...event.properties.content],
        }
        return
      }
      if (match.state.status !== "running") return
      match.state.structured = event.properties.structured
      match.state.content = [...event.properties.content]
      break
    }
    case "session.next.tool.success": {
      const match = latestTool(activeAssistant(messages), event.properties.callID)
      if (match?.state.status !== "running") return
      match.state = {
        status: "completed",
        input: match.state.input,
        structured: event.properties.structured,
        content: [...event.properties.content],
      }
      match.provider = event.properties.provider
      match.time.completed = eventTime(event.properties.timestamp)
      break
    }
    case "session.next.tool.failed": {
      const match = latestTool(activeAssistant(messages), event.properties.callID)
      if (match?.state.status !== "running") return
      match.state = {
        status: "error",
        error: event.properties.error,
        input: match.state.input,
        structured: match.state.structured,
        content: match.state.content,
      }
      match.provider = event.properties.provider
      match.time.completed = eventTime(event.properties.timestamp)
      break
    }
    case "session.next.reasoning.started": {
      activeAssistant(messages)?.content.push({
        type: "reasoning",
        id: event.properties.reasoningID,
        text: "",
      })
      break
    }
    case "session.next.reasoning.delta": {
      const match = latestReasoning(activeAssistant(messages), event.properties.reasoningID)
      if (match) match.text = (match.text ?? "") + event.properties.delta
      break
    }
    case "session.next.reasoning.ended": {
      const match = latestReasoning(activeAssistant(messages), event.properties.reasoningID)
      // Older/corrupt payloads may omit `text`; keep streamed deltas instead of blanking them.
      if (match && typeof event.properties.text === "string") match.text = event.properties.text
      break
    }
    case "session.next.compaction.started": {
      messages.unshift({
        id: event.id,
        type: "compaction",
        reason: event.properties.reason,
        summary: "",
        time: { created: eventTime(event.properties.timestamp) },
      })
      break
    }
    case "session.next.compaction.delta": {
      const match = activeCompaction(messages)
      if (match) match.summary += event.properties.text
      break
    }
    case "session.next.compaction.ended": {
      const match = activeCompaction(messages)
      if (!match) return
      match.summary = event.properties.text
      match.include = event.properties.include
      if (event.properties.status) match.status = event.properties.status
      if (event.properties.error) match.error = event.properties.error
      break
    }
  }
}
