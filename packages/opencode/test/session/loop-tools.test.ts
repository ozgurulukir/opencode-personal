import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { jsonSchema, type Tool as AITool, type ToolExecutionOptions } from "ai"
import type { Hooks } from "@opencode-ai/plugin"
import type { Agent } from "../../src/agent/agent"
import type { EffectBridge } from "../../src/effect/bridge"
import type { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import type { Plugin } from "../../src/plugin"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Session } from "../../src/session/session"
import type { SessionProcessor } from "../../src/session/processor"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import type { SyncEvent } from "../../src/sync"
import type { ToolRegistry } from "../../src/tool/registry"
import type { Truncate } from "../../src/tool/truncate"
import type { Tool } from "../../src/tool/tool"
import { SessionEvent } from "../../src/v2/session-event"
import { resolveTools, type CachedToolSchema, type ResolveToolsDeps } from "../../src/session/loop/tools"
import { ToolSchemaCache } from "../../src/session/loop/tool-schema-cache"
import { agent, model as loopModel, modelID, providerID } from "../fixture/loop"
import type { TaskPromptOps } from "../../src/tool/task"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionID.make("ses_tools")
const messageID = MessageID.make("msg_tools")

// loop-tools asserts the registry receives model.api.id ("api-test-model"),
// which differs from the shared fixture default.
const model = (overrides: Partial<Provider.Model> = {}): Provider.Model =>
  loopModel({
    api: { id: "api-test-model", url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
    ...overrides,
  })

const session = (overrides: Partial<Session.Info> = {}): Session.Info =>
  ({
    id: sessionID,
    permission: [{ permission: "bash", pattern: "*", action: "ask" }],
    ...overrides,
  }) as Session.Info

const assistant = (): MessageV2.Assistant =>
  ({
    id: messageID,
    sessionID,
    role: "assistant",
    time: { created: 0 },
    parentID: MessageID.ascending(),
    modelID,
    providerID,
    mode: "",
    agent: "build",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }) as unknown as MessageV2.Assistant

const toolPart = (status: "pending" | "running" | "completed"): MessageV2.ToolPart =>
  ({
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "tool",
    callID: "call-1",
    tool: "echo",
    state:
      status === "running"
        ? { status, input: {}, title: "running", metadata: { step: 1 }, time: { start: 1 } }
        : status === "pending"
          ? { status, input: {}, raw: "" }
          : {
              status,
              input: {},
              output: "done",
              title: "done",
              metadata: {},
              time: { start: 1, end: 2 },
            },
  }) as unknown as MessageV2.ToolPart

const executionOptions = (overrides: Partial<ToolExecutionOptions> = {}): ToolExecutionOptions => ({
  toolCallId: "call-1",
  messages: [],
  abortSignal: new AbortController().signal,
  ...overrides,
})

const executeTool = (
  tools: Record<string, AITool>,
  name: string,
): ((input: unknown, options: ToolExecutionOptions) => Promise<unknown>) => {
  const entry = tools[name] as unknown as {
    execute: (input: unknown, options: ToolExecutionOptions) => Promise<unknown>
  }
  return entry.execute.bind(entry)
}

// Wraps the setup plugin stub so a test can record hook-vs-execute ordering
// while keeping the stub's calls.triggers recording intact.
const wrapTrigger = (deps: ResolveToolsDeps, order: string[]) => {
  const plugin = deps.plugin as unknown as {
    trigger: (name: string, input: unknown, output: unknown) => Effect.Effect<unknown>
  }
  const original = plugin.trigger
  plugin.trigger = (name, input, output) => {
    order.push(name)
    return original(name, input, output)
  }
}

const metadataMessages: MessageV2.WithParts[] = [
  {
    info: {
      id: messageID,
      sessionID,
      role: "user",
      time: { created: 0 },
      agent: "build",
      model: { providerID, modelID },
      tools: {},
    } as unknown as MessageV2.User,
    parts: [],
  },
]

type Setup = {
  model?: Provider.Model
  registryTools?: Tool.Def[]
  mcpTools?: Record<string, unknown>
  updateToolCall?: SessionProcessor.Handle["updateToolCall"]
  truncate?: Truncate.Interface["output"]
  pluginHooks?: Hooks[]
  cachedToolSchema?: CachedToolSchema
}

function setup(opts: Setup = {}) {
  const calls = {
    runner: 0,
    ops: 0,
    registry: [] as { providerID: string; modelID: string; agent: string }[],
    schemas: [] as string[],
    triggers: [] as { name: string; input: unknown; output: unknown }[],
    asks: [] as Record<string, unknown>[],
    truncate: [] as { text: string; agent: string }[],
    sync: [] as { def: unknown; data: Record<string, unknown> }[],
    completed: [] as { callID: string; output: unknown }[],
    updated: [] as { callID: string; part: MessageV2.ToolPart }[],
  }

  // Safe stub: resolveTools never hands the bridge an effect that yields services.
  const bridge: EffectBridge.Shape = {
    promise: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromise(effect as Effect.Effect<A>),
    fork: () => {
      throw new Error("fork is not used by resolveTools")
    },
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(Layer.empty)) as Effect.Effect<A, E>,
  }

  const trigger = (name: string, input: unknown, output: unknown) => {
    calls.triggers.push({ name, input, output })
    return Effect.gen(function* () {
      for (const hook of opts.pluginHooks ?? []) {
        const fn = Reflect.get(hook, name)
        if (typeof fn === "function") yield* Effect.promise(() => Promise.resolve(fn(input, output)))
      }
      return output
    })
  }

  // Stable per-tool parameters object so an in-place hook mutation leaves the
  // schema identity unchanged across steps (the cache-staleness scenario).
  const hookParameters = new WeakMap<Tool.Def, unknown>()

  const deps: ResolveToolsDeps = {
    registry: {
      tools: (input: { providerID: ProviderID; modelID: ModelID; agent: Agent.Info }) => {
        calls.registry.push({
          providerID: input.providerID,
          modelID: input.modelID,
          agent: input.agent.name,
        })
        const list = opts.registryTools ?? []
        if (!opts.pluginHooks?.some((hooks) => hooks["tool.definition"])) return Effect.succeed(list)
        return Effect.forEach(
          list,
          (item) =>
            Effect.gen(function* () {
              let parameters = hookParameters.get(item)
              if (!parameters) {
                parameters = Object.assign(Object.create(Object.getPrototypeOf(item.parameters)), item.parameters)
                hookParameters.set(item, parameters)
              }
              const output = { description: item.description, parameters }
              yield* trigger("tool.definition", { toolID: item.id }, output)
              return { ...item, parameters: output.parameters }
            }),
          { concurrency: "unbounded" },
        )
      },
    } as unknown as ToolRegistry.Interface,
    mcp: {
      tools: () => Effect.succeed(opts.mcpTools ?? {}),
    } as unknown as MCP.Interface,
    permission: {
      ask: (input: Permission.AskInput) => {
        calls.asks.push(input as unknown as Record<string, unknown>)
        return Effect.void
      },
    } as unknown as Permission.Interface,
    plugin: {
      list: () => Effect.succeed(opts.pluginHooks ?? []),
      trigger,
    } as unknown as Plugin.Interface,
    truncate: {
      output: (text: string, _options: unknown, toolAgent?: Agent.Info) => {
        calls.truncate.push({ text, agent: toolAgent?.name ?? "" })
        return (opts.truncate ?? ((t: string) => Effect.succeed({ content: t, truncated: false as const })))(text)
      },
    } as unknown as Truncate.Interface,
    runner: () => {
      calls.runner++
      return Effect.succeed(bridge)
    },
    ops: () => {
      calls.ops++
      return Effect.succeed({} as unknown as TaskPromptOps)
    },
    cachedToolSchema:
      opts.cachedToolSchema ??
      (((source, _model, toolID, _schemaIdentity, getSchema) => {
        calls.schemas.push(`${source}:${toolID}`)
        getSchema()
        return Effect.succeed({ type: "object", properties: { from: { const: source } } })
      }) as CachedToolSchema),
    sync: {
      run: (def: unknown, data: Record<string, unknown>) => {
        calls.sync.push({ def, data })
        return Effect.void
      },
    } as unknown as SyncEvent.Interface,
  }

  const processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall"> = {
    message: assistant(),
    updateToolCall:
      opts.updateToolCall ??
      ((callID, update) => {
        const part = update(toolPart("pending"))
        calls.updated.push({ callID, part })
        return Effect.succeed(part)
      }),
    completeToolCall: (callID, output) => {
      calls.completed.push({ callID, output })
      return Effect.void
    },
  }

  return { deps, calls, processor }
}

