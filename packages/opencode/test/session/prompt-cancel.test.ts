import { expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Log from "@opencode-ai/core/util/log"
import { Config } from "@/config/config"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { Bus } from "../../src/bus"
import { Permission } from "../../src/permission"
import { PermissionID } from "../../src/permission/schema"
import { Question } from "../../src/question"
import { MessageID, PartID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionStatus } from "../../src/session/status"
import { LLM } from "../../src/session/llm"
import { appLayer } from "../lib/app-layer"
import { provideInstance, provideTmpdirInstance, provideTmpdirServer, tmpdirScoped } from "../fixture/fixture"
import { TestLLMServer } from "../lib/llm-server"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

// Wire SessionPrompt.defaultLayer directly (matching production) rather than
// appLayer so this test fails if Question.defaultLayer or Permission.defaultLayer
// is ever unwired from SessionPrompt.defaultLayer.
const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.layer,
    Permission.defaultLayer,
    Question.defaultLayer,
    Session.defaultLayer,
    SessionPrompt.defaultLayer,
  ),
)

it.live("SessionPrompt.cancel rejects pending permission and question asks via defaultLayer", () =>
  provideTmpdirInstance(
    () =>
      Effect.gen(function* () {
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const permission = yield* Permission.Service
        const question = yield* Question.Service

        const target = yield* sessions.create({ title: "Cancel target" })
        const other = yield* sessions.create({ title: "Unrelated" })

        const targetPerm = yield* permission
          .ask({
            id: PermissionID.make("per_cancel_default_target"),
            sessionID: target.id,
            permission: "bash",
            patterns: ["echo cancel"],
            metadata: {},
            always: [],
            ruleset: [],
          })
          .pipe(Effect.forkScoped)

        const otherPerm = yield* permission
          .ask({
            id: PermissionID.make("per_cancel_default_other"),
            sessionID: other.id,
            permission: "bash",
            patterns: ["echo other"],
            metadata: {},
            always: [],
            ruleset: [],
          })
          .pipe(Effect.forkScoped)

        const targetQuestion = yield* question
          .ask({
            sessionID: target.id,
            questions: [
              {
                question: "Proceed?",
                header: "Confirm",
                options: [{ label: "Yes", description: "Continue" }],
              },
            ],
          })
          .pipe(Effect.forkScoped)

        const otherQuestion = yield* question
          .ask({
            sessionID: other.id,
            questions: [
              {
                question: "Keep waiting?",
                header: "Other",
                options: [{ label: "Yes", description: "Wait" }],
              },
            ],
          })
          .pipe(Effect.forkScoped)

        for (let i = 0; i < 100; i++) {
          const perms = yield* permission.list()
          const qs = yield* question.list()
          if (perms.length === 2 && qs.length === 2) break
          yield* Effect.sleep("10 millis")
        }

        expect((yield* permission.list()).length).toBe(2)
        expect((yield* question.list()).length).toBe(2)

        yield* prompt.cancel(target.id)

        const [permExit, questionExit] = yield* Effect.all([
          Fiber.await(targetPerm),
          Fiber.await(targetQuestion),
        ])
        expect(Exit.isFailure(permExit)).toBe(true)
        if (Exit.isFailure(permExit)) {
          expect(Cause.squash(permExit.cause)).toBeInstanceOf(Permission.RejectedError)
        }
        expect(Exit.isFailure(questionExit)).toBe(true)
        if (Exit.isFailure(questionExit)) {
          expect(Cause.squash(questionExit.cause)).toBeInstanceOf(Question.RejectedError)
        }

        // Unrelated session asks remain pending.
        expect((yield* permission.list()).map((item) => item.sessionID)).toEqual([other.id])
        expect((yield* question.list()).map((item) => item.sessionID)).toEqual([other.id])

        yield* permission.rejectForSession(other.id)
        yield* question.rejectForSession(other.id)
        yield* Effect.all([Fiber.await(otherPerm), Fiber.await(otherQuestion)])
      }),
    { git: true },
  ),
)

