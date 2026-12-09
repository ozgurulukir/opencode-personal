import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Stream } from "effect"
import type { Agent } from "../../src/agent/agent"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Session } from "../../src/session/session"
import type { LLM } from "../../src/session/llm"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { title, type TitleDeps } from "../../src/session/loop/title"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionID.make("ses_title")
const providerID = ProviderID.make("test")
const modelID = ModelID.make("test-model")

const model = (id: string): Provider.Model => ({
  id: ModelID.make(id),
  providerID,
  name: id,
  api: { id, url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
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
})

const agent = (overrides: Partial<Agent.Info> = {}): Agent.Info =>
  ({
    name: "title",
    mode: "subagent",
    permission: [],
    options: {},
    ...overrides,
  }) as Agent.Info

const textPart = (messageID: MessageID, text: string, synthetic?: boolean): MessageV2.TextPart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "text",
  text,
  ...(synthetic === undefined ? {} : { synthetic }),
})

const subtaskPart = (messageID: MessageID, prompt: string): MessageV2.SubtaskPart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "subtask",
  prompt,
  description: prompt,
  agent: "general",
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

const assistantMessage = (parentID: MessageID): MessageV2.WithParts => ({
  info: {
    id: MessageID.ascending(),
    sessionID,
    role: "assistant",
    time: { created: 0, completed: 1 },
    parentID,
    modelID,
    providerID,
    mode: "",
    agent: "build",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as unknown as MessageV2.Assistant,
  parts: [],
})

const session = (overrides: Partial<Session.Info> = {}): Session.Info =>
  ({
    id: sessionID,
    slug: "title-session",
    title: `New session - ${new Date().toISOString()}`,
    time: { created: 1, updated: 1 },
    ...overrides,
  }) as Session.Info

const delta = (text: string): LLM.Event => ({ type: "text-delta", id: "txt-0", delta: text, text }) as LLM.Event

type Setup = {
  agent?: Agent.Info | undefined
  getModel?: (providerID: ProviderID, modelID: ModelID) => Effect.Effect<Provider.Model, unknown>
  getSmallModel?: (providerID: ProviderID) => Effect.Effect<Provider.Model | undefined, unknown>
  stream?: (input: LLM.StreamInput) => Stream.Stream<LLM.Event, unknown>
  setTitle?: (input: { sessionID: SessionID; title: string }) => Effect.Effect<void, unknown>
}

function setup(opts: Setup = {}) {
  const calls = {
    agents: [] as string[],
    models: [] as string[],
    small: [] as string[],
    llm: [] as LLM.StreamInput[],
    titles: [] as string[],
  }
  const deps: TitleDeps = {
    agents: {
      get: (name: string) => {
        calls.agents.push(name)
        return Effect.succeed("agent" in opts ? opts.agent : agent())
      },
    } as unknown as Agent.Interface,
    provider: {
      getModel: (p: ProviderID, m: ModelID) => {
        calls.models.push(`${p}/${m}`)
        return (opts.getModel ?? (() => Effect.succeed(model(m))))(p, m)
      },
      getSmallModel: (p: ProviderID) => {
        calls.small.push(p)
        return (opts.getSmallModel ?? (() => Effect.succeed(model("small-model"))))(p)
      },
    } as unknown as Provider.Interface,
    llm: {
      stream: (input: LLM.StreamInput) => {
        calls.llm.push(input)
        return (opts.stream ?? (() => Stream.make(delta("Fix the bug"))))(input)
      },
    } as unknown as LLM.Interface,
    sessions: {
      setTitle: (input: { sessionID: SessionID; title: string }) => {
        calls.titles.push(input.title)
        return (opts.setTitle ?? (() => Effect.void))(input)
      },
    } as unknown as Session.Interface,
  }
  return { deps, calls }
}

const run = (deps: TitleDeps, input: Parameters<typeof title>[1]) => title(deps, input)

describe("session.loop.title (ensureTitle)", () => {
  it.live("returns early for a child session without touching any dependency", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      yield* run(deps, {
        session: session({ parentID: SessionID.make("ses_parent") }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls).toEqual({ agents: [], models: [], small: [], llm: [], titles: [] })
    }),
  )

  it.live("returns early when the session already has a custom title", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      yield* run(deps, {
        session: session({ title: "My custom title" }),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.agents).toEqual([])
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("returns early when history has no real user message", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      const id = MessageID.ascending()
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(id, "synthetic context", true)]), assistantMessage(id)],
        providerID,
        modelID,
      })
      expect(calls.agents).toEqual([])
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("treats a user message with mixed synthetic and non-synthetic parts as real", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      const id = MessageID.ascending()
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(id, "context", true), textPart(id, "actual question")])],
        providerID,
        modelID,
      })
      expect(calls.llm).toHaveLength(1)
      expect(calls.titles).toEqual(["Fix the bug"])
    }),
  )

  it.live("returns early when more than one real user message exists", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      yield* run(deps, {
        session: session(),
        history: [
          userMessage([textPart(MessageID.ascending(), "first")]),
          assistantMessage(MessageID.ascending()),
          userMessage([textPart(MessageID.ascending(), "second")]),
        ],
        providerID,
        modelID,
      })
      expect(calls.agents).toEqual([])
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("passes history through the first real user message and drops later turns", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      const id = MessageID.ascending()
      yield* run(deps, {
        session: session(),
        history: [
          userMessage([textPart(MessageID.ascending(), "synthetic preamble", true)]),
          userMessage([textPart(id, "real question")], id),
          assistantMessage(id),
          userMessage([textPart(MessageID.ascending(), "later turn", true)]),
        ],
        providerID,
        modelID,
      })
      expect(calls.llm).toHaveLength(1)
      const payload = JSON.stringify(calls.llm[0].messages)
      expect(payload).toContain("synthetic preamble")
      expect(payload).toContain("real question")
      expect(payload).not.toContain("later turn")
    }),
  )

  it.live("skips title generation when the title agent is not registered", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ agent: undefined })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.agents).toEqual(["title"])
      expect(calls.models).toEqual([])
      expect(calls.llm).toEqual([])
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("uses the agent's pinned model when it resolves", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: agent({ model: { providerID, modelID: ModelID.make("pinned") } }),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.models).toEqual([`test/pinned`])
      expect(calls.small).toEqual([])
      expect(calls.titles).toEqual(["Fix the bug"])
    }),
  )

  it.live("falls back to the small model when the pinned model is missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: agent({ model: { providerID, modelID: ModelID.make("pinned") } }),
        getModel: () => Effect.die(new Error("model not found")),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.models).toEqual([`test/pinned`])
      expect(calls.small).toEqual(["test"])
      expect(calls.titles).toEqual(["Fix the bug"])
    }),
  )

  it.live("falls back to the turn's model when both pinned and small models are missing", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        agent: agent({ model: { providerID, modelID: ModelID.make("pinned") } }),
        getModel: (_p, m) =>
          m === ModelID.make("pinned") ? Effect.die(new Error("model not found")) : Effect.succeed(model(m)),
        getSmallModel: () => Effect.die(new Error("small model not found")),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.models).toEqual([`test/pinned`, `test/test-model`])
      expect(calls.small).toEqual(["test"])
      expect(calls.titles).toEqual(["Fix the bug"])
    }),
  )

  it.live("skips title generation when every model resolution fails", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        getModel: () => Effect.die(new Error("model not found")),
        getSmallModel: () => Effect.die(new Error("small model not found")),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.llm).toEqual([])
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("joins subtask prompts into one user message when the turn is only subtasks", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      const id = MessageID.ascending()
      yield* run(deps, {
        session: session(),
        history: [userMessage([subtaskPart(id, "first prompt"), subtaskPart(id, "second prompt")], id)],
        providerID,
        modelID,
      })
      expect(calls.llm).toHaveLength(1)
      expect(calls.llm[0].messages).toEqual([
        { role: "user", content: "Generate a title for this conversation:\n" },
        { role: "user", content: "first prompt\nsecond prompt" },
      ])
    }),
  )

  it.live("uses the regular model-message conversion when the turn mixes subtasks and text", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup()
      const id = MessageID.ascending()
      yield* run(deps, {
        session: session(),
        history: [userMessage([subtaskPart(id, "do work"), textPart(id, "plus text")], id)],
        providerID,
        modelID,
      })
      expect(calls.llm).toHaveLength(1)
      expect(calls.llm[0].messages).not.toEqual([
        { role: "user", content: "Generate a title for this conversation:\n" },
        { role: "user", content: "do work" },
      ])
      expect(JSON.stringify(calls.llm[0].messages)).toContain("The following tool was executed by the user")
    }),
  )

  it.live("keeps only the first non-empty trimmed line", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({
        stream: () => Stream.make(delta("   \n"), delta("  first line  \nsecond line"), delta("")),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.titles).toEqual(["first line"])
    }),
  )

  it.live("strips a think block before picking the title", () =>
    Effect.gen(function* () {
      // Unicode escapes keep the literal tag out of the source text.
      const open = "\u003cthink\u003e"
      const close = "\u003c/think\u003e"
      const { deps, calls } = setup({
        stream: () => Stream.make(delta(`${open}weighing options${close}\nActual title`)),
      })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.titles).toEqual(["Actual title"])
    }),
  )

  it.live("truncates titles longer than 100 characters to 97 chars plus ellipsis", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ stream: () => Stream.make(delta("a".repeat(150))) })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.titles).toHaveLength(1)
      expect(calls.titles[0]).toHaveLength(100)
      expect(calls.titles[0]).toBe("a".repeat(97) + "...")
    }),
  )

  it.live("does not set a title when the model returns only whitespace", () =>
    Effect.gen(function* () {
      const { deps, calls } = setup({ stream: () => Stream.make(delta("  \n\t ")) })
      yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      })
      expect(calls.titles).toEqual([])
    }),
  )

  it.live("swallows setTitle failures instead of failing the caller", () =>
    Effect.gen(function* () {
      const { deps } = setup({ setTitle: () => Effect.die(new Error("db down")) })
      const exit = yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      }).pipe(Effect.exit)
      expect(Exit.isSuccess(exit)).toBe(true)
    }),
  )

  it.live("propagates LLM stream failures as defects", () =>
    Effect.gen(function* () {
      const { deps } = setup({ stream: () => Stream.fail(new Error("llm down")) })
      const exit = yield* run(deps, {
        session: session(),
        history: [userMessage([textPart(MessageID.ascending(), "hi")])],
        providerID,
        modelID,
      }).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
    }),
  )
})
