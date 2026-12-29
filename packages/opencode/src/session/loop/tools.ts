// Extracted from session/prompt.ts Phase 3: resolves the registry + MCP tools
// into an AI-SDK tool map for a single model turn, wiring permission asks,
// plugin triggers, truncation, and the EffectBridge-backed execute wrappers.
// Deps are passed explicitly (deps-object pattern); the `runner`/`ops`/
// `cachedToolSchema` functions are defined in prompt.ts (they close over the
// sibling prompt/shell/cancel impls and the schema cache) and threaded in.
//
// #737: context construction + metadata/progress emission and the
// before/after/abort-complete skeleton now live in ./tool-invocation
// (`makeToolContext` / `invokeTool`); this file supplies the registry/MCP
// configuration. Format differences stay here: registry maps attachments
// before the after-hook, MCP converts content + truncates after it.
import { Effect } from "effect"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import * as EffectZod from "@opencode-ai/core/effect-zod"
import * as Log from "@opencode-ai/core/util/log"
import { Agent } from "@/agent/agent"
import { Provider } from "@/provider/provider"
import { ModelID } from "@/provider/schema"
import { ToolRegistry } from "@/tool/registry"
import { Tool } from "@/tool/tool"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Truncate } from "@/tool/truncate"
import { SessionProcessor } from "../processor"
import { Session } from "../session"
import { MessageV2 } from "../message-v2"
import { PartID } from "../schema"
import { type TaskPromptOps } from "@/tool/task"
import { type EffectBridge } from "@/effect/bridge"
import { deriveMcpPatterns } from "../prompt/mcp-patterns"
import { invokeTool, makeToolContext, toolProgressEmitter } from "./tool-invocation"
import { SyncEvent } from "@/sync"

const log = Log.create({ service: "session.prompt" })

/**
 * Model-specific JSON-schema transformation, cached per instance and keyed by
 * source/provider/model/tool plus the source schema object identity. An
 * `undefined` identity bypasses the cache. Created via `ToolSchemaCache.make()`
 * in prompt.ts and threaded in so the cache persists across calls.
 */
export type CachedToolSchema = (
  source: "registry" | "mcp",
  model: Provider.Model,
  toolID: string,
  schemaIdentity: object | undefined,
  getSchema: () => Record<string, any>,
) => Effect.Effect<Record<string, any>>

export interface ResolveToolsDeps {
  registry: ToolRegistry.Interface
  mcp: MCP.Interface
  permission: Permission.Interface
  plugin: Plugin.Interface
  truncate: Truncate.Interface
  runner: () => Effect.Effect<EffectBridge.Shape>
  ops: () => Effect.Effect<TaskPromptOps>
  cachedToolSchema: CachedToolSchema
  sync: SyncEvent.Interface
}

