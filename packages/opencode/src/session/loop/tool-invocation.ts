// Shared tool-invocation policy for the loop's registry and MCP tool paths
// (#737). Before this module, `tools.ts` hand-rolled the same skeleton twice:
// build a `Tool.Context` (metadata() -> updateToolCall + Tool.Progress.Sync
// emission; ask() -> permission with a merged ruleset), fire the plugin
// `tool.execute.before`/`after` hooks around execution, then complete the
// tool call when the abort signal fired. `makeToolContext` owns context
// construction; `invokeTool` owns the hook/abort skeleton. Format-specific
// work stays in the caller and is supplied as configuration:
//
//   - what runs between the hooks (`execute`; registry calls the tool def,
//     MCP asks permission and then calls the SDK execute under a span);
//   - what the after-hook observes (`afterOutput`; registry passes its
//     attachment-mapped output, MCP passes the raw SDK result — hook payloads
//     are part of the plugin contract and must not drift, see the
//     characterization tests in test/session/loop-tools.test.ts);
//   - what runs after the after-hook (`finish`; registry finishes already
//     done, MCP converts content, truncates and assigns attachment ids);
//   - how the abort completion output is derived (`complete`, defaults to
//     the value returned by `finish`).
//
// Deps-object pattern, matching the sibling loop helpers: services are
// threaded in explicitly. #811 note: the subtask path is intentionally NOT
// migrated yet, but `makeToolContext` is shaped for it — `updatePart`,
// `emitProgress` (bound once via `toolProgressEmitter`'s `message()`) and
// `ruleset` are configuration, so subtask's session-backed part updates,
// its assistant-message reference and its `parentRuleset`
// can be supplied without changing this module (its own cancellation
// handling stays subtask's responsibility).
import { Effect } from "effect"
import type { Permission } from "@/permission"
import type { Plugin } from "@/plugin"
import type { SyncEvent } from "@/sync"
import type { Tool } from "@/tool/tool"
import type { Provider } from "@/provider/provider"
import type { SessionID } from "../schema"
import type { MessageV2 } from "../message-v2"
import { createSessionEventEmitter } from "./session-event-emitter"

export interface ToolInvocationDeps {
  permission: Permission.Interface
  plugin: Plugin.Interface
  sync: SyncEvent.Interface
}

/**
 * Everything context construction needs that differs between call sites.
 * `updatePart` is the only store-specific piece: registry/MCP go through
 * the processor's `updateToolCall`; subtask (#811) will point it at
 * `sessions.updatePart`.
 */
export interface ToolContextConfig {
  sessionID: SessionID
  messageID: MessageV2.Assistant["id"]
  callID: string
  agent: string
  abort: AbortSignal
  messages: MessageV2.WithParts[]
  /** Merged permission ruleset threaded into `ask` and `extra.permissionRuleset`. */
  ruleset: Permission.Ruleset
  /** Tool-specific extras merged into `ctx.extra` (model, promptOps, ...). */
  extra?: Tool.ToolContextExtra
  /**
   * Applies a metadata update to the tool part and returns the updated
   * part (or undefined when the part no longer exists). The update
   * function only ever sees pending/running parts: other states are
   * returned unchanged so metadata can never resurrect a settled part,
   * and `title`/`input` come from the invocation, not the part.
   */
  updatePart: (
    update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
  ) => Effect.Effect<MessageV2.ToolPart | undefined>
  /** Progress emitter sink: ({callID, structured}) => void emission. */
  emitProgress: (input: { callID: string; structured: Record<string, any> }) => Effect.Effect<void>
}

/**
 * Builds the `Tool.Context` for one invocation. `metadata()` applies the
 * running-state transition (preserving the original start time) and emits
 * `Tool.Progress.Sync` only when the updated part is actually running —
 * a settled, errored or vanished part stays silent. `ask()` threads the
 * configured ruleset and the {messageID, callID} tool ref into the
 * permission service.
 */