const registryTool = (
  execute?: (args: { q: string }, ctx: Tool.Context) => Effect.Effect<Tool.ExecuteResult>,
): Tool.Def =>
  ({
    id: "echo",
    description: "Echo a query",
    parameters: Schema.Struct({ q: Schema.String }),
    execute: (execute ??
      ((args: { q: string }) =>
        Effect.succeed({ title: `echo ${args.q}`, metadata: {}, output: args.q }))) as Tool.Def["execute"],
  }) as Tool.Def

describe("session.loop.tools (resolveTools)", () => {
  it.live("returns an empty map without resolving runner, ops or registry when the model cannot call tools", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({
        registryTools: [registryTool()],
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model({ capabilities: { ...model().capabilities, toolcall: false } }),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      expect(tools).toEqual({})
      expect(calls.runner).toBe(0)
      expect(calls.ops).toBe(0)
      expect(calls.registry).toEqual([])
    }),
  )

  it.live("resolves registry tools with the model api id and a cached schema", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({ registryTools: [registryTool()] })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: true,
        messages: metadataMessages,
      })
      expect(Object.keys(tools)).toEqual(["echo"])
      expect(calls.registry).toEqual([{ providerID: "test", modelID: "api-test-model", agent: "build" }])
      expect(calls.schemas).toEqual(["registry:echo"])
      expect((tools.echo as unknown as { description: string }).description).toBe("Echo a query")
    }),
  )

  it.instance("reflects in-place tool.definition hook mutations on subsequent step cache lookups", () =>
    Effect.gen(function* () {
      const cached = yield* ToolSchemaCache.make()
      let version = 1
      const def = registryTool()
      const hook: Hooks = {
        "tool.definition": async (_input, output) => {
          // In-place mutation: output.parameters keeps its object identity.
          Object.assign(output.parameters, {
            ast: Schema.Struct({ q: Schema.String.annotate({ description: `v${version}` }) }).ast,
          })
        },
      }
      const { deps, processor } = setup({
        registryTools: [def],
        pluginHooks: [hook],
        cachedToolSchema: cached,
      })
      const input = {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      }

      const first = yield* resolveTools(deps, input)
      expect(first.echo.inputSchema).toMatchObject({ jsonSchema: { properties: { q: { description: "v1" } } } })

      version = 2
      const second = yield* resolveTools(deps, input)
      expect(second.echo.inputSchema).toMatchObject({ jsonSchema: { properties: { q: { description: "v2" } } } })
    }),
  )

  it.live("runs before/after plugin hooks around registry tool execution and wires the context", () =>
    Effect.gen(function* () {
      const seen: Record<string, unknown>[] = []
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((args, ctx) =>
            Effect.sync(() => {
              seen.push({
                sessionID: ctx.sessionID,
                messageID: ctx.messageID,
                callID: ctx.callID,
                agent: ctx.agent,
                bypassAgentCheck: ctx.extra?.bypassAgentCheck,
                permissionRuleset: ctx.extra?.permissionRuleset,
                sync: ctx.extra?.sync,
                messages: ctx.messages,
              })
              return {
                title: "echo",
                metadata: {},
                output: args.q,
                attachments: [{ type: "file" as const, mime: "text/plain", url: "data:text/plain;base64,QQ==" }],
              }
            }),
          ),
        ],
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: true,
        messages: metadataMessages,
      })
      const output = (yield* Effect.promise(() => executeTool(tools, "echo")({ q: "hello" }, executionOptions()))) as {
        output: string
        attachments: { id: string; sessionID: string; messageID: string }[]
      }

      expect(output.output).toBe("hello")
      expect(output.attachments).toHaveLength(1)
      expect(output.attachments[0].id).toBeString()
      expect(output.attachments[0].sessionID).toBe(sessionID)
      expect(output.attachments[0].messageID).toBe(messageID)
      expect(seen).toHaveLength(1)
      expect(seen[0].sessionID).toBe(sessionID)
      expect(seen[0].messageID).toBe(messageID)
      expect(seen[0].callID).toBe("call-1")
      expect(seen[0].agent).toBe("build")
      expect(seen[0].bypassAgentCheck).toBe(true)
      expect(seen[0].permissionRuleset).toEqual(Permission.merge(agent().permission, session().permission ?? []))
      expect(seen[0].sync).toBe(deps.sync)
      expect(seen[0].messages).toBe(metadataMessages)
      expect(calls.triggers.map((t) => t.name)).toEqual(["tool.execute.before", "tool.execute.after"])
    }),
  )

  it.live("completes the tool call when the abort signal fired during execution", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({ registryTools: [registryTool()] })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const controller = new AbortController()
      controller.abort()
      yield* Effect.promise(() =>
        executeTool(tools, "echo")({ q: "x" }, executionOptions({ abortSignal: controller.signal })),
      )
      expect(calls.completed).toHaveLength(1)
      expect(calls.completed[0].callID).toBe("call-1")
    }),
  )

  it.live("metadata updates a running tool part and emits a progress sync event", () =>
    Effect.gen(function* () {
      let metadata: ((val: { title?: string; metadata?: Record<string, unknown> }) => Effect.Effect<void>) | undefined
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.gen(function* () {
              metadata = (val) => ctx.metadata(val)
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
        updateToolCall: (_callID, update) => {
          const part = update(toolPart("pending"))
          return Effect.succeed(part)
        },
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      yield* Effect.promise(() => executeTool(tools, "echo")({ q: "x" }, executionOptions()))
      yield* metadata!({ title: "step", metadata: { step: 2 } })
      expect(calls.sync).toHaveLength(1)
      expect(calls.sync[0].def).toBe(SessionEvent.Tool.Progress.Sync)
      expect(calls.sync[0].data.sessionID).toBe(sessionID)
      expect(calls.sync[0].data.callID).toBe("call-1")
      expect(calls.sync[0].data.structured).toEqual({ step: 2 })
    }),
  )

  it.live("does not emit a progress sync event when the updated part is not running", () =>
    Effect.gen(function* () {
      let metadata: ((val: { title?: string; metadata?: Record<string, unknown> }) => Effect.Effect<void>) | undefined
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.gen(function* () {
              metadata = (val) => ctx.metadata(val)
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
        updateToolCall: (_callID, update) => Effect.succeed(update(toolPart("completed"))),
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      yield* Effect.promise(() => executeTool(tools, "echo")({ q: "x" }, executionOptions()))
      yield* metadata!({ title: "step", metadata: { step: 2 } })
      expect(calls.sync).toEqual([])
    }),
  )

  it.live("asks permission through the merged ruleset for registry tools", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.gen(function* () {
              yield* ctx.ask({ permission: "edit", patterns: ["src/a.ts"], always: [], metadata: {} })
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      yield* Effect.promise(() => executeTool(tools, "echo")({ q: "x" }, executionOptions()))
      expect(calls.asks).toHaveLength(1)
      expect(calls.asks[0]).toMatchObject({
        permission: "edit",
        patterns: ["src/a.ts"],
        sessionID,
        tool: { messageID, callID: "call-1" },
        ruleset: Permission.merge(agent().permission, session().permission ?? []),
      })
    }),
  )

  it.live("skips MCP tools that have no execute function", () =>
    Effect.gen(function* () {
      const { deps, processor } = setup({
        mcpTools: { mcp__server__noop: { description: "no execute", inputSchema: jsonSchema({ type: "object" }) } },
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      expect(tools).toEqual({})
    }),
  )

  it.live("wraps MCP tools: permission, content conversion, truncation and attachments", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({
        mcpTools: {
          mcp__server__fetch: {
            description: "Fetch a thing",
            inputSchema: jsonSchema({ type: "object", properties: { path: { type: "string" } } }),
            execute: async (args: { path: string }) => ({
              content: [
                { type: "text", text: "hello" },
                { type: "image", data: "AAAA", mimeType: "image/png" },
                {
                  type: "resource",
                  resource: { uri: "file:///r.txt", mimeType: "text/plain", text: "resource text" },
                },
                {
                  type: "resource",
                  resource: { uri: "file:///b.bin", mimeType: "application/octet-stream", blob: "BBBB" },
                },
                { type: "resource_link", uri: "file:///link", name: "link" },
                { type: "audio", data: "CCCC", mimeType: "audio/wav" },
              ],
              structuredContent: { ok: true },
              metadata: { source: `mcp:${args.path}` },
            }),
          },
        },
        truncate: (text) => Effect.succeed({ content: text.slice(0, 12), truncated: true, outputPath: "/tmp/out" }),
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const controller = new AbortController()
      controller.abort()
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "mcp__server__fetch")(
          { path: "/tmp/x" },
          executionOptions({ abortSignal: controller.signal }),
        ),
      )) as {
        title: string
        metadata: Record<string, unknown>
        output: string
        content: unknown[]
        attachments: {
          mime: string
          url: string
          filename?: string
          id: string
          sessionID: string
          messageID: string
        }[]
      }

      expect(calls.schemas).toEqual(["mcp:mcp__server__fetch"])
      expect(calls.asks).toHaveLength(1)
      expect(calls.asks[0]).toMatchObject({
        permission: "mcp__server__fetch",
        metadata: {},
        patterns: ["/tmp/x"],
        always: ["/tmp/x"],
        sessionID,
        tool: { messageID, callID: "call-1" },
      })
      expect(calls.truncate).toHaveLength(1)
      expect(calls.truncate[0].text).toBe(
        ["hello", "resource text", "[Resource: file:///link]", JSON.stringify({ ok: true }, null, 2)].join("\n\n"),
      )
      expect(calls.truncate[0].agent).toBe("build")
      expect(output.title).toBe("")
      expect(output.metadata).toEqual({ source: "mcp:/tmp/x", truncated: true, outputPath: "/tmp/out" })
      expect(output.output).toBe(calls.truncate[0].text.slice(0, 12))
      expect(output.content).toHaveLength(6)
      expect(output.attachments).toHaveLength(3)
      expect(output.attachments[0]).toMatchObject({ mime: "image/png", url: "data:image/png;base64,AAAA" })
      expect(output.attachments[1]).toMatchObject({
        mime: "application/octet-stream",
        url: "data:application/octet-stream;base64,BBBB",
        filename: "file:///b.bin",
      })
      expect(output.attachments[2]).toMatchObject({ mime: "audio/wav", url: "data:audio/wav;base64,CCCC" })
      for (const attachment of output.attachments) {
        expect(attachment.id).toBeString()
        expect(attachment.sessionID).toBe(sessionID)
        expect(attachment.messageID).toBe(messageID)
      }
      expect(calls.completed).toHaveLength(1)
    }),
  )

  it.live("leaves outputPath out of MCP metadata when truncation did not happen", () =>
    Effect.gen(function* () {
      const { deps, processor } = setup({
        mcpTools: {
          mcp__server__plain: {
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => ({ content: [{ type: "text", text: "short" }], metadata: { source: "mcp" } }),
          },
        },
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "mcp__server__plain")({}, executionOptions()),
      )) as { metadata: Record<string, unknown>; output: string }
      expect(output.metadata).toEqual({ source: "mcp", truncated: false })
      expect(output.output).toBe("short")
    }),
  )

  it.live("defaults the MCP description to an empty string", () =>
    Effect.gen(function* () {
      const { deps, processor } = setup({
        mcpTools: {
          mcp__server__nodesc: {
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => ({ content: [] }),
          },
        },
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      expect((tools["mcp__server__nodesc"] as unknown as { description: string }).description).toBe("")
    }),
  )

  // --- Characterization (#737): lock payloads/order the shared helper must preserve ---

  it.live("registry: fires before with {tool,sessionID,callID}+{args} and after with the attachment-mapped output", () =>
    Effect.gen(function* () {
      const order: string[] = []
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, _ctx) =>
            Effect.sync(() => {
              order.push("execute")
              return {
                title: "echo",
                metadata: { k: 1 },
                output: "ok",
                attachments: [{ type: "file" as const, mime: "text/plain", url: "data:text/plain;base64,QQ==" }],
              }
            }),
          ),
        ],
      })
      wrapTrigger(deps, order)
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "echo")({ q: "hello" }, executionOptions()),
      )) as {
        title: string
        metadata: Record<string, unknown>
        output: string
        attachments: { id: string; sessionID: string; messageID: string }[]
      }
      expect(order).toEqual(["tool.execute.before", "execute", "tool.execute.after"])
      expect(calls.triggers).toHaveLength(2)
      expect(calls.triggers[0]).toEqual({
        name: "tool.execute.before",
        input: { tool: "echo", sessionID, callID: "call-1" },
        output: { args: { q: "hello" } },
      })
      expect(calls.triggers[1].name).toBe("tool.execute.after")
      expect(calls.triggers[1].input).toEqual({ tool: "echo", sessionID, callID: "call-1", args: { q: "hello" } })
      // after receives the SAME mapped output object that is returned (attachment ids assigned)
      expect(calls.triggers[1].output).toBe(output)
      expect(output.metadata).toEqual({ k: 1 })
      expect(output.attachments[0].id).toBeString()
      expect(output.attachments[0].sessionID).toBe(sessionID)
      expect(output.attachments[0].messageID).toBe(messageID)
      expect(calls.completed).toEqual([])
    }),
  )

  it.live("registry: abort completion receives the mapped output after the after-hook", () =>
    Effect.gen(function* () {
      const { deps, calls, processor } = setup({ registryTools: [registryTool()] })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const controller = new AbortController()
      controller.abort()
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "echo")({ q: "x" }, executionOptions({ abortSignal: controller.signal })),
      )) as unknown
      expect(calls.triggers.map((t) => t.name)).toEqual(["tool.execute.before", "tool.execute.after"])
      expect(calls.completed).toHaveLength(1)
      expect(calls.completed[0].callID).toBe("call-1")
      expect(calls.completed[0].output).toBe(output)
    }),
  )

  it.live("registry: ctx carries abort signal, model, promptOps and the merged extra ruleset", () =>
    Effect.gen(function* () {
      let seen: Tool.Context | undefined
      const { deps, processor } = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.sync(() => {
              seen = ctx
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: metadataMessages,
      })
      const controller = new AbortController()
      yield* Effect.promise(() =>
        executeTool(tools, "echo")({ q: "x" }, executionOptions({ abortSignal: controller.signal })),
      )
      expect(seen?.abort).toBe(controller.signal)
      expect(seen?.extra?.model?.id).toBe(model().id)
      expect(seen?.extra?.promptOps).toBeDefined()
      expect(seen?.extra?.permissionRuleset).toEqual(
        Permission.merge(agent().permission, session().permission ?? []),
      )
      expect(seen?.agent).toBe("build")
      expect(seen?.messages).toBe(metadataMessages)
    }),
  )

  it.live("metadata: pending part becomes running preserving start time; undefined part skips progress", () =>
    Effect.gen(function* () {
      let metadata: ((val: { title?: string; metadata?: Record<string, unknown> }) => Effect.Effect<void>) | undefined
      const running = toolPart("running")
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.gen(function* () {
              metadata = (val) => ctx.metadata(val)
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
        updateToolCall: (_callID, update) => Effect.succeed(update(running)),
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      yield* Effect.promise(() => executeTool(tools, "echo")({ q: "x" }, executionOptions()))
      yield* metadata!({ title: "step", metadata: { step: 2 } })
      expect(calls.sync).toHaveLength(1)
      expect((calls.sync[0].data.content as unknown[])).toEqual([])
      expect(calls.sync[0].data.structured).toEqual({ step: 2 })

      // updateToolCall returning undefined (part already settled/removed) must not emit progress.
      const second = setup({
        registryTools: [
          registryTool((_args, ctx) =>
            Effect.gen(function* () {
              metadata = (val) => ctx.metadata(val)
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
        updateToolCall: () => Effect.succeed(undefined),
      })
      const tools2 = yield* resolveTools(second.deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor: second.processor,
        bypassAgentCheck: false,
        messages: [],
      })
      yield* Effect.promise(() => executeTool(tools2, "echo")({ q: "x" }, executionOptions()))
      yield* metadata!({ title: "step", metadata: { step: 3 } })
      expect(second.calls.sync).toEqual([])
    }),
  )

  it.live("mcp: after-hook receives the raw MCP result before content conversion, truncation and abort completion", () =>
    Effect.gen(function* () {
      const raw = {
        content: [{ type: "text" as const, text: "hello" }],
        metadata: { source: "mcp" },
      }
      const { deps, calls, processor } = setup({
        mcpTools: {
          mcp__server__raw: {
            description: "Raw",
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => raw,
          },
        },
        truncate: (text) => Effect.succeed({ content: text.slice(0, 2), truncated: true, outputPath: "/tmp/out" }),
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const controller = new AbortController()
      controller.abort()
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "mcp__server__raw")({}, executionOptions({ abortSignal: controller.signal })),
      )) as { metadata: Record<string, unknown>; output: string; content: unknown; attachments: unknown[] }
      expect(calls.triggers.map((t) => t.name)).toEqual(["tool.execute.before", "tool.execute.after"])
      expect(calls.triggers[0].input).toEqual({ tool: "mcp__server__raw", sessionID, callID: "call-1" })
      expect(calls.triggers[0].output).toEqual({ args: {} })
      expect(calls.triggers[1].input).toEqual({ tool: "mcp__server__raw", sessionID, callID: "call-1", args: {} })
      // MCP after-hook sees the raw SDK result, NOT the converted/truncated output.
      expect(calls.triggers[1].output).toBe(raw)
      expect(output.metadata).toEqual({ source: "mcp", truncated: true, outputPath: "/tmp/out" })
      expect(output.output).toBe("he")
      expect(output.attachments).toEqual([])
      expect(calls.completed).toHaveLength(1)
      expect(calls.completed[0].output).toBe(output)
      // ask runs between before-hook and execute with derived patterns
      expect(calls.asks).toHaveLength(1)
      expect(calls.asks[0]).toMatchObject({ permission: "mcp__server__raw", patterns: ["*"], always: ["*"] })
    }),
  )

  it.live("registry: completes when abort fires DURING execution (flag read after finish, not before)", () =>
    Effect.gen(function* () {
      const controller = new AbortController()
      const { deps, calls, processor } = setup({
        registryTools: [
          registryTool((_args, _ctx) =>
            Effect.sync(() => {
              controller.abort()
              return { title: "echo", metadata: {}, output: "ok" }
            }),
          ),
        ],
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      const output = (yield* Effect.promise(() =>
        executeTool(tools, "echo")({ q: "x" }, executionOptions({ abortSignal: controller.signal })),
      )) as unknown
      expect(calls.completed).toHaveLength(1)
      expect(calls.completed[0].output).toBe(output)
    }),
  )

  it.live("registers both registry and MCP tools in one map", () =>
    Effect.gen(function* () {
      const { deps, processor } = setup({
        registryTools: [registryTool()],
        mcpTools: {
          mcp__server__echo: {
            inputSchema: jsonSchema({ type: "object" }),
            execute: async () => ({ content: [] }),
          },
        },
      })
      const tools = yield* resolveTools(deps, {
        agent: agent(),
        model: model(),
        session: session(),
        processor,
        bypassAgentCheck: false,
        messages: [],
      })
      expect(Object.keys(tools).sort()).toEqual(["echo", "mcp__server__echo"])
    }),
  )
})
