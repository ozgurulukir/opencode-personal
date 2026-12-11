/**
 * Shared semantic fixtures for the server projector and the client reducer
 * (issue #810) — single source of truth, consumed verbatim by both suites:
 *   - server: `packages/opencode/test/v2/session-semantic-fixtures.test.ts`
 *     decodes each event into `SessionEvent.Event` and feeds `update()` with
 *     the in-memory adapter;
 *   - client: `packages/app/src/context/global-sync/event-reducer.fixtures.test.ts`
 *     maps each event onto the wire shape `{ id, type, properties }` and
 *     feeds `applyDirectoryEvent`.
 *
 * Canonical form: `{ id, type, data }` — exactly the JSON shape of a decoded
 * `SessionEvent.Event` (`packages/opencode/src/v2/session-event.ts`, built by
 * `EventV2.define` in `packages/opencode/src/v2/event.ts`) with two JSON-safe
 * substitutions, restored by each consumer's decoder:
 *   - `data.timestamp` is epoch millis (number) on the wire; the server
 *     decodes it to `DateTime.Utc` via `DateTimeUtcFromMillis`.
 *   - branded ids (`sessionID`, model `id`/`providerID`/`variant`) are plain
 *     strings here; the server brands them and the client uses them as-is.
 *
 * The expected outcomes are semantic summaries (see `summary.ts`), not raw
 * DB-row / Solid-store shapes, so the same expectation locks both sides.
 * The future shared reducer core (#736) can consume these sequences as-is:
 * they are plain JSON-compatible data with no harness-specific encoding.
 *
 * Per-scenario `expect` notes (in each scenario's `description`) document
 * the representation differences that the summary layer normalizes (e.g.
 * the client synthesizes a user wrapper around shell/compaction messages
 * while the server stores one row).
 *
 * Lives under `packages/sdk/js/test/session-semantic/` so both packages
 * import it via the workspace SDK package instead of a cross-package
 * relative path into another package's rootDir. Test-only: production
 * entry points (`src/v2/*`) do not re-export this module.
 */

import type { MessageSummary } from "./summary"

export type FixtureEvent = {
  /** Stable event id. For message-producing events this is also the message id. */
  id: string
  type: string
  /** Event payload (`data` on the server, `properties` on the wire). */
  data: Record<string, unknown>
}

export type FixtureScenario = {
  /** Stable scenario id, used as the test name on both sides. */
  id: string
  description: string
  events: FixtureEvent[]
  /**
   * Expected semantic summary: ordered message summaries, each with ordered
   * part summaries ({type, id, text?, state?, ...}). Written against the
   * server projection; the client summary must match it after normalization
   * (see `summary.ts` for the exact rules and known representation deltas).
   */
  expect: MessageSummary[]
}

const SESSION = "ses_fixture"
const MODEL = { id: "gpt-fixture", providerID: "openai-fixture", variant: "default" }

const ev = (id: string, type: string, data: Record<string, unknown>): FixtureEvent => ({ id, type, data })

const base = (timestamp: number) => ({ sessionID: SESSION, timestamp })

const prompted = (id: string, timestamp: number, text: string) =>
  ev(id, "session.next.prompted", { ...base(timestamp), prompt: { text }, agent: "build", model: MODEL })

const stepStarted = (id: string, timestamp: number) =>
  ev(id, "session.next.step.started", { ...base(timestamp), agent: "build", model: MODEL })

const textStarted = (id: string, timestamp: number) => ev(id, "session.next.text.started", base(timestamp))
const textDelta = (id: string, delta: string) => ev(id, "session.next.text.delta", { sessionID: SESSION, delta })
const textEnded = (id: string, timestamp: number, text: string) =>
  ev(id, "session.next.text.ended", { ...base(timestamp), text })

const toolInputStarted = (id: string, timestamp: number, callID: string, name: string) =>
  ev(id, "session.next.tool.input.started", { ...base(timestamp), callID, name })
const toolInputDelta = (id: string, callID: string, delta: string) =>
  ev(id, "session.next.tool.input.delta", { sessionID: SESSION, timestamp: 0, callID, delta })
const toolCalled = (id: string, timestamp: number, callID: string, input: Record<string, unknown>) =>
  ev(id, "session.next.tool.called", {
    ...base(timestamp),
    callID,
    tool: "bash",
    input,
    provider: { executed: true },
  })
