// Extracted from session/prompt.ts Phase 5a: ghost-text next-prompt prediction.
// Called from the TUI after each turn so the empty input can show a gray
// suggested follow-up the user accepts with Tab. The implementation deliberately
// bypasses `llm.stream` and the session-coupled plugin hooks — this is a
// side-channel call that must not appear in the session trajectory, must not
// publish memory instructions, and must not trigger chat.params/headers/transform.
// The small ("title") model is preferred, then getSmallModel for the last
// assistant's provider, and finally the last assistant's own model.
// Deps are passed explicitly (deps-object pattern); InstanceState.context
// resolves from the layer context.
import { Cause, Effect } from "effect"
import { streamText, wrapLanguageModel } from "ai"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { ProviderTransform, isQwen3Model } from "@/provider/transform"
import { Config } from "@/config/config"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { cleanPrediction, PREDICT_NUDGE, PREDICT_SYSTEM } from "../prompt/predict"
import { MessageV2 } from "../message-v2"
import { SessionID } from "../schema"
import { Session } from "../session"
import { SessionStatus } from "../status"

const elog = EffectLogger.create({ service: "session.prompt" })

// Ghost prediction is best-effort: bound how much history we decode and how
// many output tokens a single request can burn, even on long sessions. Most
// turns fit in one 50-message page; if a turn has more assistant steps than
// that, page backwards (capped by PREDICT_MAX_PAGES) until the real user
// message is found. A hard cap keeps worst-case reads bounded.
const PREDICT_HISTORY_LIMIT = 50
const PREDICT_MAX_PAGES = 4
const PREDICT_MAX_OUTPUT_TOKENS = 256
const PREDICT_TOOL_OUTPUT_MAX_CHARS = 2_000

export interface PredictDeps {
  config: Config.Interface
  sessions: Session.Interface
  agents: Agent.Interface
  provider: Provider.Interface
  signal?: AbortSignal
  status?: SessionStatus.Interface
}

