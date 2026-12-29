import { Provider } from "@/provider/provider"
import * as Log from "@opencode-ai/core/util/log"
import { Context, Effect, Layer, Record } from "effect"
import * as Stream from "effect/Stream"
import { streamText, wrapLanguageModel, type ModelMessage, type Tool, tool, jsonSchema } from "ai"
import { MergeOptions } from "./merge-options"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { ProviderTransform, isQwen3Model } from "@/provider/transform"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "./message-v2"
import { Plugin } from "@/plugin"
import { SystemPrompt } from "./system"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { Bus } from "@/bus"
import { Wildcard } from "@/util/wildcard"
import { Token } from "@/util/token"
import { SessionID } from "@/session/schema"
import { Auth } from "@/auth"
import { Installation } from "@/installation"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { EffectBridge } from "@/effect/bridge"
import * as Option from "effect/Option"
import * as OtelTracer from "@effect/opentelemetry/OtelTracer"

const log = Log.create({ service: "llm" })
export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX
type Result = Awaited<ReturnType<typeof streamText>>

/**
 * Derives per-approval keys for a workflow tool-approval request. Each key
 * encodes the tool name plus its FULL argument string, so approving one call
 * never whitelists the same tool with different arguments — even when two calls
 * share a title/name. Unparsable args still get a distinct key from the raw
 * string rather than collapsing to the bare tool name.
 */
export function approvalPatterns(approvalTools: { name: string; args: string }[]): string[] {
  return [...new Set(approvalTools.map((t) => `${t.name}: ${t.args}`))]
}

// Extracted to merge-options.ts for testability

/**
 * Two-phase system prompt assembly.
 *
 * The prefix (cacheable core identity) is filled by `LLM.stream` from
 * `agent.prompt ?? SystemPrompt.provider(model).prefix`. Callers in
 * `prompt.ts` leave `prefix` as an empty string and only populate `suffix`
 * (dynamic context: environment, skills, structured output, user system prompt).
 *
 * This split keeps the core+delta selection (which depends on the resolved
 * model and agent) co-located with the LLM submission logic, while the
 * dynamic suffix is assembled in the runLoop where session context is available.
 */
export type SystemPrompt = {
  /** Cacheable core identity prompt (core + provider delta). Set by LLM.stream. */
  prefix: string
  /** Dynamic context: environment, skills, structured output hints, user system prompt. */
  suffix: string
}

export type StreamInput = {
  user: MessageV2.User
  sessionID: string
  parentSessionID?: string
  model: Provider.Model
  agent: Agent.Info
  permission?: Permission.Ruleset
  system: SystemPrompt
  messages: ModelMessage[]
  small?: boolean
  /** Override provider options to disable reasoning/thinking (compaction side-channel). */
  disableReasoning?: boolean
  /** Retry path when a provider rejects the native toggle-off payload with 400. */
  skipNativeReasoningOff?: boolean
  tools: Record<string, Tool>
  retries?: number
  toolChoice?: "auto" | "required" | "none"
  maxOutputTokens?: number
}

export type StreamRequest = StreamInput & {
  abort: AbortSignal
}

export type Event = Result["fullStream"] extends AsyncIterable<infer T> ? T : never

export interface Interface {
  readonly stream: (input: StreamInput) => Stream.Stream<Event, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LLM") {}

const live: Layer.Layer<
  Service,
  never,
  Auth.Service | Config.Service | Provider.Service | Plugin.Service | Permission.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const plugin = yield* Plugin.Service
    const perm = yield* Permission.Service

