/**
 * Instrumentation for the deferred summary/diff pipeline (#972 P1):
 * one coalesced summarize per turn, at most one full-session diff computation,
 * no diff work on absent/equal boundaries, change-only events/storage writes,
 * and correct lazy backfill on cold diff reads.
 */
import { beforeEach, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import fs from "fs/promises"
import path from "path"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Bus } from "@/bus"
import { LLM } from "../../src/session/llm"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import { Session } from "@/session/session"
import { Storage } from "@/storage/storage"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { SessionEvent } from "../../src/v2/session-event"
import { Server } from "@/server/server"
import { SessionPaths } from "@/server/routes/instance/httpapi/groups/session"
import * as Log from "@opencode-ai/core/util/log"
import { provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { reply, TestLLMServer } from "../lib/llm-server"
import { appLayer } from "../lib/app-layer"

void Log.init({ print: false })

type Counters = {
  gitCmds: string[]
  diffEvents: number
}

const makeCounters = (): Counters => ({ gitCmds: [], diffEvents: 0 })

function countingSpawner(count: Counters) {
  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      return ChildProcessSpawner.make(
        Effect.fnUntraced(function* (command) {
          const std = ChildProcess.isStandardCommand(command) ? command : undefined
          if (std?.command === "git") count.gitCmds.push(std.args.join(" "))
          return yield* real.spawn(command)
        }),
      )
    }),
  ).pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))
}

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

const count = makeCounters()
const it = testEffect(
  appLayer({
    llm: LLM.defaultLayer,
    summary: SessionSummary.defaultLayer,
    spawner: countingSpawner(count),
    extra: [TestLLMServer.layer, SessionSummary.defaultLayer, Storage.defaultLayer],
    provideSummary: false,
  }),
)

beforeEach(() => {
  count.gitCmds.length = 0
  count.diffEvents = 0
})

it.live(
  "one summarize and one full-session diff for a multi-step file-changing turn",
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ dir, llm }) {
      yield* Effect.gen(function* () {
        // SyncEvent.run publishes through the global Bus runtime.
        const unsub = Bus.subscribe(SessionEvent.DiffUpdated.Sync, () => {
          count.diffEvents++
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        const summary = yield* SessionSummary.Service
        const chat = yield* sessions.create({
          title: "summary-coalesce",
          permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })

        const file = path.join(dir, "changed.txt")
        yield* llm.push(
          reply()
            .tool("bash", { command: `echo 'one' > ${file}` })
            .item(),
        )
        yield* llm.push(
          reply()
            .tool("bash", { command: `echo 'two' >> ${file}` })
            .item(),
        )
        yield* llm.text("done")

        yield* prompt.prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [{ type: "text", text: "change the file twice" }],
        })

        // summarize forks its coalesced worker; wait for the commit.
        for (let i = 0; i < 50 && count.diffEvents === 0; i++) {
          yield* Effect.sleep("50 millis")
        }

        const stats = yield* summary.stats()
        expect(stats.calls).toBe(1)
        expect(stats.commits).toBe(1)
        expect(new Set(stats.diffPairs).size).toBeLessThanOrEqual(1)
        expect(count.diffEvents).toBe(1)
        // One full-session diff: one --name-status, one --numstat, one cat-file batch.
        expect(count.gitCmds.filter((cmd) => cmd.includes("cat-file --batch")).length).toBeLessThanOrEqual(1)
        expect(count.gitCmds.filter((cmd) => cmd.includes("--name-status")).length).toBeLessThanOrEqual(1)

        const diffs = yield* summary.diff({ sessionID: chat.id })
        expect(diffs.length).toBe(1)
        expect(diffs[0]?.file).toContain("changed.txt")
        expect(diffs[0]?.additions).toBe(2)

        const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
        const user = msgs.find((m) => m.info.role === "user")
        expect(user?.info.role).toBe("user")
        if (user?.info.role === "user") {
          expect(user.info.summary?.diffs?.length).toBeGreaterThan(0)
        }
      })
    }),
    { git: true, config: providerCfg },
  ),
  30_000,
)