export const predict = Effect.fn("SessionPrompt.predict")(function* (
  deps: PredictDeps,
  input: { sessionID: SessionID },
) {
  const cfg = yield* deps.config.get()
  if (cfg.experimental?.predict_next_prompt === false) return ""
  if (deps.signal?.aborted) return ""
  if (deps.status) {
    const status = yield* deps.status.get(input.sessionID)
    if (status.type !== "idle") return ""
  }

  const real = (m: MessageV2.WithParts) =>
    m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
  let before: string | undefined
  const pages: MessageV2.WithParts[][] = []
  let history: MessageV2.WithParts[] = []
  let userIdx = -1
  for (let page = 0; page < PREDICT_MAX_PAGES; page++) {
    if (deps.signal?.aborted) return ""
    const items = yield* deps.sessions.messages({
      sessionID: input.sessionID,
      limit: PREDICT_HISTORY_LIMIT,
      ...(before ? { before } : {}),
    })
    if (items.length === 0) break
    pages.push(items)
    // Keep all paged windows in chronological order so the latest assistant
    // step and any in-flight assistant after the user are still visible.
    history = pages.length === 1 ? items : pages.slice().reverse().flat()
    // ⚡ Bolt Optimization: Using backward loop instead of .findLastIndex() to avoid GC pressure and O(N) traversal overhead
    for (let i = history.length - 1; i >= 0; i--) {
      if (real(history[i])) {
        userIdx = i
        break
      }
    }
    if (userIdx !== -1) break
    // No real user in this window: page backwards past the assistant steps of
    // a long turn. A short page means no older messages remain.
    if (items.length < PREDICT_HISTORY_LIMIT) break
    before = MessageV2.cursor.encode({ id: items[0].info.id })
  }
  if (userIdx === -1) return ""
  const lastUser = history[userIdx]
  if (lastUser.info.role !== "user") return ""

  // Only the assistant turn that actually answered this user message
  // counts. Bail if any assistant after it is still running, so we never
  // pair the newest prompt with a stale/older result.
  const assistants = history
    .slice(userIdx + 1)
    .filter((m): m is MessageV2.WithParts & { info: MessageV2.Assistant } => m.info.role === "assistant")
  if (assistants.length === 0) return ""
  if (assistants.some((m) => m.info.time.completed === undefined)) return ""
  const lastAssistant = assistants[assistants.length - 1]

  // Context fed to the prediction: up to 3 most recent real user queries
  // (chronological) plus the latest assistant turn (which carries tool
  // outputs + final assistant text). Earlier assistant turns are dropped
  // to keep the prompt small.
  const recentUsers = history.filter(real).slice(-3)
  const contextMsgs = [...recentUsers, lastAssistant]

  // Prefer the small ("title") model for cost, then getSmallModel for the
  // assistant's provider, and finally the assistant's own model as a last
  // resort (getSmallModel returns undefined for providers where no fast model
  // can be resolved, e.g. OpenAI OAuth). Each step is wrapped in catchDefect
  // so a missing provider/model just leaves us with the next fallback rather
  // than dying the whole prediction — getModel surfaces the missing-model
  // error as a defect (no E channel), so Effect.catch would never fire here.
  // A small model that fails at call time is not retried with the assistant
  // model: #970 intentionally prefers cheap models for ghost predictions, so
  // provider errors degrade to "no suggestion" instead of escalating to an
  // expensive fallback call.
  const titleAg = yield* deps.agents.get("title")
  const mdl = yield* Effect.gen(function* () {
    if (titleAg?.model) {
      return yield* deps.provider
        .getModel(titleAg.model.providerID, titleAg.model.modelID)
        .pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    }
    return undefined
  })
  const model = yield* Effect.gen(function* () {
    if (mdl) return mdl
    const small = yield* deps.provider
      .getSmallModel(lastAssistant.info.providerID)
      .pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    if (small) return small
    return yield* deps.provider
      .getModel(lastAssistant.info.providerID, lastAssistant.info.modelID)
      .pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
  })
  if (!model) return ""

  const msgs = yield* MessageV2.toModelMessagesEffect(contextMsgs, model, {
    stripMedia: true,
    toolOutputMaxChars: PREDICT_TOOL_OUTPUT_MAX_CHARS,
  })
  const language = yield* deps.provider.getLanguage(model)

  // Wrap the language model so we share the prompt-format transform used by
  // the main run loop. The middleware touches only `args.params.prompt`,
  // which is provider-agnostic shape, so wrapping here is safe.
  const wrapped = wrapLanguageModel({
    model: language,
    middleware: [
      {
        specificationVersion: "v3" as const,
        async transformParams(args) {
          if (args.type === "generate" || args.type === "stream") {
            // @ts-expect-error — ai's prompt type is not exported under a stable name
            args.params.prompt = ProviderTransform.message(args.params.prompt, model, {})
          }
          return args.params
        },
      },
    ],
  })

  // Qwen3 chat templates require the system message at index 0.
  const qwen3 = isQwen3Model(model)
  const predictMessages = qwen3
    ? [{ role: "system" as const, content: PREDICT_SYSTEM }, ...msgs, { role: "user" as const, content: PREDICT_NUDGE }]
    : [...msgs, { role: "user" as const, content: PREDICT_NUDGE }]

  const text = yield* Effect.tryPromise(
    () =>
      streamText({
        model: wrapped,
        allowSystemInMessages: true,
        system: qwen3 ? undefined : PREDICT_SYSTEM,
        messages: predictMessages,
        maxOutputTokens:
          // Mirrors the codex plugin's chat.params rule, which strips
          // maxOutputTokens for openai models ("Match codex cli") because the
          // ChatGPT backend rejects the parameter. predict bypasses plugin
          // hooks by design, so the rule has to be duplicated here — sending
          // max_output_tokens to an openai OAuth session fails the request and
          // silently kills the ghost-text suggestion.
          model.providerID !== "openai" && ProviderTransform.supportsMaxOutputTokens(model)
            ? Math.min(ProviderTransform.maxOutputTokens(model), PREDICT_MAX_OUTPUT_TOKENS)
            : undefined,
        abortSignal: deps.signal,
        temperature: model.capabilities.temperature ? 0.7 : undefined,
        providerOptions: ProviderTransform.providerOptions(model, ProviderTransform.smallOptions(model)),
        headers: {
          ...model.headers,
          "User-Agent": `opencode/${InstallationVersion}`,
        },
        maxRetries: 1,
      }).text,
  ).pipe(
    Effect.catchCause((cause) =>
      (deps.signal?.aborted ? elog.debug : elog.warn)("predict failed", {
        error: Cause.pretty(cause),
      }).pipe(Effect.as(undefined)),
    ),
  )
  if (!text) return ""
  return cleanPrediction(text)
})