// Engine-level predict abort tests: the predict call hangs on TestLLMServer and
// must be aborted by cancel / busy status instead of continuing in the worker.
const predictIt = testEffect(appLayer({ llm: LLM.defaultLayer, extra: [TestLLMServer.layer] }))
const ref = { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") }

const predictCfg = (url: string) =>
  ({
    provider: {
      test: {
        name: "Test",
        id: "test",
        env: [],
        npm: "@ai-sdk/openai-compatible",
        options: { apiKey: "test-key", baseURL: url },
        models: {
          "test-model": {
            id: "test-model",
            name: "Test Model",
            attachment: false,
            reasoning: false,
            temperature: false,
            tool_call: false,
            release_date: "2025-01-01",
            limit: { context: 100000, output: 10000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
      },
    },
  }) as any

const seedPredictHistory = Effect.fn("test.seedPredictHistory")(function* (
  sessions: Session.Interface,
  sessionID: string,
) {
  const id = sessionID as any
  const msg = yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* sessions.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID: id,
    type: "text",
    text: "hello",
  })
  yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID: id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now(), completed: Date.now() },
  })
})

predictIt.live("SessionPrompt.cancel aborts an in-flight predict", () =>
  provideTmpdirServer(
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const config = yield* Config.Service
        yield* config.get()

        yield* llm.hang
        const chat = yield* sessions.create({ title: "Predict cancel target" })
        yield* seedPredictHistory(sessions, chat.id)

        const prediction = yield* prompt.predict({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        yield* prompt.cancel(chat.id)
        expect(yield* Fiber.join(prediction)).toBe("")
      }),
    { git: true, config: predictCfg },
  ),
  10_000,
)

predictIt.live("busy session status aborts an in-flight predict", () =>
  provideTmpdirServer(
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const status = yield* SessionStatus.Service
        const config = yield* Config.Service
        yield* config.get()

        yield* llm.hang
        const chat = yield* sessions.create({ title: "Predict busy target" })
        yield* seedPredictHistory(sessions, chat.id)

        const prediction = yield* prompt.predict({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        yield* status.set(chat.id, { type: "busy" })
        expect((yield* status.get(chat.id)).type).toBe("busy")
        expect(yield* Fiber.join(prediction)).toBe("")
      }),
    { git: true, config: predictCfg },
  ),
  10_000,
)

predictIt.live("busy status aborts an in-flight predict in instances beyond the first", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLMServer
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const status = yield* SessionStatus.Service

    const dirA = yield* tmpdirScoped({ git: true, config: predictCfg(llm.url) })
    const dirB = yield* tmpdirScoped({ git: true, config: predictCfg(llm.url) })
    yield* llm.hang

    // Instance A installs the status subscription first.
    const chatA = yield* provideInstance(dirA)(sessions.create({ title: "First instance" }))
    yield* provideInstance(dirA)(prompt.cancel(chatA.id))

    const chatB = yield* provideInstance(dirB)(sessions.create({ title: "Second instance" }))
    yield* provideInstance(dirB)(seedPredictHistory(sessions, chatB.id))

    // Keep predict, status.set and join under one instance context so the
    // forked fiber's parent stays alive for the whole prediction.
    const result = yield* provideInstance(dirB)(
      Effect.gen(function* () {
        const prediction = yield* prompt.predict({ sessionID: chatB.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)
        yield* status.set(chatB.id, { type: "busy" })
        return yield* Fiber.join(prediction)
      }),
    )
    expect(result).toBe("")
  }),
  10_000,
)

predictIt.live("shell start aborts an in-flight predict", () =>
  provideTmpdirServer(
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLMServer
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const config = yield* Config.Service
        yield* config.get()

        yield* llm.hang
        const chat = yield* sessions.create({ title: "Predict shell target" })
        yield* seedPredictHistory(sessions, chat.id)

        const prediction = yield* prompt.predict({ sessionID: chat.id }).pipe(Effect.forkChild)
        yield* llm.wait(1)

        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          model: ref,
          command: "echo shell",
        })
        expect(result.info.role).toBe("assistant")
        expect(yield* Fiber.join(prediction)).toBe("")
      }),
    { git: true, config: predictCfg },
  ),
  10_000,
)
