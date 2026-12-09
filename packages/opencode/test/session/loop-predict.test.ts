import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { simulateReadableStream } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import type { Agent } from "../../src/agent/agent"
import type { Config } from "../../src/config/config"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Session } from "../../src/session/session"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { PREDICT_NUDGE, PREDICT_SYSTEM } from "../../src/session/prompt/predict"
import { predict, type PredictDeps } from "../../src/session/loop/predict"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionID.make("ses_predict")
const providerID = ProviderID.make("test")
const modelID = ModelID.make("test-model")

const model = (overrides: Partial<Provider.Model> = {}): Provider.Model =>
  ({
    id: modelID,
    providerID,
    name: "Test Model",
    api: { id: "test-model", url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 100_000, output: 10_000 },
    options: {},
    headers: {},
    release_date: "2025-01-01",
    ...overrides,
  }) as Provider.Model

const usage = () => ({
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
})

const textStream = (text: string) => ({
  stream: simulateReadableStream({
    chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t" },
      { type: "text-delta" as const, id: "t", delta: text },
      { type: "text-end" as const, id: "t" },
      { type: "finish" as const, usage: usage(), finishReason: { unified: "stop" as const, raw: "stop" } },
    ],
    initialDelayInMs: 0,
    chunkDelayInMs: 0,
  }),
})

const languageModel = (result: ReturnType<typeof textStream>) => new MockLanguageModelV3({ doStream: result })

const textPart = (messageID: MessageID, text: string): MessageV2.TextPart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "text",
  text,
})

const imagePart = (messageID: MessageID): MessageV2.FilePart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "file",
  mime: "image/png",
  filename: "pic.png",
  url: "data:image/png;base64,AAAA",
})

const userMessage = (parts: MessageV2.Part[], id = MessageID.ascending()): MessageV2.WithParts => ({
  info: {
    id,
    sessionID,
    role: "user",
    time: { created: 0 },
    agent: "build",
    model: { providerID, modelID },
    tools: {},
  } as unknown as MessageV2.User,
  parts,
})

