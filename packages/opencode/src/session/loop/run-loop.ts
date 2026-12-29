// The agent loop: streams the LLM, executes tools, persists parts, and exits
// when the assistant finishes without pending tool calls. Extracted from
// session/prompt.ts (was runLoop, prompt.ts:821-1065) in Phase 4 of the
// prompt.ts decomposition. All sibling functions (title, getModel,
// handleSubtask, resolveTools, insertReminders, lastAssistant) are imported
// from this directory and called with their own deps forwarded from `deps`.
// InstanceState.context resolves from the layer context.
import { Effect, Exit, Scope } from "effect"
import * as EffectLogger from "@opencode-ai/core/effect/logger"
import { MessageV2 } from "../message-v2"
import { SessionHistory } from "../history"
import { MessageID, SessionID } from "../schema"
import * as Session from "../session"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { SKILLS_DEFAULTS } from "@/config/skills"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { SessionStatus } from "../status"
import { SessionProcessor } from "../processor"
import { SessionCompaction } from "../compaction"
import * as CompactionTrigger from "../compaction-trigger"
import { SessionSummary } from "../summary"
import { Instruction } from "../instruction"
import { SystemPrompt } from "../system"
import { ToolRegistry } from "@/tool/registry"
import { MCP } from "@/mcp"
import { Truncate } from "@/tool/truncate"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { EffectBridge } from "@/effect/bridge"
import { type TaskPromptOps } from "@/tool/task"
import { SyncEvent } from "@/sync"
import { wrapMessageContinuation } from "../message-continuation"
import { createStructuredOutputTool } from "../prompt/structured-output"
import MAX_STEPS from "../prompt/max-steps.txt"
import type { SystemPrompt as LLMSystemPrompt } from "../llm"
import { LLM } from "../llm"
import { InstanceState } from "@/effect/instance-state"
import { title } from "./title"
import { getModel, lastAssistant } from "./model"
import { requireAgent } from "./require-agent"
import { handleSubtask } from "./subtask"
import { resolveTools, type CachedToolSchema } from "./tools"
import { insertReminders } from "./reminders"
import { assemblePromptSuffix, extractUserText } from "./prompt-assembler"
import { handleCompactionTask, createAutoCompaction, pruneAndCheckTurnCompaction } from "./compaction-policy"

const elog = EffectLogger.create({ service: "session.prompt" })

export interface RunLoopDeps {
  // runLoop's own services
  sessions: Session.Interface
  status: SessionStatus.Interface
  compaction: SessionCompaction.Interface
  agents: Agent.Interface
  processor: SessionProcessor.Interface
  plugin: Plugin.Interface
  bus: Bus.Interface
  config: Config.Interface
  scope: Scope.Scope
  summary: SessionSummary.Interface
  sys: SystemPrompt.Interface
  instruction: Instruction.Interface
  // forwarded to sibling calls
  provider: Provider.Interface
  llm: LLM.Interface
  registry: ToolRegistry.Interface
  mcp: MCP.Interface
  permission: Permission.Interface
  truncate: Truncate.Interface
  fsys: AppFileSystem.Interface
  runner: () => Effect.Effect<EffectBridge.Shape>
  ops: () => Effect.Effect<TaskPromptOps>
  cachedToolSchema: CachedToolSchema
  sync: SyncEvent.Interface
  history: SessionHistory.Interface
}