export const resolveTools = Effect.fn("SessionPrompt.resolveTools")(function* (
  deps: ResolveToolsDeps,
  input: {
    agent: Agent.Info
    model: Provider.Model
    session: Session.Info
    processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
    bypassAgentCheck: boolean
    messages: MessageV2.WithParts[]
  },
) {
  using _ = log.time("resolveTools")
  const tools: Record<string, AITool> = {}
  if (!input.model.capabilities.toolcall) return tools

  // tool.definition hooks can mutate parameters in place without changing
  // object identity; skip the schema cache for registry tools when any such
  // hook is registered so every step sees the hook's current schema.
  const hasDefinitionHooks = (yield* deps.plugin.list()).some((hooks) => hooks["tool.definition"])

  const run = yield* deps.runner()
  const promptOps = yield* deps.ops()

  // #737: context construction is shared with the MCP path below via
  // makeToolContext (./tool-invocation). Registry/MCP supply the
  // processor-backed updatePart, the merged ruleset, and the turn's
  // model/promptOps/bypass extras; metadata/progress and ask threading
  // are the helper's.
  const ruleset = Permission.merge(input.agent.permission, input.session.permission ?? [])
  const emitProgress = toolProgressEmitter({
    sync: deps.sync,
    sessionID: input.session.id,
    model: input.model,
    message: () => input.processor.message,
  })
  const context = (args: any, options: ToolExecutionOptions): Tool.Context =>
    makeToolContext(
      deps,
      {
        sessionID: input.session.id,
        messageID: input.processor.message.id,
        callID: options.toolCallId,
        agent: input.agent.name,
        abort: options.abortSignal!,
        messages: input.messages,
        ruleset,
        extra: {
          model: input.model,
          bypassAgentCheck: input.bypassAgentCheck,
          promptOps,
          sync: deps.sync,
        },
        updatePart: (update) => input.processor.updateToolCall(options.toolCallId, update),
        emitProgress,
      },
      args,
    )

  for (const item of yield* deps.registry.tools({
    modelID: ModelID.make(input.model.api.id),
    providerID: input.model.providerID,
    agent: input.agent,
  })) {
    const schema = yield* deps.cachedToolSchema(
      "registry",
      input.model,
      item.id,
      hasDefinitionHooks ? undefined : item.parameters,
      () => EffectZod.toJsonSchema(item.parameters),
    )
    tools[item.id] = tool({
      description: item.description,
      inputSchema: jsonSchema(schema),
      execute(args, options) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(args, options)
            // #737: before hook -> execute -> attachment mapping ->
            // after hook (observes the mapped output) -> abort completion.
            // The mapping runs inside `execute` so the after-hook and the
            // abort path see the same object that is returned.
            const mappedExecute = Effect.gen(function* () {
              const result = yield* item.execute(args, ctx)
              return {
                ...result,
                attachments: result.attachments?.map((attachment) => ({
                  ...attachment,
                  id: PartID.ascending(),
                  sessionID: ctx.sessionID,
                  messageID: input.processor.message.id,
                })),
              }
            })
            type Mapped = Tool.ExecuteResult & { attachments?: MessageV2.FilePart[] }
            return yield* invokeTool<Mapped, Mapped>(deps, {
              tool: item.id,
              ctx,
              callID: options.toolCallId,
              args,
              aborted: () => options.abortSignal?.aborted ?? false,
              execute: mappedExecute,
              complete: (output) => input.processor.completeToolCall(options.toolCallId, output),
            })
          }),
        )
      },
    })
  }

  for (const [key, item] of Object.entries(yield* deps.mcp.tools())) {
    const execute = item.execute
    if (!execute) continue

    const transformed = yield* deps.cachedToolSchema(
      "mcp",
      input.model,
      key,
      item.inputSchema,
      () => asSchema(item.inputSchema).jsonSchema,
    )
    const inputSchema = jsonSchema(transformed)

    tools[key] = tool({
      description: item.description ?? "",
      inputSchema,
      execute(args, opts) {
        return run.promise(
          Effect.gen(function* () {
            const ctx = context(args, opts)
            // #737: before hook -> ask + SDK execute (span) -> after hook
            // (observes the RAW SDK result, unlike registry above) ->
            // finish (content conversion + truncation + attachment ids)
            // -> abort completion. Conversion/truncation stay MCP-local.
            return yield* invokeTool(deps, {
              tool: key,
              ctx,
              callID: opts.toolCallId,
              args,
              aborted: () => opts.abortSignal?.aborted ?? false,
              execute: Effect.gen(function* () {
                const mcpPatterns = deriveMcpPatterns(args)
                const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
                  yield* ctx.ask({ permission: key, metadata: {}, patterns: mcpPatterns, always: mcpPatterns })
                  return yield* Effect.promise(() => execute(args, opts))
                }).pipe(
                  Effect.withSpan("Tool.execute", {
                    attributes: {
                      "tool.name": key,
                      "tool.call_id": opts.toolCallId,
                      "session.id": ctx.sessionID,
                      "message.id": input.processor.message.id,
                    },
                  }),
                )
                return result
              }),
              finish: (result) =>
                Effect.gen(function* () {
                  const textParts: string[] = []
                  const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []
                  for (const contentItem of result.content) {
                    if (contentItem.type === "text") textParts.push(contentItem.text)
                    else if (contentItem.type === "image") {
                      attachments.push({
                        type: "file",
                        mime: contentItem.mimeType,
                        url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                      })
                    } else if (contentItem.type === "resource") {
                      const { resource } = contentItem
                      if (resource.text) textParts.push(resource.text)
                      if (resource.blob) {
                        attachments.push({
                          type: "file",
                          mime: resource.mimeType ?? "application/octet-stream",
                          url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                          filename: resource.uri,
                        })
                      }
                    } else if (contentItem.type === "resource_link") {
                      textParts.push(`[Resource: ${contentItem.uri}]`)
                    } else if (contentItem.type === "audio") {
                      attachments.push({
                        type: "file",
                        mime: contentItem.mimeType,
                        url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                      })
                    }
                  }

                  // Include structuredContent if present (2025-06-18 spec)
                  if (result.structuredContent) {
                    textParts.push(JSON.stringify(result.structuredContent, null, 2))
                  }

                  const truncated = yield* deps.truncate.output(textParts.join("\n\n"), {}, input.agent)
                  const metadata = {
                    ...result.metadata,
                    truncated: truncated.truncated,
                    ...(truncated.truncated && { outputPath: truncated.outputPath }),
                  }

                  return {
                    title: "",
                    metadata,
                    output: truncated.content,
                    attachments: attachments.map((attachment) => ({
                      ...attachment,
                      id: PartID.ascending(),
                      sessionID: ctx.sessionID,
                      messageID: input.processor.message.id,
                    })),
                    content: result.content,
                  }
                }),
              complete: (output) => input.processor.completeToolCall(opts.toolCallId, output),
            })
          }),
        )
      },
    })
  }

  return tools
})
