// Extracted from session/prompt.ts Phase 3: handles a subtask (task tool) step
// in the run loop — materializes the assistant message + running tool part,
// invokes the TaskTool, finalizes success/error/cancel states, and appends a
// synthetic summary user message for command subtasks. Deps are passed
// explicitly (deps-object pattern); the `ops` function (closing over the
// sibling prompt/shell/cancel impls) is defined in prompt.ts and threaded in.
// InstanceState.context resolves from the layer context.
import { Cause, DateTime, Effect } from "effect"
import { ulid } from "ulid"
import * as Log from "@opencode-ai/core/util/log"
import { Provider } from "@/provider/provider"
import { Bus } from "@/bus"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { ToolRegistry } from "@/tool/registry"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "../session"
import { MessageV2 } from "../message-v2"
import { SessionID, MessageID, PartID } from "../schema"
import { createSessionEventEmitter } from "./session-event-emitter"
import { makeToolContext, toolProgressEmitter } from "./tool-invocation"
import { getModel } from "./model"
import { requireAgent } from "./require-agent"
import { SyncEvent } from "@/sync"
import { SessionMessage } from "@/v2/session-message"

const log = Log.create({ service: "session.prompt" })

export interface HandleSubtaskDeps {
  ops: () => Effect.Effect<TaskPromptOps>
  registry: ToolRegistry.Interface
  sessions: Session.Interface
  plugin: Plugin.Interface
  agents: Agent.Interface
  bus: Bus.Interface
  permission: Permission.Interface
  provider: Provider.Interface
  sync: SyncEvent.Interface
}

