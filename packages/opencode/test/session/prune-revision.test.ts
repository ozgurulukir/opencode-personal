/**
 * Instrumentation for prune gating (#972 P2):
 * prune scans at most once per changed tool-output revision, and runLoop no
 * longer performs a duplicate exit prune.
 */
import { expect } from "bun:test"
import { Effect } from "effect"
import { Config } from "@/config/config"
import { SessionCompaction } from "../../src/session/compaction"
import { Session } from "@/session/session"
import { MessageID, PartID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import * as Log from "@opencode-ai/core/util/log"
import { provideTmpdirInstance, provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { appLayer } from "../lib/app-layer"
import { LLM } from "../../src/session/llm"
import { SessionPrompt } from "../../src/session/prompt"

void Log.init({ print: false })

const providerCfg = (url: string) => ({
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: { apiKey: "test-key", baseURL: url },
    },
  },
})

const it = testEffect(appLayer({ llm: LLM.defaultLayer, extra: [TestLLMServer.layer] }))
const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

function userTurn(sessionID: string, text: string) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const msg = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: sessionID as never,
      role: "user",
      agent: "build",
      model: ref,
      time: { created: Date.now() },
    })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID: msg.sessionID,
      type: "text",
      text,
    })
    return msg
  })
}

function toolOutput(sessionID: string, parentID: MessageID, output: string) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const assistant = yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: sessionID as never,
      role: "assistant",
      parentID,
      mode: "build",
      agent: "build",
      path: { cwd: "", root: "" },
      cost: 0,
      tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
      finish: "end_turn",
    })
    return yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: assistant.id,
      sessionID: assistant.sessionID,
      type: "tool",
      callID: crypto.randomUUID(),
      tool: "bash",
      state: {
        status: "completed",
        input: {},
        output,
        title: "done",
        metadata: {},
        time: { start: Date.now(), end: Date.now() },
      },
    })
  })
}

it.live(
  "prune scans at most once per changed tool-output revision",
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({})
        yield* userTurn(chat.id, "turn 1")
        yield* toolOutput(chat.id, MessageID.ascending(), "x".repeat(50_000))
        yield* userTurn(chat.id, "turn 2")
        yield* userTurn(chat.id, "turn 3")

        const first = yield* compact.prune({ sessionID: chat.id })
        expect(first).toBeGreaterThan(0)
        expect((yield* compact.stats()).pruneScans).toBe(1)

        // No new tool output: repeated prune performs no scan.
        expect(yield* compact.prune({ sessionID: chat.id })).toBe(0)
        expect((yield* compact.stats()).pruneCalls).toBe(2)
        expect((yield* compact.stats()).pruneScans).toBe(1)

        // New tool output bumps the revision and authorizes one new scan.
        const u4 = yield* userTurn(chat.id, "turn 4")
        yield* toolOutput(chat.id, u4.id, "y".repeat(50_000))
        // Two more turns push turn 4 outside tail_turns (2).
        yield* userTurn(chat.id, "turn 5")
        yield* userTurn(chat.id, "turn 6")
        expect(yield* compact.prune({ sessionID: chat.id })).toBeGreaterThan(0)
        expect((yield* compact.stats()).pruneScans).toBe(2)
        expect(yield* compact.prune({ sessionID: chat.id })).toBe(0)
        expect((yield* compact.stats()).pruneScans).toBe(2)
      }),
    {
      config: { compaction: { prune: true, tail_turns: 2, prune_protect_tokens: 0, prune_minimum_tokens: 1 } },
    },
  ),
)

it.live(
  "config-only change does not trigger a prune scan without a revision change",
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const cfg = yield* Config.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({})
        yield* userTurn(chat.id, "turn 1")
        const part = yield* toolOutput(chat.id, MessageID.ascending(), "x".repeat(50_000))
        yield* userTurn(chat.id, "turn 2")

        // tail_turns: 2 protects turn 1's tool output.
        expect(yield* compact.prune({ sessionID: chat.id })).toBe(0)
        expect((yield* compact.stats()).pruneScans).toBe(1)

        // Config changes alone do not bump the session revision.
        yield* cfg.update({ compaction: { tail_turns: 0 } })
        expect(yield* compact.prune({ sessionID: chat.id })).toBe(0)
        expect((yield* compact.stats()).pruneScans).toBe(1)
        const after = yield* sessions.messages({ sessionID: chat.id })
        const found = after.flatMap((m) => m.parts).find((p) => p.id === part.id)
        expect(found?.type === "tool" && found.state.status === "completed" && found.state.time.compacted).toBeFalsy()

        // A new message bumps the revision so the next prune scans.
        yield* userTurn(chat.id, "turn 3")
        expect(yield* compact.prune({ sessionID: chat.id })).toBeGreaterThan(0)
        expect((yield* compact.stats()).pruneScans).toBe(2)
      }),
    {
      config: { compaction: { prune: true, tail_turns: 2, prune_protect_tokens: 0, prune_minimum_tokens: 1 } },
    },
  ),
)

it.live(
  "runLoop does not call prune on prompt exit",
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ llm }) {
      const cfg = yield* Config.Service
      yield* cfg.update(providerCfg(llm.url))
      const compact = yield* SessionCompaction.Service
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "no-exit-prune" })
      yield* llm.text("hello back")
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        parts: [{ type: "text", text: "hello" }],
      })
      // Fresh session has no prior finished assistant, so pre-call prune is
      // never invoked; the removed exit prune used to call it once here.
      expect((yield* compact.stats()).pruneCalls).toBe(0)
    }),
    { git: true },
  ),
  30_000,
)
