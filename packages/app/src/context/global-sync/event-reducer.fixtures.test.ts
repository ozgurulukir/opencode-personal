import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message, Part } from "@opencode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { State } from "./types"
import { applyDirectoryEvent } from "./event-reducer"
import { scenarios, type FixtureEvent } from "@opencode-ai/sdk/test/session-semantic/fixtures"
import type { MessageSummary, PartSummary } from "@opencode-ai/sdk/test/session-semantic/summary"

/**
 * Client side of the shared semantic fixtures (#810).
 *
 * Runs the same canonical event sequences as the server suite
 * (`packages/opencode/test/v2/session-semantic-fixtures.test.ts`) through
 * `applyDirectoryEvent` using the harness pattern from
 * `event-reducer.test.ts` (`createStore(baseState())` + dispatch). Each
 * fixture event maps `{id, type, data}` → wire `{id, type, properties: data}`.
 *
 * The Solid store is reduced to the same semantic summaries the server
 * asserts (`summarizeClient`), so one expectation locks both
 * implementations. This is the suite that would have caught the pre-#808
 * `session.next.retried` client no-op drift.
 *
 * Fixture source lives in `packages/sdk/js/test/session-semantic/` and is
 * imported through the workspace SDK package export
 * `@opencode-ai/sdk/test/session-semantic/*` (test-only; no production code
 * depends on it).
 */

const SESSION = "ses_fixture"
const SHELL_SYNTHETIC_TEXT = "The following tool was executed by the user"

const baseState = (input: Partial<State> = {}) =>
  ({
    status: "complete",
    agent: [],
    command: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider: {} as State["provider"],
    config: {} as State["config"],
    path: { directory: "/tmp" } as State["path"],
    session: [],
    sessionTotal: 0,
    session_status: {},
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp: {},
    lsp: [],
    vcs: undefined,
    limit: 10,
    message: {},
    part: {},
    ...input,
  }) as State

function toolSummary(part: Extract<Part, { type: "tool" }>): PartSummary {
  const state = part.state
  if (state.status === "pending") {
    return { type: "tool", id: part.callID, name: part.tool, state: "pending", raw: state.raw }
  }
  if (state.status === "running") {
    return { type: "tool", id: part.callID, name: part.tool, state: "running", input: state.input }
  }
  if (state.status === "completed") {
    return { type: "tool", id: part.callID, name: part.tool, state: "completed", input: state.input, output: state.output }
  }
  return { type: "tool", id: part.callID, name: part.tool, state: "error", input: state.input, error: state.error }
}

/**
 * Client parts are stored sorted by part id. Text/tool/etc. ids embed a
 * zero-padded insertion index (`${messageID}:NNNN:type`) assigned from
 * `parts.length` at creation, so indices are sequential over ALL parts —
 * reasoning parts (`${messageID}:reasoning:${reasoningID}`, no index)
 * occupy the gaps in the indexed sequence. Assign reasoning parts to gap
 * positions in `reasoningOrder` (reasoningID → `reasoning.started` event
 * index, built by the runner) and sort everything by effective index,
 * recovering stream order like the server's content array.
 */
function orderedParts(parts: Part[], reasoningOrder: Map<string, number>): Part[] {
  const indexed = (part: Part) => {
    const match = part.id.match(/:(\d{4}):(text|file|agent|tool|synthetic|compaction|subtask)$/)
    return match ? Number(match[1]) : undefined
  }
  const reasoningID = (part: Part) =>
    part.type === "reasoning" ? part.id.slice(part.id.indexOf(":reasoning:") + ":reasoning:".length) : undefined

  const taken = new Set(parts.map(indexed).filter((value): value is number => value !== undefined))
  const max = taken.size ? Math.max(...taken) : -1
  const gaps: number[] = []
  for (let i = 0; i <= max; i++) if (!taken.has(i)) gaps.push(i)

  const reasoningParts = parts
    .filter((part) => reasoningID(part) !== undefined)
    .sort((a, b) => (reasoningOrder.get(reasoningID(a)!) ?? 0) - (reasoningOrder.get(reasoningID(b)!) ?? 0))

  const effective = new Map<Part, number>()
  for (const part of parts) {
    const index = indexed(part)
    if (index !== undefined) effective.set(part, index)
  }
  reasoningParts.forEach((part, i) => {
    // Gap slot if one exists, else append after the highest taken index.
    effective.set(part, gaps[i] ?? max + 1 + i)
  })

  return [...parts].sort((a, b) => (effective.get(a) ?? 0) - (effective.get(b) ?? 0))
}

function partSummary(part: Part): PartSummary {
  if (part.type === "text") {
    return { type: "text", ...(part.synthetic ? { synthetic: true } : {}), text: part.text }
  }
  if (part.type === "reasoning") {
    // Client reasoning ids are `${messageID}:reasoning:${reasoningID}`; the
    // semantic id is the reasoningID suffix (server stores it bare).
    return { type: "reasoning", id: part.id.slice(part.id.indexOf(":reasoning:") + ":reasoning:".length), text: part.text }
  }
  if (part.type === "tool") return toolSummary(part)
  if (part.type === "compaction") return { type: "compaction" }
  return { type: part.type }
}

function assistantErrorMessage(message: AssistantMessage): string | undefined {
  const error = message.error as { data?: { message?: string } } | undefined
  return error?.data?.message
}

