import { expect } from "bun:test"
import { Effect } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { LLM } from "../../src/session/llm"
import { Permission } from "../../src/permission"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirServer } from "../fixture/fixture"
import { appLayer } from "../lib/app-layer"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

void Log.init({ print: false })

const it = testEffect(appLayer({ llm: LLM.defaultLayer, extra: [TestLLMServer.layer] }))

const cfg = {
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
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function primaryCfg(url: string) {
  return {
    ...providerCfg(url),
    experimental: { primary_tools: ["bash", "read"] },
  }
}

// What subagentToolRestrictions produces for a subagent without todowrite/task
// allows when primary_tools = ["bash", "read"].
const restricted = { todowrite: false, task: false, bash: false, read: false }

// Permission array as subagentSessionPermission would produce: parent rules
// followed by primary_tools allows last.
const subagentPermission: Permission.Ruleset = [
  { permission: "bash", pattern: "*", action: "allow" },
  { permission: "read", pattern: "*", action: "allow" },
]

it.live(
  "prompt keeps primary_tools allows while still applying restricted-tool denies",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ permission: subagentPermission })

        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          noReply: true,
          tools: restricted,
          parts: [{ type: "text", text: "hi" }],
        })

        const saved = yield* sessions.get(chat.id)
        const rules = saved.permission ?? []
        expect(Permission.evaluate("bash", "*", rules).action).toBe("allow")
        expect(Permission.evaluate("read", "*", rules).action).toBe("allow")
        expect(Permission.evaluate("todowrite", "*", rules).action).toBe("deny")
        expect(Permission.evaluate("task", "*", rules).action).toBe("deny")
      }),
      { git: true, config: primaryCfg },
    ),
  30_000,
)

it.live(
  "re-prompting with the same tools map does not grow session.permission",
  () =>
    provideTmpdirServer(
      Effect.fnUntraced(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ permission: subagentPermission })

        const send = () =>
          prompt.prompt({
            sessionID: chat.id,
            agent: "build",
            noReply: true,
            tools: restricted,
            parts: [{ type: "text", text: "hi" }],
          })

        yield* send()
        const first = (yield* sessions.get(chat.id)).permission ?? []
        yield* send()
        const second = (yield* sessions.get(chat.id)).permission ?? []

        expect(second).toHaveLength(first.length)
        expect(Permission.evaluate("bash", "*", second).action).toBe("allow")
        expect(Permission.evaluate("todowrite", "*", second).action).toBe("deny")
        expect(Permission.evaluate("task", "*", second).action).toBe("deny")
      }),
      { git: true, config: primaryCfg },
    ),
  30_000,
)