it.live(
  "no diff work on absent boundaries, and no duplicate events/storage writes",
  provideTmpdirServer(
    Effect.fnUntraced(function* () {
      yield* Effect.gen(function* () {
        const unsub = Bus.subscribe(SessionEvent.DiffUpdated.Sync, () => {
          count.diffEvents++
        })
        yield* Effect.addFinalizer(() => Effect.sync(unsub))

        const sessions = yield* Session.Service
        const summary = yield* SessionSummary.Service
        const storage = yield* Storage.Service
        const chat = yield* sessions.create({ title: "no-boundaries" })
        const user = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          sessionID: chat.id,
          role: "user",
          agent: "build",
          model: { providerID: "test" as never, modelID: "test-model" as never },
          time: { created: Date.now() },
        })

        yield* summary.summarize({ sessionID: chat.id, messageID: user.id })
        for (let i = 0; i < 50 && count.diffEvents === 0; i++) {
          yield* Effect.sleep("50 millis")
        }
        expect(count.diffEvents).toBe(1)
        expect((yield* summary.stats()).diffPairs).toHaveLength(0)
        expect(count.gitCmds.filter((cmd) => cmd.includes("--name-status")).length).toBe(0)
        expect(yield* storage.read<unknown>(["session_diff", chat.id])).toEqual([])

        // Repeating with unchanged boundaries emits/writes nothing.
        yield* summary.summarize({ sessionID: chat.id, messageID: user.id })
        yield* Effect.sleep("150 millis")
        expect(count.diffEvents).toBe(1)
        expect((yield* summary.stats()).calls).toBe(2)
        expect((yield* summary.stats()).commits).toBe(1)
      })
    }),
    { git: true, config: providerCfg },
  ),
  30_000,
)

it.live(
  "cold V1 and V2 diff routes compute and persist the correct diff",
  provideTmpdirServer(
    Effect.fnUntraced(function* ({ dir }) {
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const snapshot = yield* Snapshot.Service
        const storage = yield* Storage.Service
        const chat = yield* sessions.create({ title: "cold-diff" })
        const user = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          sessionID: chat.id,
          role: "user",
          agent: "build",
          model: { providerID: "test" as never, modelID: "test-model" as never },
          time: { created: Date.now() },
        })
        const assistant = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          sessionID: chat.id,
          role: "assistant",
          parentID: user.id,
          mode: "build",
          agent: "build",
          path: { cwd: dir, root: dir },
          cost: 0,
          tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: "test-model" as never,
          providerID: "test" as never,
          time: { created: Date.now() },
        })

        const before = yield* snapshot.track()
        yield* Effect.promise(() => fs.writeFile(path.join(dir, "lazy.txt"), "line1\nline2\n"))
        const after = yield* snapshot.track()
        expect(before).toBeTruthy()
        expect(after).toBeTruthy()
        expect(before).not.toBe(after)

        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: assistant.id,
          sessionID: chat.id,
          type: "step-start",
          snapshot: before,
        })
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: assistant.id,
          sessionID: chat.id,
          type: "step-finish",
          reason: "stop",
          snapshot: after,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })

        const headers = { "x-opencode-directory": dir }
        for (const url of [SessionPaths.diff.replace(":sessionID", chat.id), `/api/session/${chat.id}/diff`]) {
          const response = yield* Effect.promise(() => Promise.resolve(Server.Default().app.request(url, { headers })))
          expect(response.status).toBe(200)
          const body = (yield* Effect.promise(() => response.json())) as Array<{
            file?: string
            additions: number
          }>
          expect(body.length).toBe(1)
          expect(body[0]?.file).toContain("lazy.txt")
          expect(body[0]?.additions).toBe(2)
        }
        const persisted = yield* storage.read<unknown>(["session_diff", chat.id])
        expect(Array.isArray(persisted)).toBe(true)
        expect(persisted).toHaveLength(1)
      })
    }),
    { git: true, config: providerCfg },
  ),
  30_000,
)