const toolProgress = (id: string, callID: string, structured: Record<string, unknown>) =>
  ev(id, "session.next.tool.progress", { sessionID: SESSION, timestamp: 0, callID, structured, content: [] })
const toolSuccess = (
  id: string,
  timestamp: number,
  callID: string,
  structured: Record<string, unknown>,
  text: string,
) =>
  ev(id, "session.next.tool.success", {
    ...base(timestamp),
    callID,
    structured,
    content: [{ type: "text", text }],
    provider: { executed: true },
  })
const toolFailed = (id: string, timestamp: number, callID: string, message: string) =>
  ev(id, "session.next.tool.failed", {
    ...base(timestamp),
    callID,
    error: { type: "unknown", message },
    provider: { executed: true },
  })

const stepEnded = (id: string, timestamp: number, finish: string) =>
  ev(id, "session.next.step.ended", {
    ...base(timestamp),
    finish,
    cost: 0,
    tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
  })

export const scenarios: FixtureScenario[] = [
  {
    id: "prompted-step-text",
    description: "prompted → step started → text started/delta/ended → step ended",
    events: [
      prompted("evt_prompt_1", 1, "hello fixture"),
      stepStarted("evt_step_1", 2),
      textStarted("evt_text_1", 3),
      textDelta("evt_text_2", "hel"),
      textDelta("evt_text_3", "lo"),
      textEnded("evt_text_4", 6, "hello"),
      stepEnded("evt_step_end_1", 7, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_1", parts: [{ type: "text", text: "hello fixture" }] },
      {
        kind: "assistant",
        id: "evt_step_1",
        completed: true,
        finish: "stop",
        parts: [{ type: "text", text: "hello" }],
      },
    ],
  },
  {
    id: "step-failed",
    description: "prompted → step started → partial text → step failed (error, finish=error)",
    events: [
      prompted("evt_prompt_2", 1, "fail please"),
      stepStarted("evt_step_2", 2),
      textStarted("evt_text_10", 3),
      textDelta("evt_text_11", "partial"),
      ev("evt_step_fail_1", "session.next.step.failed", {
        ...base(5),
        error: { type: "unknown", message: "provider exploded" },
      }),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_2", parts: [{ type: "text", text: "fail please" }] },
      {
        kind: "assistant",
        id: "evt_step_2",
        completed: true,
        finish: "error",
        error: "provider exploded",
        parts: [{ type: "text", text: "partial" }],
      },
    ],
  },
  {
    id: "text-streaming",
    description: "text started/delta accumulation without text.ended (still streaming)",
    events: [
      prompted("evt_prompt_3", 1, "stream please"),
      stepStarted("evt_step_3", 2),
      textStarted("evt_text_20", 3),
      textDelta("evt_text_21", "strea"),
      textDelta("evt_text_22", "ming"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_3", parts: [{ type: "text", text: "stream please" }] },
      {
        kind: "assistant",
        id: "evt_step_3",
        completed: false,
        parts: [{ type: "text", text: "streaming" }],
      },
    ],
  },
  {
    id: "tool-lifecycle-success",
    description: "tool input started/delta → ended → called → progress → success",
    events: [
      prompted("evt_prompt_4", 1, "run ls"),
      stepStarted("evt_step_4", 2),
      toolInputStarted("evt_tool_1", 3, "call_1", "bash"),
      toolInputDelta("evt_tool_2", "call_1", '{"command":'),
      toolInputDelta("evt_tool_3", "call_1", '"ls"}'),
      ev("evt_tool_4", "session.next.tool.input.ended", { ...base(4), callID: "call_1", text: '{"command":"ls"}' }),
      toolCalled("evt_tool_5", 5, "call_1", { command: "ls" }),
      toolProgress("evt_tool_6", "call_1", { partial: true }),
      toolSuccess("evt_tool_7", 7, "call_1", { done: true }, "out"),
      stepEnded("evt_step_end_4", 8, "tool-calls"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_4", parts: [{ type: "text", text: "run ls" }] },
      {
        kind: "assistant",
        id: "evt_step_4",
        completed: true,
        finish: "tool-calls",
        parts: [
          {
            type: "tool",
            id: "call_1",
            name: "bash",
            state: "completed",
            input: { command: "ls" },
            output: "out",
          },
        ],
      },
    ],
  },
  {
    id: "tool-pending-streaming",
    description: "tool input started/delta only (pending; raw input accumulates)",
    events: [
      prompted("evt_prompt_5", 1, "run pwd"),
      stepStarted("evt_step_5", 2),
      toolInputStarted("evt_tool_10", 3, "call_2", "bash"),
      toolInputDelta("evt_tool_11", "call_2", '{"comm'),
      toolInputDelta("evt_tool_12", "call_2", 'and":"pwd"}'),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_5", parts: [{ type: "text", text: "run pwd" }] },
      {
        kind: "assistant",
        id: "evt_step_5",
        completed: false,
        parts: [{ type: "tool", id: "call_2", name: "bash", state: "pending", raw: '{"command":"pwd"}' }],
      },
    ],
  },
  {
    id: "tool-failed",
    description: "tool called → failed (error state, message preserved)",
    events: [
      prompted("evt_prompt_6", 1, "run bad"),
      stepStarted("evt_step_6", 2),
      toolInputStarted("evt_tool_20", 3, "call_3", "bash"),
      toolCalled("evt_tool_21", 4, "call_3", { command: "bad" }),
      toolFailed("evt_tool_22", 5, "call_3", "boom happened"),
      stepEnded("evt_step_end_6", 6, "tool-calls"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_6", parts: [{ type: "text", text: "run bad" }] },
      {
        kind: "assistant",
        id: "evt_step_6",
        completed: true,
        finish: "tool-calls",
        parts: [
          {
            type: "tool",
            id: "call_3",
            name: "bash",
            state: "error",
            input: { command: "bad" },
            error: "boom happened",
          },
        ],
      },
    ],
  },
  {
    id: "tool-input-secondary-dedupe",
    description:
      "re-emitted tool.input.started for same callID after retryable failure keeps exactly one tool part (secondary dedupe)",
    events: [
      prompted("evt_prompt_7", 1, "run ls twice"),
      stepStarted("evt_step_7", 2),
      toolInputStarted("evt_tool_30", 3, "call_4", "bash"),
      toolInputStarted("evt_tool_31", 4, "call_4", "bash"),
      toolInputDelta("evt_tool_32", "call_4", '{"command":"ls"}'),
      toolCalled("evt_tool_33", 6, "call_4", { command: "ls" }),
      toolSuccess("evt_tool_34", 7, "call_4", {}, "out"),
      stepEnded("evt_step_end_7", 8, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_7", parts: [{ type: "text", text: "run ls twice" }] },
      {
        kind: "assistant",
        id: "evt_step_7",
        completed: true,
        finish: "stop",
        parts: [
          {
            type: "tool",
            id: "call_4",
            name: "bash",
            state: "completed",
            input: { command: "ls" },
            output: "out",
          },
        ],
      },
    ],
  },
  {
    id: "reasoning-streaming",
    description: "reasoning started/delta/ended keyed by reasoningID",
    events: [
      prompted("evt_prompt_8", 1, "think hard"),
      stepStarted("evt_step_8", 2),
      ev("evt_reason_1", "session.next.reasoning.started", { ...base(3), reasoningID: "rsn_1" }),
      ev("evt_reason_2", "session.next.reasoning.delta", { sessionID: SESSION, timestamp: 0, reasoningID: "rsn_1", delta: "thin" }),
      ev("evt_reason_3", "session.next.reasoning.delta", { sessionID: SESSION, timestamp: 0, reasoningID: "rsn_1", delta: "king" }),
      ev("evt_reason_4", "session.next.reasoning.ended", { ...base(6), reasoningID: "rsn_1", text: "thinking" }),
      textStarted("evt_text_30", 7),
      textEnded("evt_text_31", 8, "done thinking"),
      stepEnded("evt_step_end_8", 9, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_8", parts: [{ type: "text", text: "think hard" }] },
      {
        kind: "assistant",
        id: "evt_step_8",
        completed: true,
        finish: "stop",
        parts: [
          { type: "reasoning", id: "rsn_1", text: "thinking" },
          { type: "text", text: "done thinking" },
        ],
      },
    ],
  },
  {
    id: "shell-bang",
    description:
      "! shell: shell started/ended with no active step assistant. Server stores one shell row; client expands to user wrapper + assistant bash tool. Summary normalizes both to a single shell summary.",
    events: [
      prompted("evt_prompt_9", 1, "hi"),
      ev("evt_shell_1", "session.next.shell.started", { ...base(2), callID: "call_shell", command: "ls" }),
      ev("evt_shell_2", "session.next.shell.ended", { ...base(3), callID: "call_shell", output: "out" }),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_9", parts: [{ type: "text", text: "hi" }] },
      {
        kind: "shell",
        id: "evt_shell_1",
        callID: "call_shell",
        command: "ls",
        output: "out",
        completed: true,
        parts: [{ type: "tool", id: "call_shell", name: "bash", state: "completed", output: "out" }],
      },
    ],
  },
  {
    id: "shell-tool-side",
    description:
      "tool-side bash: tool item exists before shell.started, so shell.started/ended must not duplicate or complete the step assistant; tool.success owns the part.",
    events: [
      prompted("evt_prompt_10", 1, "run ls via tool"),
      stepStarted("evt_step_10", 2),
      toolInputStarted("evt_tool_40", 3, "call_5", "bash"),
      toolCalled("evt_tool_41", 4, "call_5", { command: "ls" }),
      ev("evt_shell_10", "session.next.shell.started", { ...base(5), callID: "call_5", command: "ls" }),
      ev("evt_shell_11", "session.next.shell.ended", { ...base(6), callID: "call_5", output: "ignored" }),
      toolSuccess("evt_tool_42", 7, "call_5", {}, "real-out"),
      stepEnded("evt_step_end_10", 8, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_10", parts: [{ type: "text", text: "run ls via tool" }] },
      {
        kind: "assistant",
        id: "evt_step_10",
        completed: true,
        finish: "stop",
        parts: [
          {
            type: "tool",
            id: "call_5",
            name: "bash",
            state: "completed",
            input: { command: "ls" },
            output: "real-out",
          },
        ],
      },
    ],
  },
  {
    id: "compaction",
    description:
      "compaction started/delta/ended. Server stores one compaction row (summary); client expands to user wrapper + compaction part + summary text part. Summary normalizes both to a single compaction summary.",
    events: [
      prompted("evt_prompt_11", 1, "long chat"),
      ev("evt_comp_1", "session.next.compaction.started", { ...base(2), reason: "auto" }),
      ev("evt_comp_2", "session.next.compaction.delta", { sessionID: SESSION, timestamp: 0, text: "sum" }),
      ev("evt_comp_3", "session.next.compaction.delta", { sessionID: SESSION, timestamp: 0, text: "mary" }),
      ev("evt_comp_4", "session.next.compaction.ended", { ...base(5), text: "summary", status: "ok" }),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_11", parts: [{ type: "text", text: "long chat" }] },
      {
        kind: "compaction",
        id: "evt_comp_1",
        reason: "auto",
        summary: "summary",
        status: "ok",
        parts: [{ type: "compaction" }],
      },
    ],
  },
  {
    id: "compaction-failed",
    description: "failed compaction ended with empty text drops the partial streamed summary on both sides.",
    events: [
      prompted("evt_prompt_12", 1, "long chat"),
      ev("evt_comp_10", "session.next.compaction.started", { ...base(2), reason: "manual" }),
      ev("evt_comp_11", "session.next.compaction.delta", { sessionID: SESSION, timestamp: 0, text: "partial" }),
      ev("evt_comp_12", "session.next.compaction.ended", {
        ...base(4),
        text: "",
        status: "failed",
        error: "ContextOverflowError",
      }),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_12", parts: [{ type: "text", text: "long chat" }] },
      {
        kind: "compaction",
        id: "evt_comp_10",
        reason: "manual",
        summary: "",
        status: "failed",
        error: "ContextOverflowError",
        parts: [{ type: "compaction" }],
      },
    ],
  },
  {
    id: "retried-cleanup",
    description:
      "failed attempt projects text+tool+reasoning, retried clears the active assistant, fresh stream (no new step.started) repopulates the SAME assistant without duplication. Locks the #808 client drift (pre-#808 client was a no-op here).",
    events: [
      prompted("evt_prompt_13", 1, "retry me"),
      stepStarted("evt_step_13", 2),
      textStarted("evt_text_40", 3),
      textDelta("evt_text_41", "partial"),
      textEnded("evt_text_42", 5, "partial"),
      toolInputStarted("evt_tool_50", 6, "call_6", "bash"),
      toolCalled("evt_tool_51", 7, "call_6", { command: "ls" }),
      ev("evt_reason_10", "session.next.reasoning.started", { ...base(8), reasoningID: "rsn_stale" }),
      ev("evt_reason_11", "session.next.reasoning.delta", {
        sessionID: SESSION,
        timestamp: 0,
        reasoningID: "rsn_stale",
        delta: "stale thought",
      }),
      ev("evt_retry_1", "session.next.retried", {
        ...base(10),
        attempt: 1,
        error: { message: "boom", isRetryable: true },
      }),
      textStarted("evt_text_43", 11),
      textDelta("evt_text_44", "fresh"),
      textEnded("evt_text_45", 13, "fresh"),
      stepEnded("evt_step_end_13", 14, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_13", parts: [{ type: "text", text: "retry me" }] },
      {
        kind: "assistant",
        id: "evt_step_13",
        completed: true,
        finish: "stop",
        parts: [{ type: "text", text: "fresh" }],
      },
    ],
  },
  {
    id: "retried-then-step-started",
    description:
      "retried clears content, then a NEW step.started completes the (now empty) prior assistant and opens a fresh one. Mirrors the server test shape in session-message-updater.test.ts.",
    events: [
      prompted("evt_prompt_14", 1, "retry me again"),
      stepStarted("evt_step_14", 2),
      textStarted("evt_text_50", 3),
      textEnded("evt_text_51", 4, "partial"),
      ev("evt_retry_2", "session.next.retried", {
        ...base(5),
        attempt: 1,
        error: { message: "boom", isRetryable: true },
      }),
      stepStarted("evt_step_14b", 6),
      textStarted("evt_text_52", 7),
      textEnded("evt_text_53", 8, "after"),
      stepEnded("evt_step_end_14", 9, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_14", parts: [{ type: "text", text: "retry me again" }] },
      { kind: "assistant", id: "evt_step_14", completed: true, parts: [] },
      {
        kind: "assistant",
        id: "evt_step_14b",
        completed: true,
        finish: "stop",
        parts: [{ type: "text", text: "after" }],
      },
    ],
  },
  {
    id: "synthetic-comment",
    description:
      "synthetic comment note attaches to the latest user message as a synthetic text part on both sides (server: synthetic row folds onto the user message in the summary).",
    events: [
      prompted("evt_prompt_15", 1, "hello"),
      ev("evt_synth_1", "session.next.synthetic", {
        ...base(2),
        text: "The user made the following comment regarding line 3 of src/a.ts: fix this",
      }),
    ],
    expect: [
      {
        kind: "user",
        id: "evt_prompt_15",
        parts: [
          { type: "text", text: "hello" },
          {
            type: "text",
            synthetic: true,
            text: "The user made the following comment regarding line 3 of src/a.ts: fix this",
          },
        ],
      },
    ],
  },
  {
    id: "synthetic-noncomment",
    description:
      "non-comment synthetic: server keeps a synthetic row, client renders nothing. Summary keeps the server row; the client expectation drops it (documented delta in summary.ts).",
    events: [
      prompted("evt_prompt_16", 1, "hello"),
      ev("evt_synth_2", "session.next.synthetic", { ...base(2), text: "subagent result" }),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_16", parts: [{ type: "text", text: "hello" }] },
      { kind: "synthetic", id: "evt_synth_2", text: "subagent result", parts: [] },
    ],
  },
  {
    id: "multi-step",
    description: "two sequential steps: step.started completes the prior assistant on both sides.",
    events: [
      prompted("evt_prompt_17", 1, "two steps"),
      stepStarted("evt_step_17", 2),
      textStarted("evt_text_60", 3),
      textEnded("evt_text_61", 4, "first"),
      stepStarted("evt_step_17b", 5),
      textStarted("evt_text_62", 6),
      textEnded("evt_text_63", 7, "second"),
      stepEnded("evt_step_end_17", 8, "stop"),
    ],
    expect: [
      { kind: "user", id: "evt_prompt_17", parts: [{ type: "text", text: "two steps" }] },
      { kind: "assistant", id: "evt_step_17", completed: true, parts: [{ type: "text", text: "first" }] },
      {
        kind: "assistant",
        id: "evt_step_17b",
        completed: true,
        finish: "stop",
        parts: [{ type: "text", text: "second" }],
      },
    ],
  },
]