    const run = Effect.fn("LLM.run")(function* (input: StreamRequest) {
      const l = log
        .clone()
        .tag("providerID", input.model.providerID)
        .tag("modelID", input.model.id)
        .tag("session.id", input.sessionID)
        .tag("small", (input.small ?? false).toString())
        .tag("agent", input.agent.name)
        .tag("mode", input.agent.mode)
      l.info("stream", {
        modelID: input.model.id,
        providerID: input.model.providerID,
      })

      const [language, cfg, item, info] = yield* Effect.all(
        [
          provider.getLanguage(input.model),
          config.get(),
          provider.getProvider(input.model.providerID),
          auth.get(input.model.providerID),
        ],
        { concurrency: "unbounded" },
      )

      const delivery = ProviderTransform.systemPromptDelivery(item.id, info)

      // Prefix resolution: agent-level override takes precedence, otherwise use
      // the provider-specific core+delta. This is the second phase of the
      // two-phase assembly documented on the SystemPrompt type.
      const prefix = input.agent.prompt ?? SystemPrompt.provider(input.model).prefix
      // Dynamic suffix: environment, skills, structured output, user system
      const suffix = input.system.suffix

      let system: SystemPrompt = { prefix, suffix }
      yield* plugin.trigger(
        "experimental.chat.system.transform",
        { sessionID: input.sessionID, model: input.model },
        { system },
      )
      // Ensure the plugin cannot silently drop the prefix; restore it if missing.
      // Prefix mutation is a supported hook feature (locked by test/plugin/trigger.test.ts),
      // so it is preserved — but it changes the cacheable prefix boundary, hence the warning.
      if (!system.prefix || system.prefix.trim().length === 0) {
        system = { prefix, suffix: system.suffix }
      } else if (system.prefix !== prefix) {
        l.warn("plugin mutated system prompt prefix")
      }

      const requestedVariant = !input.small ? input.user.model.variant : undefined
      const variant = (() => {
        if (!requestedVariant) return {}
        if (!input.model.variants || !Object.hasOwn(input.model.variants, requestedVariant)) {
          l.warn("model variant not exposed by catalog", {
            variant: requestedVariant,
            available: Object.keys(input.model.variants ?? {}),
          })
          return {}
        }
        return input.model.variants[requestedVariant]
      })()
      const base = input.small
        ? ProviderTransform.smallOptions(input.model)
        : ProviderTransform.options({
            model: input.model,
            sessionID: input.sessionID,
            providerOptions: item.options,
          })
      const merged = MergeOptions.mergeOptions(
        MergeOptions.mergeOptions(
          MergeOptions.mergeOptions(base, input.model.options, "model.options"),
          input.agent.options,
          "agent.options",
        ),
        variant,
        "variant",
      )
      const options = input.disableReasoning
        ? MergeOptions.mergeOptions(
            merged,
            ProviderTransform.disableReasoningOptions(input.model, {
              nativeToggle: !input.skipNativeReasoningOff,
            }),
            "disableReasoning",
          )
        : merged
      // Known limitation: for instructions-mode providers the cacheable prefix
      // boundary is lost — prefix and suffix are joined into one string.
      if (delivery.type === "instructions") {
        options.instructions = [system.prefix, system.suffix].filter((x) => x).join("\n")
      }

      const isWorkflow = language instanceof GitLabWorkflowLanguageModel
      const messages = input.messages

      // Shape the system prompt into wire-format message contents. Only the
      // messages-mode consumers below read this, so it is computed here instead
      // of unconditionally; instructions-mode yields [] (never read downstream).
      const systemMessages =
        delivery.type === "messages"
          ? ProviderTransform.systemPromptMessages(
              input.model,
              [system.prefix, system.suffix].filter((x) => x),
            )
          : []

      // Qwen3 chat templates require a single system message at index 0.
      // Inline it into messages when the SDK won't prepend it reliably.
      const shouldPrependSystem =
        isQwen3Model(input.model) && delivery.type === "messages" && !isWorkflow && systemMessages.length > 0
      const effectiveMessages = shouldPrependSystem
        ? [...systemMessages.map((x) => ({ role: "system" as const, content: x })), ...messages]
        : messages

      const params = yield* plugin.trigger(
        "chat.params",
        {
          sessionID: input.sessionID,
          agent: input.agent.name,
          model: input.model,
          provider: item,
          message: input.user,
        },
        {
          temperature: input.model.capabilities.temperature
            ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
            : undefined,
          topP: input.agent.topP ?? ProviderTransform.topP(input.model),
          topK: ProviderTransform.topK(input.model),
          maxOutputTokens:
            input.maxOutputTokens ??
            (ProviderTransform.supportsMaxOutputTokens(input.model)
              ? ProviderTransform.maxOutputTokens(input.model)
              : undefined),
          options,
        },
      )

      const { headers } = yield* plugin.trigger(
        "chat.headers",
        {
          sessionID: input.sessionID,
          agent: input.agent.name,
          model: input.model,
          provider: item,
          message: input.user,
        },
        {
          headers: {},
        },
      )

      const tools = resolveTools(input)

      // LiteLLM and some Anthropic proxies require the tools parameter to be present
      // when message history contains tool calls, even if no tools are being used.
      // Add a dummy tool that is never called to satisfy this validation.
      // This is enabled for:
      // 1. Providers with "litellm" in their ID or API ID (auto-detected)
      // 2. Providers with explicit "litellmProxy: true" option (opt-in for custom gateways)
      const isLiteLLMProxy =
        item.options?.["litellmProxy"] === true ||
        input.model.providerID.toLowerCase().includes("litellm") ||
        input.model.api.id.toLowerCase().includes("litellm")

      // LiteLLM/Bedrock rejects requests where the message history contains tool
      // calls but no tools param is present. When there are no active tools (e.g.
      // during compaction), inject a stub tool to satisfy the validation requirement.
      // The stub description explicitly tells the model not to call it.
      if (
        input.model.capabilities.toolcall &&
        (isLiteLLMProxy || input.model.providerID.includes("github-copilot")) &&
        Object.keys(tools).length === 0 &&
        hasToolCalls(input.messages)
      ) {
        tools["_noop"] = tool({
          description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
          inputSchema: jsonSchema({
            type: "object",
            properties: {
              reason: { type: "string", description: "Unused" },
            },
          }),
          execute: async () => ({ output: "", title: "", metadata: {} }),
        })
      }
      const sortedTools = Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b)))

      // Wire up toolExecutor for DWS workflow models so that tool calls
      // from the workflow service are executed via opencode's tool system
      // and results sent back over the WebSocket.
      if (language instanceof GitLabWorkflowLanguageModel) {
        const workflowModel = language as GitLabWorkflowLanguageModel & {
          sessionID?: string
          sessionPreapprovedTools?: string[]
          approvalHandler?: (approvalTools: { name: string; args: string }[]) => Promise<{ approved: boolean }>
        }
        workflowModel.sessionID = input.sessionID
        // Known limitation: joins prefix+suffix, losing the cacheable prefix boundary.
        workflowModel.systemPrompt = [system.prefix, system.suffix].filter((x) => x).join("\n")
        workflowModel.toolExecutor = async (toolName, argsJson, _requestID) => {
          const t = sortedTools[toolName]
          if (!t || !t.execute) {
            return { result: "", error: `Unknown tool: ${toolName}` }
          }
          try {
            const result = await t.execute!(JSON.parse(argsJson), {
              toolCallId: _requestID,
              messages: input.messages,
              abortSignal: input.abort,
            })
            const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
            return {
              result: output,
              metadata: typeof result === "object" ? result?.metadata : undefined,
              title: typeof result === "object" ? result?.title : undefined,
            }
          } catch (e: any) {
            return { result: "", error: e.message ?? String(e) }
          }
        }

        const ruleset = Permission.merge(input.agent.permission ?? [], input.permission ?? [])
        workflowModel.sessionPreapprovedTools = Object.keys(sortedTools).filter((name) => {
          const match = ruleset.findLast((rule) => Wildcard.match(name, rule.permission))
          return !match || match.action !== "ask"
        })

        const bridge = yield* EffectBridge.make()
        const approvedToolsForSession = new Set<string>()
        workflowModel.approvalHandler = InstanceState.bind(async (approvalTools) => {
          const uniquePatterns = approvalPatterns(approvalTools)
          // Auto-approve only invocations whose exact (name, full args) key was
          // already approved this session (prevents infinite approval loops for
          // server-side MCP tools without widening our own approval to new args).
          if (uniquePatterns.every((pattern) => approvedToolsForSession.has(pattern))) {
            return { approved: true }
          }

          const id = PermissionID.ascending()
          let unsub: (() => void) | undefined
          try {
            unsub = Bus.subscribe(Permission.Event.Replied, (evt) => {
              if (evt.properties.requestID === id) void evt.properties.reply
            })
            await bridge.promise(
              perm.ask({
                id,
                sessionID: SessionID.make(input.sessionID),
                permission: "workflow_tool_approval",
                patterns: uniquePatterns,
                metadata: { tools: approvalTools },
                always: uniquePatterns,
                ruleset: [],
              }),
            )
            for (const pattern of uniquePatterns) approvedToolsForSession.add(pattern)
            // Our local Set keys on the full args, so a repeat call with
            // different arguments still prompts here. Residual limitation: the
            // third-party workflow provider's approveAndResume adds the approved
            // tool NAMES to DWS `preapproved_tools` itself, so the DWS server may
            // auto-approve later calls of the same name regardless of arguments.
            // That behavior lives in the provider and is out of our control.
            return { approved: true }
          } catch {
            return { approved: false }
          } finally {
            unsub?.()
          }
        })
      }

      const tracer = cfg.experimental?.openTelemetry
        ? Option.getOrUndefined(yield* Effect.serviceOption(OtelTracer.OtelTracer))
        : undefined
      const telemetryTracer = tracer
        ? new Proxy(tracer, {
            get(target, prop, receiver) {
              if (prop !== "startSpan") return Reflect.get(target, prop, receiver)
              return (...args: Parameters<typeof target.startSpan>) => {
                const span = target.startSpan(...args)
                span.setAttribute("session.id", input.sessionID)
                return span
              }
            },
          })
        : undefined

      const opencodeProjectID = input.model.providerID.startsWith("opencode")
        ? (yield* InstanceState.context).project.id
        : undefined

      l.debug("assembled context", {
        prefixTokens: Token.estimate(system.prefix),
        suffixTokens: Token.estimate(system.suffix),
        messageCount: messages.length,
        toolCount: Object.keys(sortedTools).length,
      })

      return streamText({
        onError(error) {
          l.error("stream error", {
            error,
          })
        },
        async experimental_repairToolCall(failed) {
          const lower = failed.toolCall.toolName.toLowerCase()
          if (lower !== failed.toolCall.toolName && sortedTools[lower]) {
            l.info("repairing tool call", {
              tool: failed.toolCall.toolName,
              repaired: lower,
            })
            return {
              ...failed.toolCall,
              toolName: lower,
            }
          }
          return {
            ...failed.toolCall,
            input: JSON.stringify({
              tool: failed.toolCall.toolName,
              error: failed.error.message,
            }),
            toolName: "invalid",
          }
        },
        temperature: params.temperature,
        topP: params.topP,
        topK: params.topK,
        providerOptions: ProviderTransform.providerOptions(input.model, params.options),
        activeTools: Object.keys(sortedTools).filter((x) => x !== "invalid"),
        tools: sortedTools,
        toolChoice: input.model.capabilities.toolcall ? input.toolChoice : undefined,
        maxOutputTokens: params.maxOutputTokens,
        abortSignal: input.abort,
        headers: {
          ...(input.model.providerID.startsWith("opencode")
            ? {
                "x-opencode-project": opencodeProjectID,
                "x-opencode-session": input.sessionID,
                "x-opencode-request": input.user.id,
                "x-opencode-client": Flag.OPENCODE_CLIENT,
                "User-Agent": `opencode/${InstallationVersion}`,
              }
            : {
                "x-session-affinity": input.sessionID,
                ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
                "User-Agent": `opencode/${InstallationVersion}`,
              }),
          ...input.model.headers,
          ...headers,
        },
        maxRetries: input.retries ?? 0,
        allowSystemInMessages: true,
        system:
          delivery.type !== "messages" || isWorkflow || shouldPrependSystem
            ? undefined
            : systemMessages.map((x) => ({ role: "system" as const, content: x })),
        messages: effectiveMessages,
        model: wrapLanguageModel({
          model: language,
          middleware: [
            {
              specificationVersion: "v3" as const,
              async transformParams(args) {
                if (args.type === "stream") {
                  // @ts-expect-error ai-sdk types params.prompt narrowly per call variant; the provider transform applies the full prompt shape
                  args.params.prompt = ProviderTransform.message(args.params.prompt, input.model, options)
                }
                return args.params
              },
            },
          ],
        }),
        experimental_telemetry: {
          isEnabled: cfg.experimental?.openTelemetry,
          functionId: "session.llm",
          tracer: telemetryTracer,
          metadata: {
            userId: cfg.username ?? "unknown",
            sessionId: input.sessionID,
          },
        },
      })
    })

    const stream: Interface["stream"] = (input) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.gen(function* () {
            const ctrl = yield* Effect.acquireRelease(
              Effect.sync(() => new AbortController()),
              (ctrl) => Effect.sync(() => ctrl.abort()),
            )

            const result = yield* run({ ...input, abort: ctrl.signal })

            return Stream.fromAsyncIterable(result.fullStream, (e) => (e instanceof Error ? e : new Error(String(e))))
          }),
        ),
      )

    return Service.of({ stream })
  }),
)

export const layer = live.pipe(Layer.provide(Permission.defaultLayer))

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Auth.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
  ),
)

function resolveTools(input: Pick<StreamInput, "tools" | "agent" | "permission" | "user" | "model">) {
  if (!input.model.capabilities.toolcall) return {}

  const disabled = Permission.disabled(
    Object.keys(input.tools),
    Permission.merge(input.agent.permission, input.permission ?? []),
  )
  return Record.filter(input.tools, (_, k) => input.user.tools?.[k] !== false && !disabled.has(k))
}

// Check if messages contain any tool-call content
// Used to determine if a dummy tool should be added for LiteLLM proxy compatibility
export function hasToolCalls(messages: ModelMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") return true
    }
  }
  return false
}

export * as LLM from "./llm"
