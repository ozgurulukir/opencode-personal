// Per-session owner of the V2 `SessionEvent` emission conventions that were
// previously hand-built at every call site (processor in #812; the loop
// helpers create-user-message/shell/subtask/tools in #738): timestamp
// creation, summary gating/suppression, and legacy message ID threading.
// Projectors persist exactly what is emitted, so centralizing these rules
// here makes a missed summary guard structurally difficult instead of a
// case-by-case discipline. The emitter only owns conventions with real
// semantic content — methods that merely forwarded arguments 1:1 stay inline
// at the call site (deletion-test guardrail from #738). Service-level
// emissions outside the turn loop (todo/status/session/compaction/summary/
// revert) are intentionally not routed here: they have no assistant message
// to thread legacy IDs or summary policy from, and share no repeated
// convention beyond the bare timestamp.
import { DateTime, Effect } from "effect"
import { SyncEvent } from "@/sync"
import { SessionEvent } from "@/v2/session-event"
import { Modelv2 } from "@/v2/model"
import { errorMessage } from "@/util/error"
import type { MessageV2 } from "../message-v2"
import type { Provider } from "@/provider/provider"

/**
 * The subset of the assistant message the emitter reads policy from. Passed
 * by reference so `summary` flips mid-stream (compaction turns) are seen.
 */
export interface EmitterMessage {
  // Assistant and user messages share the branded MessageID type, so a
  // single constituent covers both (a union of the two lints as duplicate).
  readonly id: MessageV2.Assistant["id"]
  readonly agent: MessageV2.Assistant["agent"]
  readonly variant?: MessageV2.Assistant["variant"]
  /** Assistant summary flag; user messages expose their own summary shape. */
  readonly summary?: unknown
}

export interface EmitterDeps {
  readonly sync: SyncEvent.Interface
  /**
   * Reads the current assistant message. A function (not a snapshot) so the
   * summary flag is re-read on every emission — processor mutates
   * `ctx.assistantMessage.summary` in place.
   */
  readonly message: () => EmitterMessage
  readonly sessionID: SessionEvent.Step.Started["data"]["sessionID"]
  readonly model: {
    readonly id: Provider.Model["id"]
    readonly providerID: Provider.Model["providerID"]
  }
}

export interface ToolSuccessInput {
  readonly callID: string
  readonly structured: SessionEvent.Tool.Success["data"]["structured"]
  readonly content: SessionEvent.Tool.Success["data"]["content"]
  readonly providerExecuted: boolean
  /** Shared emission timestamp (e.g. a subtask burst); defaults to now. */
  readonly timestamp?: DateTime.Utc
}

export interface ToolFailedInput {
  readonly callID: string
  readonly error: unknown
  readonly providerExecuted: boolean
  /** Shared emission timestamp (e.g. a subtask burst); defaults to now. */
  readonly timestamp?: DateTime.Utc
}

export interface StepEndedInput {
  readonly finish: string
  readonly cost: number
  readonly tokens: SessionEvent.Step.Ended["data"]["tokens"]
  readonly snapshot?: string
  /** Shared emission timestamp (e.g. a subtask burst); defaults to now. */
  readonly timestamp?: DateTime.Utc
}

export interface ToolProgressInput {
  readonly callID: string
  readonly structured: SessionEvent.Tool.Progress["data"]["structured"]
  readonly content: SessionEvent.Tool.Progress["data"]["content"]
  /** Shared emission timestamp; defaults to now. */
  readonly timestamp?: DateTime.Utc
}

export type PromptInput = Omit<SessionEvent.Prompted["data"]["prompt"], "agents" | "files"> & {
  readonly agents?: readonly NonNullable<SessionEvent.Prompted["data"]["prompt"]["agents"]>[number][]
  readonly files?: readonly NonNullable<SessionEvent.Prompted["data"]["prompt"]["files"]>[number][]
}

export interface PromptedInput {
  readonly prompt: PromptInput
  readonly agent: string
  readonly model: SessionEvent.Prompted["data"]["model"]
  /** Legacy user message the projector threads; defaults to `message().id`. */
  readonly legacyMessageID?: MessageV2.User["id"]
  /** Message creation time; defaults to now. */
  readonly timestamp?: DateTime.Utc
}

export interface StepFailedInput {
  readonly error: unknown
  /** `"aborted"` while an abort is in flight, otherwise `"unknown"`. */
  readonly type: "unknown" | "aborted"
}

export interface RetriedInput {
  readonly attempt: number
  readonly message: string
}

/**
 * Typed emission helpers for one assistant message. Construction is cheap
 * and side-effect free; every method is a single `Evidence`-shaped effect
 * mirroring the old inline `sync.run(SessionEvent.*.Sync, …)` payloads
 * byte-for-byte, plus the timestamp/summary/legacy-ID conventions.
 */