export const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (
  deps: HandleSubtaskDeps,
  input: {
    task: MessageV2.SubtaskPart
    model: Provider.Model
    lastUser: MessageV2.User
    sessionID: SessionID
    session: Session.Info
    msgs: MessageV2.WithParts[]
  },
) {
  const { task, model, lastUser, sessionID, session, msgs } = input
  const ctx = yield* InstanceState.context
  const promptOps = yield* deps.ops()
  const { task: taskTool } = yield* deps.registry.named()
  const taskModel = task.model
    ? yield* getModel({ provider: deps.provider, bus: deps.bus }, task.model.providerID, task.model.modelID, sessionID)
    : model
  const assistantMessage: MessageV2.Assistant = yield* deps.sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID: lastUser.id,
    sessionID,
    mode: task.agent,
    agent: task.agent,
    variant: lastUser.model.variant,
    path: { cwd: ctx.directory, root: ctx.worktree },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: taskModel.id,
    providerID: taskModel.providerID,
    time: { created: Date.now() },
  })
  const taskArgs = {
    prompt: task.prompt,
    description: task.description,
    subagent_type: task.agent,
    command: task.command,
  }
  const normalizedInput = SessionMessage.normalizeToolInput(taskArgs)
  let part: MessageV2.ToolPart = yield* deps.sessions.updatePart({
    id: PartID.ascending(),
    messageID: assistantMessage.id,
    sessionID: assistantMessage.sessionID,
    type: "tool",
    callID: ulid(),
    tool: TaskTool.id,
    state: {
      status: "running",
      input: taskArgs,
      time: { start: Date.now() },
    },
  })
  // #738: V2 emission goes through the shared emitter. The start burst
  // shares one timestamp (`startTs`) exactly as before; `message()` reads
  // the assistant message by reference so summary/lifecycle flips are seen.
  const events = createSessionEventEmitter({
    sync: deps.sync,
    sessionID,
    model: { id: taskModel.id, providerID: taskModel.providerID },
    message: () => assistantMessage,
  })
  const startTs = DateTime.makeUnsafe(Date.now())
  yield* events.emitStepStarted({ timestamp: startTs })
  yield* events.emitToolInputStarted({ callID: part.callID, name: TaskTool.id, timestamp: startTs })
  yield* events.emitToolInputEnded({ callID: part.callID, timestamp: startTs })
  yield* events.emitToolCalled({
    callID: part.callID,
    tool: TaskTool.id,
    input: normalizedInput,
    providerExecuted: false,
    timestamp: startTs,
  })
  yield* deps.plugin.trigger(
    "tool.execute.before",
    { tool: TaskTool.id, sessionID, callID: part.callID },
    { args: taskArgs },
  )

  // Note: `parentRuleset` feeds the spawn deny gate (`taskDenyGateFromRuleset`)
  // inside TaskTool, so it uses the raw agent permission (`parentAgent?.permission ?? []`).
  // Child session permissions are derived separately inside TaskTool via `resolveParentAgent`
  // (which applies FALLBACK_DENY including `task: * -> deny` if the parent agent is missing).
  const parentAgent = yield* deps.agents.get(lastUser.agent)
  yield* requireAgent(deps, task.agent, sessionID)

  const parentRuleset = Permission.merge(parentAgent?.permission ?? [], session.permission ?? [])

  let error: Error | undefined
  const taskAbort = new AbortController()
  // #811: context construction (metadata/progress/ask) is the shared
  // makeToolContext policy (#737) supplied as configuration — the
  // session-backed updatePart sink, the progress emitter bound to this
  // assistant message, and the parent ruleset. Everything below (plugin
  // hooks, catchCause/onInterrupt finalization, taskAbort) stays local:
  // subtask bookkeeping is not the registry/MCP invocation skeleton.
  const taskCtx = makeToolContext(
    deps,
    {
      sessionID,
      messageID: assistantMessage.id,
      callID: part.callID,
      agent: task.agent,
      abort: taskAbort.signal,
      messages: msgs,
      ruleset: parentRuleset,
      extra: { bypassAgentCheck: true, promptOps },
      updatePart: (update) =>
        Effect.gen(function* () {
          part = yield* deps.sessions.updatePart(update(part))
          return part
        }),
      emitProgress: toolProgressEmitter({
        sync: deps.sync,
        sessionID,
        model: { id: taskModel.id, providerID: taskModel.providerID },
        message: () => assistantMessage,
      }),
    },
    taskArgs,
  )
  const result = yield* taskTool.execute(taskArgs, taskCtx)
    .pipe(
      Effect.catchCause((cause) => {
        const defect = Cause.squash(cause)
        error = defect instanceof Error ? defect : new Error(String(defect))
        log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
        return Effect.void
      }),
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          taskAbort.abort()
          const endNow = Date.now()
          const endTs = DateTime.makeUnsafe(endNow)
          assistantMessage.finish = "tool-calls"
          assistantMessage.time.completed = endNow
          yield* deps.sessions.updateMessage(assistantMessage)
          if (part.state.status === "running") {
            yield* deps.sessions.updatePart({
              ...part,
              state: {
                status: "error",
                error: "Cancelled",
                time: { start: part.state.time.start, end: endNow },
                metadata: part.state.metadata,
                input: part.state.input,
              },
            } satisfies MessageV2.ToolPart)
            yield* events.emitToolFailed({
              callID: part.callID,
              // Literal "Cancelled" (not an Error): errorMessage() passes it
              // through unchanged, preserving the previous payload exactly.
              error: "Cancelled",
              providerExecuted: false,
              timestamp: endTs,
            })
          }
          yield* events.emitStepEnded({
            finish: "tool-calls",
            cost: assistantMessage.cost,
            tokens: assistantMessage.tokens,
            timestamp: endTs,
          })
        }),
      ),
    )

  const attachments = result?.attachments?.map((attachment) => ({
    ...attachment,
    id: PartID.ascending(),
    sessionID,
    messageID: assistantMessage.id,
  }))

  yield* deps.plugin.trigger(
    "tool.execute.after",
    { tool: TaskTool.id, sessionID, callID: part.callID, args: taskArgs },
    result,
  )

  const completedNow = Date.now()
  const completedTs = DateTime.makeUnsafe(completedNow)
  assistantMessage.finish = "tool-calls"
  assistantMessage.time.completed = completedNow
  yield* deps.sessions.updateMessage(assistantMessage)

  if (result && part.state.status === "running") {
    yield* deps.sessions.updatePart({
      ...part,
      state: {
        status: "completed",
        input: part.state.input,
        title: result.title,
        metadata: result.metadata,
        output: result.output,
        attachments,
        time: { ...part.state.time, end: completedNow },
      },
    } satisfies MessageV2.ToolPart)
    yield* events.emitToolSuccess({
      callID: part.callID,
      structured: result.metadata,
      content: [
        {
          type: "text",
          text: result.output,
        },
        ...(attachments?.map((item) => ({
          type: "file" as const,
          uri: item.url,
          mime: item.mime,
          name: item.filename,
        })) ?? []),
      ],
      providerExecuted: false,
      timestamp: completedTs,
    })
  }

  if (!result) {
    const errorMessage = error ? `Tool execution failed: ${error.message}` : "Tool execution failed"
    yield* deps.sessions.updatePart({
      ...part,
      state: {
        status: "error",
        error: errorMessage,
        time: {
          start: part.state.status === "running" ? part.state.time.start : completedNow,
          end: completedNow,
        },
        metadata: part.state.status === "pending" ? undefined : part.state.metadata,
        input: part.state.input,
      },
    } satisfies MessageV2.ToolPart)
    // `errorMessage` here is the already-formatted message string (it shadows
    // the util namewise); the emitter's errorMessage() passes strings through
    // unchanged, so the payload is identical to the previous inline emission.
    yield* events.emitToolFailed({
      callID: part.callID,
      error: errorMessage,
      providerExecuted: false,
      timestamp: completedTs,
    })
  }

  yield* events.emitStepEnded({
    finish: "tool-calls",
    cost: assistantMessage.cost,
    tokens: assistantMessage.tokens,
    timestamp: completedTs,
  })

  if (!task.command) return

  const summaryText = "Summarize the task tool output above and continue with your task."
  const summaryNow = Date.now()
  const summaryUserMsg: MessageV2.User = {
    id: MessageID.ascending(),
    sessionID,
    role: "user",
    time: { created: summaryNow },
    agent: lastUser.agent,
    model: lastUser.model,
  }
  yield* deps.sessions.updateMessage(summaryUserMsg)
  yield* deps.sessions.updatePart({
    id: PartID.ascending(),
    messageID: summaryUserMsg.id,
    sessionID,
    type: "text",
    text: summaryText,
    synthetic: true,
  } satisfies MessageV2.TextPart)
  yield* events.emitSynthetic({ text: summaryText, timestamp: DateTime.makeUnsafe(summaryNow) })
})
