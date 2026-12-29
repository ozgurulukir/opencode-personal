import { describe, expect } from "bun:test"
import { Effect, Fiber, Layer } from "effect"
import { simulateReadableStream } from "ai"
import { MockLanguageModelV3 } from "ai/test"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import type { Agent } from "../../src/agent/agent"
import type { Config } from "../../src/config/config"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Session } from "../../src/session/session"
import { SessionStatus } from "../../src/session/status"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { PREDICT_NUDGE, PREDICT_SYSTEM } from "../../src/session/prompt/predict"
import { predict, type PredictDeps } from "../../src/session/loop/predict"
import { loopMessages, model, modelID, providerID, titleAgent } from "../fixture/loop"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionID.make("ses_predict")
const { textPart, userMessage, assistantMessage } = loopMessages(sessionID)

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

const imagePart = (messageID: MessageID): MessageV2.FilePart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "file",
  mime: "image/png",
  filename: "pic.png",
  url: "data:image/png;base64,AAAA",
})

type Setup = {
  config?: Config.Info
  history?: MessageV2.WithParts[]
  agent?: Agent.Info | undefined
  model?: Provider.Model
  smallModel?: Provider.Model | undefined
  getModel?: (p: ProviderID, m: ModelID) => Effect.Effect<Provider.Model, unknown>
  getSmallModel?: (p: ProviderID) => Effect.Effect<Provider.Model | undefined, unknown>
  language?: LanguageModelV3
  status?: SessionStatus.Info
  signal?: AbortSignal
}