export interface SessionEventEmitter {
  /** Tool calls are forbidden while generating a compaction summary. */
  readonly assertNotDuringSummary: (toolName: string) => void
  /** Agent switch for the user message being created (#738 loop migration). */
  readonly emitAgentSwitched: (input: {
    readonly agent: string
    /** Message creation time; defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  /** Model switch for the user message being created (#738 loop migration). */
  readonly emitModelSwitched: (input: {
    readonly model: SessionEvent.ModelSwitched["data"]["model"]
    /** Message creation time; defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  /** User-message projection at creation (#738 loop migration). */
  readonly emitPrompted: (input: PromptedInput) => Effect.Effect<void>
  /** Synthetic user text projection (#738 loop migration). */
  readonly emitSynthetic: (input: {
    readonly text: string
    /** Message creation time; defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  /** User-entered shell command start (#738 loop migration). */
  readonly emitShellStarted: (input: {
    readonly callID: string
    readonly command: string
    /** Shared emission timestamp; defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  /** User-entered shell command end (#738 loop migration). */
  readonly emitShellEnded: (input: {
    readonly callID: string
    readonly output: string
    /** Completion time shared with the persisted part; defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  readonly emitReasoningStarted: (reasoningID: string) => Effect.Effect<void>
  readonly emitReasoningDelta: (input: {
    readonly reasoningID: string
    readonly delta: string
  }) => Effect.Effect<void>
  readonly emitReasoningEnded: (input: {
    readonly reasoningID: string
    readonly text: string
  }) => Effect.Effect<void>
  readonly emitToolInputStarted: (input: {
    readonly callID: string
    readonly name: string
    /** Shared emission timestamp (subtask burst); defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  readonly emitToolInputEnded: (input: {
    readonly callID: string
    /** Shared emission timestamp (subtask burst); defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  readonly emitToolCalled: (input: {
    readonly callID: string
    readonly tool: string
    readonly input: SessionEvent.Tool.Called["data"]["input"]
    readonly providerExecuted: boolean
    readonly providerMetadata?: SessionEvent.Tool.Called["data"]["provider"]["metadata"]
    /** Shared emission timestamp (subtask burst); defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  /** Live-only progress metadata; Success/Failed carry the final state. */
  readonly emitToolProgress: (input: ToolProgressInput) => Effect.Effect<void>
  readonly emitToolSuccess: (input: ToolSuccessInput) => Effect.Effect<void>
  readonly emitToolFailed: (input: ToolFailedInput) => Effect.Effect<void>
  readonly emitStepStarted: (input?: {
    readonly snapshot?: string
    /** Shared emission timestamp (subtask burst); defaults to now. */
    readonly timestamp?: DateTime.Utc
  }) => Effect.Effect<void>
  readonly emitStepEnded: (input: StepEndedInput) => Effect.Effect<void>
  readonly emitStepFailed: (input: StepFailedInput) => Effect.Effect<void>
  readonly emitTextStarted: () => Effect.Effect<void>
  /**
   * Text progress: while generating a compaction summary this substitutes a
   * `Compaction.Delta` (persist:false live channel) for `Text.Delta`,
   * because Text.* events are summary-suppressed — without it the TUI
   * compaction view sticks at "compacting...". The substitution lives here,
   * in one place.
   */
  readonly emitTextDelta: (delta: string) => Effect.Effect<void>
  readonly emitTextEnded: (text: string) => Effect.Effect<void>
  readonly emitRetried: (input: RetriedInput) => Effect.Effect<void>
}

const now = () => DateTime.makeUnsafe(Date.now())

export const createSessionEventEmitter = (deps: EmitterDeps): SessionEventEmitter => {
  const { sync, sessionID } = deps
  const summarizing = () => !!deps.message().summary

  return {
    assertNotDuringSummary: (toolName) => {
      if (summarizing()) {
        throw new Error(`Tool call not allowed while generating summary: ${toolName}`)
      }
    },

    emitAgentSwitched: ({ agent, timestamp }) =>
      sync.run(SessionEvent.AgentSwitched.Sync, {
        sessionID,
        agent,
        timestamp: timestamp ?? now(),
      }),

    emitModelSwitched: ({ model, timestamp }) =>
      sync.run(SessionEvent.ModelSwitched.Sync, {
        sessionID,
        model,
        timestamp: timestamp ?? now(),
      }),

    emitPrompted: ({ prompt, agent, model, legacyMessageID, timestamp }) =>
      sync.run(SessionEvent.Prompted.Sync, {
        sessionID,
        legacyMessageID: legacyMessageID ?? deps.message().id,
        agent,
        model,
        // Wire type is mutable; copy the readonly input arrays.
        prompt: {
          ...prompt,
          agents: prompt.agents ? [...prompt.agents] : undefined,
          files: prompt.files ? [...prompt.files] : undefined,
          ignored: prompt.ignored ? [...prompt.ignored] : undefined,
          synthetic: prompt.synthetic ? [...prompt.synthetic] : undefined,
        },
        timestamp: timestamp ?? now(),
      }),

    emitSynthetic: ({ text, timestamp }) =>
      sync.run(SessionEvent.Synthetic.Sync, {
        sessionID,
        text,
        timestamp: timestamp ?? now(),
      }),

    emitShellStarted: ({ callID, command, timestamp }) =>
      sync.run(SessionEvent.Shell.Started.Sync, {
        sessionID,
        callID,
        command,
        timestamp: timestamp ?? now(),
      }),

    emitShellEnded: ({ callID, output, timestamp }) =>
      sync.run(SessionEvent.Shell.Ended.Sync, {
        sessionID,
        callID,
        output,
        timestamp: timestamp ?? now(),
      }),

    emitReasoningStarted: (reasoningID) =>
      sync.run(SessionEvent.Reasoning.Started.Sync, {
        sessionID,
        reasoningID,
        timestamp: now(),
      }),

    emitReasoningDelta: ({ reasoningID, delta }) =>
      sync.run(SessionEvent.Reasoning.Delta.Sync, {
        sessionID,
        reasoningID,
        delta,
        timestamp: now(),
      }),

    emitReasoningEnded: ({ reasoningID, text }) =>
      sync.run(SessionEvent.Reasoning.Ended.Sync, {
        sessionID,
        reasoningID,
        text,
        timestamp: now(),
      }),

    emitToolInputStarted: ({ callID, name, timestamp }) =>
      sync.run(SessionEvent.Tool.Input.Started.Sync, {
        sessionID,
        callID,
        name,
        timestamp: timestamp ?? now(),
      }),

    emitToolInputEnded: ({ callID, timestamp }) =>
      sync.run(SessionEvent.Tool.Input.Ended.Sync, {
        sessionID,
        callID,
        text: "",
        timestamp: timestamp ?? now(),
      }),

    emitToolCalled: ({ callID, tool, input, providerExecuted, providerMetadata, timestamp }) =>
      sync.run(SessionEvent.Tool.Called.Sync, {
        sessionID,
        callID,
        tool,
        input,
        provider: {
          executed: providerExecuted,
          ...(providerMetadata ? { metadata: providerMetadata } : {}),
        },
        timestamp: timestamp ?? now(),
      }),

    emitToolProgress: ({ callID, structured, content, timestamp }) =>
      sync.run(SessionEvent.Tool.Progress.Sync, {
        sessionID,
        callID,
        structured,
        // Wire type is mutable; copy the readonly input array.
        content: [...content],
        timestamp: timestamp ?? now(),
      }),

    emitToolSuccess: ({ callID, structured, content, providerExecuted, timestamp }) =>
      sync.run(SessionEvent.Tool.Success.Sync, {
        sessionID,
        callID,
        structured,
        // Wire type is mutable; copy the readonly input array.
        content: [...content],
        provider: { executed: providerExecuted },
        timestamp: timestamp ?? now(),
      }),

    emitToolFailed: ({ callID, error, providerExecuted, timestamp }) =>
      sync.run(SessionEvent.Tool.Failed.Sync, {
        sessionID,
        callID,
        error: { type: "unknown", message: errorMessage(error) },
        provider: { executed: providerExecuted },
        timestamp: timestamp ?? now(),
      }),

    emitStepStarted: (input) => {
      if (summarizing()) return Effect.void
      const message = deps.message()
      return sync.run(SessionEvent.Step.Started.Sync, {
        sessionID,
        legacyMessageID: message.id,
        agent: message.agent,
        model: {
          id: Modelv2.ID.make(deps.model.id),
          providerID: Modelv2.ProviderID.make(deps.model.providerID),
          variant: Modelv2.VariantID.make(message.variant ?? "default"),
        },
        snapshot: input?.snapshot,
        timestamp: input?.timestamp ?? now(),
      })
    },

    emitStepEnded: ({ finish, cost, tokens, snapshot, timestamp }) => {
      if (summarizing()) return Effect.void
      return sync.run(SessionEvent.Step.Ended.Sync, {
        sessionID,
        finish,
        cost,
        tokens,
        snapshot,
        timestamp: timestamp ?? now(),
      })
    },

    emitStepFailed: ({ error, type }) => {
      if (summarizing()) return Effect.void
      return sync.run(SessionEvent.Step.Failed.Sync, {
        sessionID,
        error: { type, message: errorMessage(error) },
        timestamp: now(),
      })
    },

    emitTextStarted: () => {
      if (summarizing()) return Effect.void
      return sync.run(SessionEvent.Text.Started.Sync, {
        sessionID,
        timestamp: now(),
      })
    },

    emitTextDelta: (delta) =>
      summarizing()
        ? sync.run(SessionEvent.Compaction.Delta.Sync, {
            sessionID,
            timestamp: now(),
            text: delta,
          })
        : sync.run(SessionEvent.Text.Delta.Sync, {
            sessionID,
            delta,
            timestamp: now(),
          }),

    emitTextEnded: (text) => {
      if (summarizing()) return Effect.void
      return sync.run(SessionEvent.Text.Ended.Sync, {
        sessionID,
        text,
        timestamp: now(),
      })
    },

    emitRetried: ({ attempt, message }) =>
      sync.run(SessionEvent.Retried.Sync, {
        sessionID,
        attempt,
        error: { message, isRetryable: true },
        timestamp: now(),
      }),
  }
}