const assistantMessage = (
  parts: MessageV2.Part[] = [],
  completed: number | null = 1,
): MessageV2.WithParts => ({
  info: {
    id: MessageID.ascending(),
    sessionID,
    role: "assistant",
    time: { created: 0, ...(completed === null ? {} : { completed }) },
    parentID: MessageID.ascending(),
    modelID,
    providerID,
    mode: "",
    agent: "build",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as unknown as MessageV2.Assistant,
  parts,
})

const titleAgent = (overrides: Partial<Agent.Info> = {}): Agent.Info =>
  ({ name: "title", mode: "subagent", permission: [], options: {}, ...overrides }) as Agent.Info

type Setup = {
  config?: Config.Info
  history?: MessageV2.WithParts[]
  agent?: Agent.Info | undefined
  model?: Provider.Model
  smallModel?: Provider.Model | undefined
  getModel?: (p: ProviderID, m: ModelID) => Effect.Effect<Provider.Model, unknown>
  getSmallModel?: (p: ProviderID) => Effect.Effect<Provider.Model | undefined, unknown>
  language?: LanguageModelV3
}

function setup(opts: Setup = {}) {
  const calls = {
    config: 0,
    messages: [] as { sessionID: SessionID; limit?: number }[],
    agents: [] as string[],
    models: [] as string[],
    small: [] as string[],
    languages: [] as string[],
  }
  const deps: PredictDeps = {
    config: {
      get: () => {
        calls.config++
        return Effect.succeed(opts.config ?? ({} as Config.Info))
      },
    } as unknown as Config.Interface,
    sessions: {
      messages: (input: { sessionID: SessionID; limit?: number }) => {
        calls.messages.push(input)
        return Effect.succeed(opts.history ?? [])
      },
    } as unknown as Session.Interface,
    agents: {
      get: (name: string) => {
        calls.agents.push(name)
        return Effect.succeed("agent" in opts ? opts.agent : titleAgent())
      },
    } as unknown as Agent.Interface,
    provider: {
      getModel: (p: ProviderID, m: ModelID) => {
        calls.models.push(`${p}/${m}`)
        return (opts.getModel ?? ((_p: ProviderID, m: ModelID) => Effect.succeed(opts.model ?? model({ id: m }))))(p, m)
      },
      getSmallModel: (p: ProviderID) => {
        calls.small.push(p)
        return (opts.getSmallModel ?? (() => Effect.succeed(opts.smallModel)))(p)
      },
      getLanguage: (m: Provider.Model) => {
        calls.languages.push(m.id)
        return Effect.succeed(opts.language ?? languageModel(textStream("add tests")))
      },
    } as unknown as Provider.Interface,
  }
  return { deps, calls }
}

const run = (deps: PredictDeps) => predict(deps, { sessionID })

describe("session.loop.predict", () => {
  it.live("returns empty without reading history when prediction is disabled in config", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ config: { experimental: { predict_next_prompt: false } } as Config.Info })
      const result = yield* run(deps)
      expect(result).toBe("")
      expect(calls.messages).toEqual([])
      expect(calls.agents).toEqual([])
    }),
  )

  it.live("returns empty when there is no real user message", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ history: [assistantMessage()] })
      const result = yield* run(deps)
      expect(result).toBe("")
      expect(calls.agents).toEqual([])
    }),
  )

  it.live("returns empty when the last user message has no assistant reply", () =>
    Effect.gen(function* () {
      const { deps } = setup({ history: [userMessage([textPart(MessageID.ascending(), "hi")])] })
      expect(yield* run(deps)).toBe("")
    }),
  )

  it.live("returns empty while the assistant reply is still running", () =>
    Effect.gen(function* () {
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage([], null)],
      })
      expect(yield* run(deps)).toBe("")
    }),
  )

  it.live("prefers the title agent's model when it resolves", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: titleAgent({ model: { providerID, modelID: ModelID.make("title-model") } }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.models).toEqual(["test/title-model"])
      expect(calls.languages).toEqual([ModelID.make("title-model")])
    }),
  )

  it.live("falls back to the assistant model when the title model is missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: titleAgent({ model: { providerID, modelID: ModelID.make("title-model") } }),
        getModel: (_p, m) =>
          m === ModelID.make("title-model") ? Effect.die(new Error("missing")) : Effect.succeed(model({ id: m })),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.models).toEqual(["test/title-model", `test/test-model`])
      expect(calls.small).toEqual([])
    }),
  )

  it.live("falls back to the provider small model when the assistant model is missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        model: model({ id: ModelID.make("assistant-model") }),
        getModel: () => Effect.die(new Error("missing")),
        smallModel: model({ id: ModelID.make("small-model") }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.small).toEqual(["test"])
      expect(calls.languages).toEqual([ModelID.make("small-model")])
    }),
  )

  it.live("returns empty when no model can be resolved", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        getModel: () => Effect.die(new Error("missing")),
        getSmallModel: () => Effect.die(new Error("missing")),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
      })
      expect(yield* run(deps)).toBe("")
      expect(calls.languages).toEqual([])
    }),
  )

  it.live("cleans the model output", () =>
    Effect.gen(function* () {
      const open = "\u003cthink\u003e"
      const close = "\u003c/think\u003e"
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream(`${open}reasoning${close}\n  "add tests"  `)),
      })
      expect(yield* run(deps)).toBe("add tests")
    }),
  )

  it.live("returns empty when the model streams no text", () =>
    Effect.gen(function* () {
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("")),
      })
      expect(yield* run(deps)).toBe("")
    }),
  )

  it.live("swallows streaming failures and returns empty", () =>
    Effect.gen(function* () {
      const failing = new MockLanguageModelV3({
        doStream: async () => {
          throw new Error("provider exploded")
        },
      })
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: failing,
      })
      expect(yield* run(deps)).toBe("")
    }),
  )

  it.live("feeds only the last three real user queries and the latest assistant turn to the model", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const history = [
        userMessage([textPart(MessageID.ascending(), "query one")]),
        assistantMessage([textPart(MessageID.ascending(), "old assistant answer")]),
        userMessage([textPart(MessageID.ascending(), "query two")]),
        userMessage([textPart(MessageID.ascending(), "query three")]),
        userMessage([textPart(MessageID.ascending(), "query four")]),
        assistantMessage([textPart(MessageID.ascending(), "latest assistant answer")]),
      ]
      const { deps } = setup({ history, language: mock })
      expect(yield* run(deps)).toBe("next step")
      const prompt = JSON.stringify(mock.doStreamCalls[0].prompt)
      expect(prompt).not.toContain("query one")
      expect(prompt).toContain("query two")
      expect(prompt).toContain("query three")
      expect(prompt).toContain("query four")
      expect(prompt).not.toContain("old assistant answer")
      expect(prompt).toContain("latest assistant answer")
    }),
  )

  it.live("replaces media attachments with a text placeholder", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "look at this"), imagePart(MessageID.ascending())]), assistantMessage()],
        language: mock,
      })
      yield* run(deps)
      const prompt = JSON.stringify(mock.doStreamCalls[0].prompt)
      expect(prompt).toContain("[Attached image/png: pic.png]")
      expect(prompt).not.toContain("data:image/png")
    }),
  )

  it.live("puts the system prompt first and the nudge last", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const { deps } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: mock,
      })
      yield* run(deps)
      const prompt = mock.doStreamCalls[0].prompt
      expect(prompt[0].role).toBe("system")
      expect(JSON.stringify(prompt[0])).toContain(PREDICT_SYSTEM)
      expect(prompt.at(-1)?.role).toBe("user")
      expect(JSON.stringify(prompt.at(-1))).toContain(PREDICT_NUDGE)
    }),
  )

  it.live("omits maxOutputTokens for openai models and sets temperature only when supported", () =>
    Effect.gen(function* () {
      const openai = languageModel(textStream("next step"))
      const { deps } = setup({
        model: model({ providerID: ProviderID.make("openai"), capabilities: { ...model().capabilities, temperature: true } }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: openai,
      })
      yield* run(deps)
      expect(openai.doStreamCalls[0].maxOutputTokens).toBeUndefined()
      expect(openai.doStreamCalls[0].temperature).toBe(0.7)

      const other = languageModel(textStream("next step"))
      const second = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: other,
      })
      yield* run(second.deps)
      expect(other.doStreamCalls[0].maxOutputTokens).toBeNumber()
      expect(other.doStreamCalls[0].temperature).toBeUndefined()
    }),
  )
})