export const makeToolContext = (
  deps: Pick<ToolInvocationDeps, "permission">,
  config: ToolContextConfig,
  args: unknown,
): Tool.Context => ({
  sessionID: config.sessionID,
  abort: config.abort,
  messageID: config.messageID,
  callID: config.callID,
  extra: {
    permissionRuleset: config.ruleset,
    ...config.extra,
  },
  agent: config.agent,
  messages: config.messages,
  metadata: (val) =>
    Effect.gen(function* () {
      const part = yield* config.updatePart((match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args as Record<string, any>,
            time: { start: "time" in match.state ? match.state.time.start : Date.now() },
          },
        }
      })
      if (!part || part.state.status !== "running") return
      yield* config.emitProgress({ callID: part.callID, structured: part.state.metadata ?? {} })
    }),
  ask: (req) =>
    deps.permission
      .ask({
        ...req,
        sessionID: config.sessionID,
        tool: { messageID: config.messageID, callID: config.callID },
        ruleset: config.ruleset,
      })
      .pipe(Effect.orDie),
})

/**
 * Binds `makeToolContext`'s progress sink to the shared session-event
 * emitter (#738). Registry/MCP construct this once per `resolveTools` call;
 * subtask (#811) will construct it from its own emitter config.
 */
export const toolProgressEmitter = (deps: {
  sync: SyncEvent.Interface
  sessionID: SessionID
  model: { readonly id: Provider.Model["id"]; readonly providerID: Provider.Model["providerID"] }
  message: () => MessageV2.Assistant
}): ToolContextConfig["emitProgress"] =>
  ({ callID, structured }) =>
    createSessionEventEmitter({
      sync: deps.sync,
      sessionID: deps.sessionID,
      model: deps.model,
      message: deps.message,
    }).emitToolProgress({ callID, structured, content: [] })

export interface InvokeToolConfig<R, F> {
  /** Plugin hook tool name (`item.id` for registry, the map key for MCP). */
  tool: string
  ctx: Tool.Context
  callID: string
  args: unknown
  /**
   * Read AFTER `finish` (never captured before `execute`): a tool that
   * returns because the abort fired mid-execution must still complete.
   * Capturing the flag up front was the one behavioral trap in #737.
   */
  aborted: () => boolean
  /** Runs between the before/after hooks (the tool's own execute). */
  execute: Effect.Effect<R, never, unknown>
  /**
   * What the after-hook observes. Defaults to the `execute` result.
   * Registry passes its attachment-mapped output; MCP passes the raw SDK
   * result. This asymmetry is existing plugin-contract behavior — do not
   * "unify" it without a matching characterization-test change.
   */
  afterOutput?: (result: R) => unknown
  /**
   * Runs after the after-hook; its return value is the invocation result
   * (and, by default, the abort-completion output). Registry omits it;
   * MCP converts content, truncates and assigns attachment ids here.
   */
  finish?: (result: R) => Effect.Effect<F, never, unknown>
  /** Abort completion: called after `finish` when the signal fired. */
  complete?: (output: F) => Effect.Effect<void, never, unknown>
}

/**
 * The shared invocation skeleton: `tool.execute.before` -> execute ->
 * `tool.execute.after` -> finish -> abort completion. Hook payloads are
 * contractual: before input `{tool, sessionID, callID}` with output
 * `{args}`; after input adds `args`, output is `afterOutput(result)` (or
 * the raw result). Abort completion runs last, with `finish`'s output.
 */
export const invokeTool = <R, F>(
  deps: Pick<ToolInvocationDeps, "plugin">,
  config: InvokeToolConfig<R, F>,
): Effect.Effect<F, never, unknown> =>
  Effect.gen(function* () {
    yield* deps.plugin.trigger(
      "tool.execute.before",
      { tool: config.tool, sessionID: config.ctx.sessionID, callID: config.callID },
      { args: config.args },
    )
    const result = yield* config.execute
    yield* deps.plugin.trigger(
      "tool.execute.after",
      { tool: config.tool, sessionID: config.ctx.sessionID, callID: config.callID, args: config.args },
      config.afterOutput ? config.afterOutput(result) : result,
    )
    const output: F = config.finish ? yield* config.finish(result) : (result as unknown as F)
    if (config.aborted() && config.complete) yield* config.complete(output)
    return output
  })