export const runLoop: (deps: RunLoopDeps, sessionID: SessionID) => Effect.Effect<MessageV2.WithParts> = Effect.fn(
  "SessionPrompt.run",
)(function* (deps: RunLoopDeps, sessionID: SessionID) {
  const ctx = yield* InstanceState.context
  const slog = elog.with({ sessionID })
  let structured: unknown
  let step = 0
  let titleForked = false
  let consecutiveAutoCompactions = 0
  let lastPrunedId: MessageID | undefined
  let lastUserID: MessageID | undefined
  const session = yield* deps.sessions.get(sessionID).pipe(Effect.orDie)
  const runScope = yield* Scope.make()

  yield* Effect.gen(function* () {
    while (true) {
      yield* deps.status.set(sessionID, { type: "busy" })
      yield* slog.info("loop", { step })

      let msgs: MessageV2.WithParts[] = Array.from(yield* deps.history.compacted(sessionID))

      const {
        user: lastUser,
        assistant: lastAssistant,
        finished: lastFinished,
        tasks,
      } = MessageV2.latest(msgs) as {
        user: MessageV2.User | undefined
        assistant: MessageV2.Assistant | undefined
        finished: MessageV2.Assistant | undefined
        tasks: (MessageV2.CompactionPart | MessageV2.SubtaskPart)[]
      }

      if (!lastUser) throw new Error("No user message found in stream. This should never happen.")
      lastUserID = lastUser.id

      const lastAssistantMsg = msgs.findLast(
        (msg) => msg.info.role === "assistant" && msg.info.id === lastAssistant?.id,
      )
      // Some providers return "stop" even when the assistant message contains tool calls.
      // Keep the loop running so tool results can be sent back to the model.
      // Skip provider-executed tool parts — those were fully handled within the
      // provider's stream (e.g. DWS Agent Platform) and don't need a re-loop.
      const hasToolCalls =
        lastAssistantMsg?.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted) ?? false

      if (
        lastAssistant?.finish &&
        !["tool-calls"].includes(lastAssistant.finish) &&
        !hasToolCalls &&
        lastUser.id < lastAssistant.id
      ) {
        yield* slog.info("exiting loop")
        break
      }

      // Fork title generation before the task branches below: a compaction
      // task that stops the loop must not be able to lose the session title.
      // The title guards (default title, exactly one real user message) keep
      // this safe to attempt on any iteration; `titleForked` makes it once.
      if (!titleForked) {
        titleForked = true
        yield* title(
          { agents: deps.agents, provider: deps.provider, llm: deps.llm, sessions: deps.sessions },
          {
            session,
            modelID: lastUser.model.modelID,
            providerID: lastUser.model.providerID,
            history: msgs,
          },
        ).pipe(Effect.ignore, Effect.forkIn(runScope))
      }

      const model = yield* getModel(
        { provider: deps.provider, bus: deps.bus },
        lastUser.model.providerID,
        lastUser.model.modelID,
        sessionID,
      )
      const task = tasks.shift()

      if (task?.type === "subtask") {
        yield* handleSubtask(
          {
            ops: deps.ops,
            registry: deps.registry,
            sessions: deps.sessions,
            plugin: deps.plugin,
            agents: deps.agents,
            bus: deps.bus,
            permission: deps.permission,
            provider: deps.provider,
            sync: deps.sync,
          },
          { task, model, lastUser, sessionID, session, msgs },
        )
        continue
      }

      if (task?.type === "compaction") {
        if (task.auto) {
          consecutiveAutoCompactions++
        }
        const result = yield* handleCompactionTask({ compaction: deps.compaction }, { task, lastUser, sessionID, msgs })
        if (result === "stop") break
        continue
      }

      const isCurrentTurnContinue = CompactionTrigger.isCurrentTurnContinue(msgs, lastUser.id)
      // An overflow-replay turn is not a continue turn (it may still trigger
      // another auto-compaction and feed the breaker), but it must not reset
      // the counter either — see CompactionTrigger.isCurrentTurnReplay.
      const isCurrentTurnReplay = CompactionTrigger.isCurrentTurnReplay(msgs, lastUser.id)

      if (!isCurrentTurnContinue && !isCurrentTurnReplay && tasks.length === 0) {
        consecutiveAutoCompactions = 0
      }

      if (lastFinished && lastFinished.id !== lastPrunedId && !isCurrentTurnContinue) {
        lastPrunedId = lastFinished.id
        const compacted = yield* pruneAndCheckTurnCompaction(
          { compaction: deps.compaction, config: deps.config, bus: deps.bus },
          {
            sessionID,
            lastFinished,
            isCurrentTurnContinue,
            consecutiveAutoCompactions,
            lastUser,
            model,
          },
        ).pipe(
          // The breaker publishes the error event before failing (its only
          // failure source), so end the prompt cleanly instead of dying with a
          // defect.
          Effect.catch(() => Effect.succeed("breaker" as const)),
        )
        if (compacted === "breaker") break
        if (compacted) continue
      }

      // Count only iterations that reach the model call: subtask, compaction
      // and prune iterations above `continue` without one and must not
      // consume the agent's step budget. The title fork runs before the
      // task branches above so a compaction stop cannot lose it.
      step++

      const agent = yield* requireAgent(deps, lastUser.agent, sessionID)
      const maxSteps = agent.steps ?? Infinity
      const isLastStep = step >= maxSteps
      msgs = yield* insertReminders({ sessions: deps.sessions, fsys: deps.fsys }, { messages: msgs, agent, session })

      const msg: MessageV2.Assistant = {
        id: MessageID.ascending(),
        parentID: lastUser.id,
        role: "assistant",
        mode: agent.name,
        agent: agent.name,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: model.id,
        providerID: model.providerID,
        time: { created: Date.now() },
        sessionID,
      }
      yield* deps.sessions.updateMessage(msg)
      const handle = yield* deps.processor.create({
        assistantMessage: msg,
        sessionID,
        model,
      })

      const outcome: "break" | "continue" = yield* Effect.gen(function* () {
        const lastUserMsg = msgs.findLast((m) => m.info.role === "user")
        const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false

        const tools = model.capabilities.toolcall
          ? yield* resolveTools(
              {
                registry: deps.registry,
                mcp: deps.mcp,
                permission: deps.permission,
                plugin: deps.plugin,
                truncate: deps.truncate,
                runner: deps.runner,
                ops: deps.ops,
                cachedToolSchema: deps.cachedToolSchema,
                sync: deps.sync,
              },
              {
                agent,
                session,
                model,
                processor: handle,
                bypassAgentCheck,
                messages: msgs,
              },
            )
          : {}

        if (model.capabilities.toolcall && lastUser.format?.type === "json_schema") {
          tools["StructuredOutput"] = createStructuredOutputTool({
            schema: lastUser.format.schema,
            onSuccess(output) {
              structured = output
            },
          })
        }

        if (step > 1 && lastFinished) {
          msgs = wrapMessageContinuation(msgs, lastFinished.id)
        }

        // Plugin transforms may mutate message/part objects in place; clone the
        // loop's working copy so cached history stays immutable while plugin
        // edits still apply to the model conversion below.
        msgs = structuredClone(msgs)
        yield* deps.plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })

        const cfg = yield* deps.config.get()
        const userText = extractUserText(lastUserMsg?.parts)
        const autoMatchOpts = cfg.skills?.autoMatch
          ? {
              autoMatch: true,
              count: cfg.skills.autoMatchCount ?? SKILLS_DEFAULTS.autoMatchCount,
              threshold: cfg.skills.autoMatchThreshold ?? SKILLS_DEFAULTS.autoMatchThreshold,
            }
          : undefined

        const [skills, env, instructions, modelMsgs] = yield* Effect.all([
          deps.sys.skills(agent, userText, autoMatchOpts),
          deps.sys.environment(model),
          deps.instruction.system().pipe(Effect.orDie),
          MessageV2.toModelMessagesEffect(msgs, model),
        ])
        const format = lastUser.format ?? { type: "text" as const }
        // Hard-enforce the agent step budget: on the last step the tool map is
        // emptied so the model cannot keep emitting tool calls past the limit.
        // The MAX_STEPS reminder text claims tools are disabled — make that true.
        // StructuredOutput survives when json_schema formatting needs it.
        const effectiveTools = !isLastStep
          ? tools
          : format.type === "json_schema"
            ? { StructuredOutput: tools["StructuredOutput"] }
            : {}
        const suffix = assemblePromptSuffix({
          env,
          skills: skills || undefined,
          modelHasToolcall: Boolean(model.capabilities.toolcall),
          formatType: format.type,
          lastUserSystem: lastUser.system,
        })
        const system: LLMSystemPrompt = {
          // Intentionally empty — LLM.stream resolves the prefix from
          // `agent.prompt ?? SystemPrompt.provider(model).prefix`. See the
          // SystemPrompt type JSDoc in llm.ts for the two-phase assembly rationale.
          prefix: "",
          suffix,
        }
        const result = yield* handle.process({
          user: lastUser,
          agent,
          permission: session.permission,
          sessionID,
          parentSessionID: session.parentID,
          system,
          messages: [
            ...(instructions.length > 0 ? [{ role: "user" as const, content: instructions.join("\n\n") }] : []),
            ...modelMsgs,
            ...(isLastStep ? [{ role: "assistant" as const, content: MAX_STEPS }] : []),
          ],
          tools: effectiveTools,
          model,
          toolChoice: format.type === "json_schema" && model.capabilities.toolcall ? "required" : undefined,
        })

        if (structured !== undefined) {
          const message: MessageV2.Assistant = {
            ...handle.message,
            structured,
            finish: handle.message.finish ?? "stop",
          }
          yield* deps.sessions.updateMessage(message)
          return "break" as const
        }

        const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
        if (finished && !handle.message.error) {
          if (format.type === "json_schema") {
            const message: MessageV2.Assistant = {
              ...handle.message,
              error: new MessageV2.StructuredOutputError({
                message: model.capabilities.toolcall
                  ? "Model did not produce structured output"
                  : "The selected model does not support the tool call required for structured output",
                retries: 0,
              }).toObject(),
            }
            yield* deps.sessions.updateMessage(message)
            return "break" as const
          }
        }

        if (result === "stop") return "break" as const
        if (result === "compact") {
          // create() is Effect<void>; the next iteration re-reads compacted messages.
          // A failure here is the compaction breaker (create() has an empty error
          // channel and the breaker publishes the error event before failing) —
          // end the prompt cleanly instead of dying with a defect.
          const compacted = yield* createAutoCompaction(
            { compaction: deps.compaction, bus: deps.bus },
            {
              sessionID,
              consecutiveAutoCompactions,
              lastUser,
              overflow: handle.compactionReason === "provider-rejected",
            },
          ).pipe(Effect.catch(() => Effect.succeed("breaker" as const)))
          return compacted === "breaker" ? ("break" as const) : ("continue" as const)
        }
        return "continue" as const
      }).pipe(Effect.ensuring(deps.instruction.clear(handle.message.id)))
      if (outcome === "break") break
      continue
    }
  }).pipe(Effect.ensuring(Scope.close(runScope, Exit.void)))

  // One coalesced summary/diff commit per turn after the final step. The
  // pre-call prune on the next prompt covers any remaining compacted state,
  // so no exit prune is needed here.
  if (lastUserID) yield* deps.summary.summarize({ sessionID, messageID: lastUserID })
  return yield* lastAssistant({ sessions: deps.sessions }, sessionID)
})