function setup(opts: Setup = {}) {
  const calls = {
    config: 0,
    messages: [] as { sessionID: SessionID; limit?: number; before?: string }[],
    agents: [] as string[],
    models: [] as string[],
    small: [] as string[],
    languages: [] as string[],
    status: 0,
  }
  const deps: PredictDeps = {
    config: {
      get: () => {
        calls.config++
        return Effect.succeed(opts.config ?? ({} as Config.Info))
      },
    } as unknown as Config.Interface,
    sessions: {
      messages: (input: { sessionID: SessionID; limit?: number; before?: string }) => {
        calls.messages.push(input)
        // Mirror Session.messages: a limit returns only the latest N messages,
        // and before restricts to strictly older message IDs.
        const before = input.before ? MessageV2.cursor.decode(input.before).id : undefined
        const history = before ? (opts.history ?? []).filter((m) => m.info.id < before) : (opts.history ?? [])
        return Effect.succeed(input.limit ? history.slice(-input.limit) : history)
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
    signal: opts.signal,
    status: {
      get: () => {
        calls.status++
        return Effect.succeed(opts.status ?? ({ type: "idle" } as SessionStatus.Info))
      },
    } as unknown as SessionStatus.Interface,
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
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage({ completed: null })],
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

  it.live("prefers getSmallModel before the assistant model when the title model is missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: titleAgent({ model: { providerID, modelID: ModelID.make("title-model") } }),
        getModel: (_p, m) =>
          m === ModelID.make("title-model") ? Effect.die(new Error("missing")) : Effect.succeed(model({ id: m })),
        smallModel: model({ id: ModelID.make("small-model") }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.models).toEqual(["test/title-model"])
      expect(calls.small).toEqual(["test"])
      expect(calls.languages).toEqual([ModelID.make("small-model")])
    }),
  )

  it.live("falls back to the assistant model when no small model resolves", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        getSmallModel: () => Effect.succeed(undefined),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.small).toEqual(["test"])
      expect(calls.models).toEqual([`test/test-model`])
      expect(calls.languages).toEqual([modelID])
    }),
  )

  it.live("falls back to the provider small model when the assistant model is missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        getModel: () => Effect.die(new Error("missing")),
        smallModel: model({ id: ModelID.make("small-model") }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: languageModel(textStream("add tests")),
      })
      expect(yield* run(deps)).toBe("add tests")
      expect(calls.small).toEqual(["test"])
      expect(calls.models).toEqual([])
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
        assistantMessage({ parts: [textPart(MessageID.ascending(), "old assistant answer")] }),
        userMessage([textPart(MessageID.ascending(), "query two")]),
        userMessage([textPart(MessageID.ascending(), "query three")]),
        userMessage([textPart(MessageID.ascending(), "query four")]),
        assistantMessage({ parts: [textPart(MessageID.ascending(), "latest assistant answer")] }),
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
        history: [
          userMessage([textPart(MessageID.ascending(), "look at this"), imagePart(MessageID.ascending())]),
          assistantMessage(),
        ],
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
        model: model({
          providerID: ProviderID.make("openai"),
          capabilities: { ...model().capabilities, temperature: true },
        }),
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
      expect(other.doStreamCalls[0].maxOutputTokens).toBeLessThanOrEqual(256)
      expect(other.doStreamCalls[0].temperature).toBeUndefined()
    }),
  )

  it.live("bounds the history read with a limit", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
      })
      yield* run(deps)
      expect(calls.messages).toEqual([{ sessionID, limit: 50 }])
    }),
  )

  it.live("includes the user message when more than ten assistant steps follow it", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const steps = Array.from({ length: 12 }, (_, i) =>
        assistantMessage({ parts: [textPart(MessageID.ascending(), `step ${i + 1} done`)] }),
      )
      const { deps, calls } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "fix the flaky test")]), ...steps],
        language: mock,
      })
      expect(yield* run(deps)).toBe("next step")
      expect(calls.messages).toEqual([{ sessionID, limit: 50 }])
      const prompt = JSON.stringify(mock.doStreamCalls[0].prompt)
      expect(prompt).toContain("fix the flaky test")
      expect(prompt).toContain("step 12 done")
      expect(prompt).not.toContain("step 1 done")
    }),
  )

  it.live("pages backwards past a long turn to find the real user message", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const user = userMessage([textPart(MessageID.ascending(), "fix the flaky test")])
      const steps = Array.from({ length: 60 }, (_, i) =>
        assistantMessage({ parts: [textPart(MessageID.ascending(), `step ${i + 1} done`)] }),
      )
      const { deps, calls } = setup({
        history: [user, ...steps],
        language: mock,
      })
      expect(yield* run(deps)).toBe("next step")
      expect(calls.messages.length).toBe(2)
      expect(calls.messages[0]).toEqual({ sessionID, limit: 50 })
      expect(calls.messages[1]?.before).toBeString()
      const prompt = JSON.stringify(mock.doStreamCalls[0].prompt)
      expect(prompt).toContain("fix the flaky test")
      expect(prompt).toContain("step 60 done")
      expect(prompt).not.toContain("step 1 done")
    }),
  )

  it.live("stops paging at the hard cap when no real user message is found", () =>
    Effect.gen(function* () {
      const steps = Array.from({ length: 220 }, () => assistantMessage())
      const { deps, calls } = setup({ history: steps })
      expect(yield* run(deps)).toBe("")
      expect(calls.messages.length).toBe(4)
      expect(calls.languages).toEqual([])
    }),
  )

  it.live("returns empty when a long turn is still running", () =>
    Effect.gen(function* () {
      const user = userMessage([textPart(MessageID.ascending(), "fix the flaky test")])
      const steps = Array.from({ length: 60 }, () => assistantMessage())
      steps.push(assistantMessage({ completed: null }))
      const { deps, calls } = setup({
        history: [user, ...steps],
      })
      expect(yield* run(deps)).toBe("")
      expect(calls.messages.length).toBe(2)
      expect(calls.languages).toEqual([])
    }),
  )

  it.live("returns empty without reading history or calling a provider when the session is busy", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ status: { type: "busy" } })
      expect(yield* run(deps)).toBe("")
      expect(calls.status).toBe(1)
      expect(calls.messages).toEqual([])
      expect(calls.small).toEqual([])
      expect(calls.models).toEqual([])
      expect(calls.languages).toEqual([])
    }),
  )

  it.live("returns empty and never streams when the abort signal is already aborted", () =>
    Effect.gen(function* () {
      const controller = new AbortController()
      controller.abort()
      const { deps, calls } = setup({
        signal: controller.signal,
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
      })
      expect(yield* run(deps)).toBe("")
      expect(calls.messages).toEqual([])
      expect(calls.languages).toEqual([])
    }),
  )

  it.live("forwards the abort signal to streamText and returns empty when aborted mid-stream", () =>
    Effect.gen(function* () {
      const controller = new AbortController()
      let observed: AbortSignal | undefined
      const hanging = new MockLanguageModelV3({
        doStream: async (options) => {
          observed = options.abortSignal as AbortSignal | undefined
          return await new Promise<never>((_resolve, reject) => {
            options.abortSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
              once: true,
            })
          })
        },
      })
      const { deps } = setup({
        signal: controller.signal,
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage()],
        language: hanging,
      })
      const fiber = yield* Effect.forkChild(run(deps))
      for (let i = 0; i < 100 && !observed; i++) yield* Effect.sleep("5 millis")
      expect(observed).toBe(controller.signal)
      controller.abort()
      expect(yield* Fiber.join(fiber)).toBe("")
    }),
  )

  it.live("truncates large tool outputs before sending them to the predictor", () =>
    Effect.gen(function* () {
      const mock = languageModel(textStream("next step"))
      const longOutput = "x".repeat(10_000)
      const toolPart: MessageV2.ToolPart = {
        id: PartID.ascending(),
        sessionID,
        messageID: MessageID.ascending(),
        type: "tool",
        callID: "call_1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "echo" },
          output: longOutput,
          title: "echo",
          metadata: {},
          time: { start: 0, end: 1 },
        },
      } as unknown as MessageV2.ToolPart
      const { deps, calls } = setup({
        history: [userMessage([textPart(MessageID.ascending(), "hi")]), assistantMessage({ parts: [toolPart] })],
        language: mock,
      })
      expect(yield* run(deps)).toBe("next step")
      expect(calls.messages[0].limit).toBe(50)
      const prompt = JSON.stringify(mock.doStreamCalls[0].prompt)
      expect(prompt).not.toContain(longOutput)
      expect(prompt).toContain("x".repeat(100))
    }),
  )
})