/**
 * Reduce the Solid store slices for SESSION to semantic summaries.
 * Wrapper expansions fold back to single summaries:
 *   - shell: user wrapper (synthetic text) + `${wrapper}:assistant` bash tool
 *     → `{kind:"shell", ...}` keyed by the wrapper (shell.started) id;
 *   - compaction: user wrapper with compaction part (+ summary text part)
 *     → `{kind:"compaction", ...}`.
 * Non-comment synthetic summaries are dropped on the client by design
 * (handleSynthetic only renders comment notes); the server keeps the row —
 * that documented delta is filtered here, per summary.ts.
 */
/**
 * The client store keeps messages/parts sorted by id (Binary.search insert),
 * while the server keeps insertion order. The semantic order both sides
 * share is the event order, which for these fixtures equals timestamp order
 * of message creation — except compaction wrappers, whose ids sort before
 * the preceding user message. Restore insertion order by created time
 * (stable for equal timestamps), and parts by their zero-padded index id.
 */
function insertionOrder(messages: Message[]): Message[] {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => (a.message.time.created - b.message.time.created) || (a.index - b.index))
    .map((entry) => entry.message)
}

function summarizeClient(store: State, reasoningOrder: Map<string, number>): MessageSummary[] {
  const messages = insertionOrder((store.message[SESSION] ?? []) as Message[])
  const out: MessageSummary[] = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const parts = orderedParts((store.part[message.id] ?? []) as Part[], reasoningOrder).map(partSummary)

    // Shell wrapper: synthetic user text followed by `${id}:assistant`.
    if (message.role === "user" && parts.some((p) => p.text === SHELL_SYNTHETIC_TEXT)) {
      const assistantID = `${message.id}:assistant`
      const assistant = messages.find((m) => m.id === assistantID) as AssistantMessage | undefined
      const tool = ((store.part[assistantID] ?? []) as Part[]).find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool")
      out.push({
        kind: "shell",
        id: message.id,
        callID: tool?.callID ?? "",
        command: (tool?.state.input as { command?: string } | undefined)?.command ?? "",
        output: tool?.state.status === "completed" ? tool.state.output : "",
        completed: assistant?.time.completed !== undefined,
        // Shell summaries carry command/output at message level; the folded
        // tool part omits input on both sides (see summary.ts).
        parts: tool
          ? [
              {
                type: "tool",
                id: tool.callID,
                name: "bash",
                state: tool.state.status === "completed" ? "completed" : "running",
                ...(tool.state.status === "completed" ? { output: tool.state.output } : {}),
              },
            ]
          : [],
      })
      continue
    }
    // Folded shell assistant (consumed by the wrapper branch above).
    if (message.id.endsWith(":assistant")) {
      const wrapper = messages.find((m) => m.id === message.id.slice(0, -":assistant".length))
      const wrapperParts = orderedParts((store.part[wrapper?.id ?? ""] ?? []) as Part[], reasoningOrder).map(partSummary)
      if (wrapper && wrapperParts.some((p) => p.text === SHELL_SYNTHETIC_TEXT)) continue
    }
    // Compaction wrapper: user message carrying a compaction part.
    if (message.role === "user" && parts.some((p) => p.type === "compaction")) {
      const compaction = (store.part[message.id] ?? []).find((p) => p.type === "compaction")
      const summary = parts.find((p) => p.type === "text")?.text ?? ""
      out.push({
        kind: "compaction",
        id: message.id,
        reason: compaction?.type === "compaction" && compaction.auto ? "auto" : "manual",
        summary,
        parts: [{ type: "compaction" }],
      })
      continue
    }
    if (message.role === "user") {
      out.push({ kind: "user", id: message.id, parts })
      continue
    }
    const assistant = message as AssistantMessage
    out.push({
      kind: "assistant",
      id: message.id,
      completed: assistant.time.completed !== undefined,
      ...(assistant.finish !== undefined ? { finish: assistant.finish } : {}),
      ...(assistantErrorMessage(assistant) !== undefined ? { error: assistantErrorMessage(assistant) } : {}),
      parts,
    })
  }
  return out
}

/**
 * The client V1 store does not retain compaction `status`/`error`
 * (handleCompactionEnded folds only the summary text; the reload converter
 * drops them too). Those server projection fields are stripped from the
 * expectation on this side — a documented representation delta in
 * summary.ts, not hidden drift: summary text and reason still lock.
 */
function clientExpectation(scenario: (typeof scenarios)[number]): MessageSummary[] {
  return scenario.expect.flatMap((summary): MessageSummary[] => {
    if (summary.kind === "synthetic") return []
    if (summary.kind !== "compaction") return [summary]
    const { status: _status, error: _error, ...rest } = summary
    return [rest]
  })
}

const wire = (event: FixtureEvent) => ({ id: event.id, type: event.type, properties: event.data })

describe("shared semantic fixtures (client reducer)", () => {
  for (const scenario of scenarios) {
    test(scenario.id, () => {
      const [store, setStore] = createStore(baseState())
      for (const event of scenario.events) {
        applyDirectoryEvent({
          event: wire(event),
          store,
          setStore,
          push() {},
          directory: "/tmp",
          loadLsp() {},
        })
      }
      const reasoningOrder = new Map<string, number>()
      scenario.events.forEach((event, index) => {
        if (event.type === "session.next.reasoning.started") {
          reasoningOrder.set(String(event.data.reasoningID), index)
        }
      })
      expect(summarizeClient(store, reasoningOrder)).toEqual(clientExpectation(scenario))
    })
  }
})
