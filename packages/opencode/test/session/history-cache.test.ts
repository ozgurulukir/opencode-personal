import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { eq } from "drizzle-orm"
import { MockLanguageModelV3 } from "ai/test"
import { Config } from "../../src/config/config"
import { Agent } from "../../src/agent/agent"
import { Provider } from "../../src/provider/provider"
import { InstanceState } from "../../src/effect/instance-state"
import { disposeInstance } from "../../src/effect/instance-registry"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionHistory } from "../../src/session/history"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { Session } from "../../src/session/session"
import { SessionStatus } from "../../src/session/status"
import { MessageTable, PartTable, SessionHistoryChangeTable, SessionTable } from "../../src/session/session.sql"
import { ProviderID } from "../../src/provider/schema"
import { SyncEvent } from "../../src/sync"
import { Database } from "../../src/storage/db"
import { predict, type PredictDeps } from "../../src/session/loop/predict"
import { loopMessages, model } from "../fixture/loop"
import { provideInstance } from "../fixture/fixture"
import { appLayer } from "../lib/app-layer"
import { testEffect } from "../lib/effect"

// Queue-stub LLM shared by loop/compaction tests; reset() at the start of each
// test keeps the queue isolated. All persistence uses the real SQLite schema.
const queue: Stream.Stream<LLM.Event, unknown>[] = []
let llmCalls = 0
const llm = {
  get calls() {
    return llmCalls
  },
  reset() {
    queue.length = 0
    llmCalls = 0
  },
  push(s: Stream.Stream<LLM.Event, unknown>) {
    queue.push(s)
  },
  layer: Layer.succeed(
    LLM.Service,
    LLM.Service.of({
      stream: () => {
        llmCalls++
        return (queue.shift() ?? Stream.empty).pipe(Stream.mapEffect((event) => Effect.succeed(event)))
      },
    }),
  ),
}

const it = testEffect(appLayer({ llm: llm.layer, extra: [SessionRevert.defaultLayer] }))

const testCfg = {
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
          limit: { context: 100_000, output: 10_000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
    },
  },
  experimental: { predict_next_prompt: true },
}

const usage = {
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
  inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
}

function replyText(text: string): Stream.Stream<LLM.Event, unknown> {
  return Stream.make(
    { type: "start" } satisfies LLM.Event,
    { type: "text-start", id: "txt-0" } satisfies LLM.Event,
    { type: "text-delta", id: "txt-0", delta: text, text } as LLM.Event,
    { type: "text-end", id: "txt-0" } satisfies LLM.Event,
    {
      type: "finish-step",
      finishReason: "stop",
      rawFinishReason: "stop",
      response: { id: "res", modelId: "test-model", timestamp: new Date() },
      providerMetadata: undefined,
      usage,
    } satisfies LLM.Event,
    {
      type: "finish",
      finishReason: "stop",
      rawFinishReason: "stop",
      totalUsage: usage,
    } satisfies LLM.Event,
  )
}

function replyToolCall(toolName: string, input: object, toolCallId = "call-1"): Stream.Stream<LLM.Event, unknown> {
  return Stream.make(
    { type: "start" } satisfies LLM.Event,
    { type: "tool-input-start", id: toolCallId, toolName } satisfies LLM.Event,
    { type: "tool-call", toolCallId, toolName, input } satisfies LLM.Event,
    {
      type: "finish-step",
      finishReason: "tool-calls",
      rawFinishReason: "tool_calls",
      response: { id: "res", modelId: "test-model", timestamp: new Date() },
      providerMetadata: undefined,
      usage,
    } satisfies LLM.Event,
    {
      type: "finish",
      finishReason: "tool-calls",
      rawFinishReason: "tool_calls",
      totalUsage: usage,
    } satisfies LLM.Event,
  )
}

const ALLOW_ALL = [{ permission: "*" as const, pattern: "*", action: "allow" as const }]

function seedMessage(
  sessions: Session.Interface,
  msg: MessageV2.WithParts,
): Effect.Effect<MessageV2.WithParts> {
  return Effect.gen(function* () {
    yield* sessions.updateMessage(msg.info)
    for (const part of msg.parts) yield* sessions.updatePart(part)
    return msg
  })
}

function changeRows(sessionID: SessionID) {
  return Database.use((db) =>
    db
      .select({ revision: SessionHistoryChangeTable.revision })
      .from(SessionHistoryChangeTable)
      .where(eq(SessionHistoryChangeTable.session_id, sessionID))
      .all().length,
  )
}

function insertRaw(db: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never, msg: MessageV2.WithParts) {
  const { id, sessionID, ...info } = msg.info
  db.insert(MessageTable)
    .values({ id, session_id: sessionID, time_created: info.time.created, data: info })
    .run()
  for (const part of msg.parts) {
    const { id: pid, messageID, sessionID: sid, ...data } = part
    db.insert(PartTable)
      .values({ id: pid, message_id: messageID, session_id: sid, time_created: 1, data })
      .run()
  }
}

describe("session.history cache", () => {
  it.instance("repeated reads and prompts do not re-hydrate unchanged history", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const seeded = Array.from({ length: 4 }, () => {
        const user = userMessage([])
        return { ...user, parts: [textPart(user.info.id, "hello"), textPart(user.info.id, "world")] }
      })
      for (const msg of seeded) yield* seedMessage(sessions, msg)

      const first = yield* history.read(info.id)
      expect(first).toHaveLength(4)
      expect(first.map((m) => m.info.id)).toEqual(seeded.map((m) => m.info.id))
      const afterLoad = yield* history.stats()
      expect(afterLoad.misses).toBe(1)
      expect(afterLoad.messagesHydrated).toBe(4)
      expect(afterLoad.partsHydrated).toBe(8)

      const second = yield* history.read(info.id)
      expect(second).toEqual(first)
      const viaSession = yield* sessions.messages({ sessionID: info.id })
      expect(viaSession).toEqual(Array.from(first))
      const found = yield* sessions.findMessage(info.id, (m) => m.info.id === seeded[2]!.info.id)
      expect(found._tag).toBe("Some")
      const compacted = yield* history.compacted(info.id)
      expect(Array.from(compacted)).toEqual(Array.from(first))
      const again = yield* history.compacted(info.id)
      expect(again).toBe(compacted)

      const afterHits = yield* history.stats()
      expect(afterHits.messagesHydrated).toBe(afterLoad.messagesHydrated)
      expect(afterHits.partsHydrated).toBe(afterLoad.partsHydrated)
      expect(afterHits.hits).toBeGreaterThanOrEqual(5)
      expect(yield* history.revision(info.id)).toBeGreaterThan(0)
    }),
  )

  it.instance("part updates, batches, removals and message-info updates invalidate immediately", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, assistantMessage, textPart } = loopMessages(info.id)
      const user = userMessage([])
      const partA = textPart(user.info.id, "a")
      const partB = textPart(user.info.id, "b")
      yield* seedMessage(sessions, { ...user, parts: [partA, partB] })
      const assistant = assistantMessage({ parentID: user.info.id })
      yield* seedMessage(sessions, { ...assistant, parts: [textPart(assistant.info.id, "reply")] })

      yield* history.read(info.id)
      const base = yield* history.stats()
      const rev0 = yield* history.revision(info.id)

      // Two rapid updates (same millisecond is possible; revision is not a timestamp).
      yield* sessions.updatePart({ ...partA, text: "a1" })
      yield* sessions.updatePart({ ...partA, text: "a2" })
      let msgs = yield* history.read(info.id)
      expect(msgs[0]!.parts.find((p) => p.id === partA.id)).toMatchObject({ text: "a2" })
      expect(yield* history.revision(info.id)).toBe(rev0 + 2)
      let stats = yield* history.stats()
      expect(stats.messagesHydrated).toBe(base.messagesHydrated)
      expect(stats.partsHydrated).toBe(base.partsHydrated + 2)

      // Batch part update patches each row without a full reload.
      yield* sessions.updateParts([{ ...partA, text: "a3" }, { ...partB, text: "b3" }])
      msgs = yield* history.read(info.id)
      expect(msgs[0]!.parts.find((p) => p.id === partA.id)).toMatchObject({ text: "a3" })
      expect(msgs[0]!.parts.find((p) => p.id === partB.id)).toMatchObject({ text: "b3" })
      stats = yield* history.stats()
      expect(stats.misses).toBe(base.misses)
      expect(stats.partsHydrated).toBe(base.partsHydrated + 4)

      // Message-info update keeps its parts.
      const assistantInfo = { ...assistant.info, finish: "stop" as const }
      yield* sessions.updateMessage(assistantInfo)
      msgs = yield* history.read(info.id)
      expect(msgs[1]!.info).toMatchObject({ finish: "stop" })
      expect(msgs[1]!.parts).toHaveLength(1)

      // Part removal.
      yield* sessions.removePart({ sessionID: info.id, messageID: user.info.id, partID: partB.id })
      msgs = yield* history.read(info.id)
      expect(msgs[0]!.parts.map((p) => p.id)).toEqual([partA.id])
    }),
  )

  it.instance("message removal and direct SyncEvent revert cleanup stay consistent", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const sync = yield* SyncEvent.Service
      const revert = yield* SessionRevert.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const msgs = Array.from({ length: 3 }, () => {
        const u = userMessage([])
        return { ...u, parts: [textPart(u.info.id, "text")] }
      })
      for (const msg of msgs) yield* seedMessage(sessions, msg)
      yield* history.read(info.id)

      // Direct SyncEvent removal (bypasses Session.removeMessage, as revert.cleanup does).
      yield* sync.run(MessageV2.Event.Removed, { sessionID: info.id, messageID: msgs[2]!.info.id })
      let cached = yield* history.read(info.id)
      expect(cached.map((m) => m.info.id)).toEqual([msgs[0]!.info.id, msgs[1]!.info.id])
      expect(MessageV2.filterCompacted(MessageV2.stream(info.id))).toEqual(Array.from(cached))

      // Real revert.cleanup with partID trimming.
      yield* sessions.setRevert({
        sessionID: info.id,
        revert: { messageID: msgs[1]!.info.id, partID: msgs[1]!.parts[0]!.id },
        summary: { additions: 0, deletions: 0, files: 0 },
      })
      yield* revert.cleanup(yield* sessions.get(info.id))
      cached = yield* history.read(info.id)
      expect(cached.map((m) => m.info.id)).toEqual([msgs[0]!.info.id, msgs[1]!.info.id])
      expect(cached[1]!.parts).toHaveLength(0)
      expect(yield* history.compacted(info.id)).toEqual(MessageV2.filterCompacted(MessageV2.stream(info.id)))
    }),
  )

  it.instance("cached compacted view tracks tail_start_id, summary finish and error", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, assistantMessage, textPart } = loopMessages(info.id)
      const oldUser = userMessage([textPart(MessageID.ascending(), "old")])
      const compactionUser = userMessage([])
      const compactionPart: MessageV2.CompactionPart = {
        id: PartID.ascending(),
        sessionID: info.id,
        messageID: compactionUser.info.id,
        type: "compaction",
        auto: false,
      }
      const summary = assistantMessage({ parentID: compactionUser.info.id })
      const summaryInfo: MessageV2.Assistant = {
        ...(summary.info as MessageV2.Assistant),
        summary: true,
        finish: "stop",
      }
      const tailUser = userMessage([])
      yield* seedMessage(sessions, oldUser)
      yield* seedMessage(sessions, { ...compactionUser, parts: [compactionPart] })
      yield* seedMessage(sessions, { ...summary, info: summaryInfo, parts: [textPart(summary.info.id, "summary")] })
      yield* seedMessage(sessions, { ...tailUser, parts: [textPart(tailUser.info.id, "tail")] })

      const uncached = () => MessageV2.filterCompacted(MessageV2.stream(info.id))
      const view = yield* history.compacted(info.id)
      expect(view).toEqual(uncached())
      expect(view.map((m) => m.info.id)).toEqual([
        compactionUser.info.id,
        summary.info.id,
        tailUser.info.id,
      ])

      // Updating tail_start_id changes the early-stop boundary.
      yield* sessions.updatePart({ ...compactionPart, tail_start_id: tailUser.info.id })
      const afterTail = yield* history.compacted(info.id)
      expect(afterTail).toEqual(uncached())
      expect(afterTail.map((m) => m.info.id)).toEqual([
        oldUser.info.id,
        compactionUser.info.id,
        summary.info.id,
        tailUser.info.id,
      ])

      // Summary error invalidates the completed-compaction gate.
      yield* sessions.updateMessage({
        ...summaryInfo,
        error: new MessageV2.AuthError({ providerID: ProviderID.make("test"), message: "bad" }),
      })
      const afterError = yield* history.compacted(info.id)
      expect(afterError).toEqual(uncached())
    }),
  )

  it.instance("prune writes are reflected in cached parts and toModelMessagesEffect", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const compaction = yield* SessionCompaction.Service
      const info = yield* sessions.create()
      const { userMessage, assistantMessage } = loopMessages(info.id)
      // Seed 4 tail turns so the oldest tool part is eligible for pruning.
      for (let i = 0; i < 4; i++) {
        const u = userMessage([])
        yield* seedMessage(sessions, { ...u, parts: [{ id: PartID.ascending(), sessionID: info.id, messageID: u.info.id, type: "text", text: `u${i}` }] })
        const a = assistantMessage({ parentID: u.info.id })
        const tool: MessageV2.ToolPart = {
          id: PartID.ascending(),
          sessionID: info.id,
          messageID: a.info.id,
          type: "tool",
          tool: "bash",
          callID: `call-${i}`,
          state: {
            status: "completed",
            input: { command: "echo" },
            output: "x".repeat(200_000),
            title: "echo",
            metadata: {},
            time: { start: 1, end: 2 },
          },
        }
        yield* seedMessage(sessions, {
          ...a,
          info: { ...(a.info as MessageV2.Assistant), finish: "stop" },
          parts: [tool],
        })
      }
      yield* history.read(info.id)
      const before = yield* history.stats()

      const pruned = yield* compaction.prune({ sessionID: info.id })
      expect(pruned).toBeGreaterThan(0)
      const msgs = yield* history.read(info.id)
      const prunedParts = msgs
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "tool" && p.state.status === "completed" && p.state.time.compacted)
      expect(prunedParts.length).toBeGreaterThan(0)
      const afterPrune = yield* history.stats()
      expect(afterPrune.misses).toBe(before.misses)
      expect(afterPrune.messagesHydrated).toBe(before.messagesHydrated)
      expect(afterPrune.partsHydrated).toBe(before.partsHydrated + prunedParts.length)

      const providerModel = model()
      const converted = yield* MessageV2.toModelMessagesEffect(Array.from(msgs), providerModel)
      expect(JSON.stringify(converted)).toContain("[Old tool result content cleared]")
      expect(yield* compaction.prune({ sessionID: info.id })).toBe(0)
    }),
  )

  it.instance("predict and runLoop share one decode including a tool-call iteration", () =>
    Effect.gen(function* () {
      llm.reset()
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const config = yield* Config.Service
      const agents = yield* Agent.Service
      const status = yield* SessionStatus.Service
      const info = yield* sessions.create({ permission: ALLOW_ALL })

      // Seed a prior user/assistant turn so predict has context.
      const { userMessage, assistantMessage, textPart } = loopMessages(info.id)
      const prev = userMessage([])
      yield* seedMessage(sessions, { ...prev, parts: [textPart(prev.info.id, "earlier question")] })
      const prevAssistant = assistantMessage({ parentID: prev.info.id })
      yield* seedMessage(sessions, {
        ...prevAssistant,
        info: { ...(prevAssistant.info as MessageV2.Assistant), finish: "stop" },
        parts: [textPart(prevAssistant.info.id, "earlier answer")],
      })
      yield* history.read(info.id)
      const beforePrompt = yield* history.stats()

      llm.push(replyToolCall("_history_unknown_tool", {}))
      llm.push(replyText("final answer"))
      yield* prompt.prompt({
        sessionID: info.id,
        agent: "build",
        parts: [{ type: "text", text: "do a tool then finish" }],
      })
      expect(llm.calls).toBe(2)

      const afterPrompt = yield* history.stats()
      // No full reload during the multi-step prompt: only incremental row patches.
      expect(afterPrompt.misses).toBe(beforePrompt.misses)
      expect(afterPrompt.messagesHydrated).toBeGreaterThan(beforePrompt.messagesHydrated)

      const predictor = new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "t" })
              controller.enqueue({ type: "text-delta", id: "t", delta: "suggested follow-up" })
              controller.enqueue({ type: "text-end", id: "t" })
              controller.enqueue({ type: "finish", usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, finishReason: { unified: "stop", raw: "stop" } })
              controller.close()
            },
          }),
        }),
      })
      const deps: PredictDeps = {
        config,
        history,
        agents,
        provider: {
          getModel: () => Effect.succeed(model()),
          getSmallModel: () => Effect.succeed(model()),
          getLanguage: () => Effect.succeed(predictor),
        } as unknown as Provider.Interface,
        status,
      }
      expect(yield* predict(deps, { sessionID: info.id })).toBe("suggested follow-up")
      const afterPredict = yield* history.stats()
      expect(afterPredict.messagesHydrated).toBe(afterPrompt.messagesHydrated)
      expect(afterPredict.partsHydrated).toBe(afterPrompt.partsHydrated)
      expect(afterPredict.misses).toBe(afterPrompt.misses)
    }),
    { config: testCfg },
  )

  it.instance("out-of-band SQL inserts, updates and deletes advance revision", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const user = userMessage([])
      yield* seedMessage(sessions, { ...user, parts: [textPart(user.info.id, "initial")] })
      yield* history.read(info.id)
      const rev0 = yield* history.revision(info.id)

      const outsider = userMessage([])
      const outsiderPart = textPart(outsider.info.id, "external")
      Database.use((db) => {
        const { id, sessionID, ...rest } = outsider.info
        db.insert(MessageTable)
          .values({ id, session_id: sessionID, time_created: rest.time.created, data: rest })
          .run()
        const { id: pid, messageID, sessionID: sid, ...pRest } = outsiderPart
        db.insert(PartTable)
          .values({ id: pid, message_id: messageID, session_id: sid, time_created: 1, data: pRest })
          .run()
      })
      expect(yield* history.revision(info.id)).toBe(rev0 + 2)
      let msgs = yield* history.read(info.id)
      expect(msgs.map((m) => m.info.id)).toEqual([user.info.id, outsider.info.id])
      expect(msgs[1]!.parts[0]).toMatchObject({ text: "external" })

      // Out-of-band delete of a part and a message.
      Database.use((db) => {
        db.delete(PartTable).where(eq(PartTable.id, outsiderPart.id)).run()
        db.delete(MessageTable).where(eq(MessageTable.id, outsider.info.id)).run()
      })
      msgs = yield* history.read(info.id)
      expect(msgs.map((m) => m.info.id)).toEqual([user.info.id])
      expect(msgs[0]!.parts).toHaveLength(1)
      expect(yield* history.revision(info.id)).toBeGreaterThan(rev0 + 2)
    }),
  )

  it.instance("cached snapshots cannot be corrupted by callers or plugins", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const user = userMessage([])
      yield* seedMessage(sessions, { ...user, parts: [textPart(user.info.id, "original")] })
      const first = yield* history.read(info.id)
      const before = yield* history.stats()

      // Direct in-place mutation of a cached part is rejected.
      expect(() => {
        ;(first[0]!.parts[0] as MessageV2.TextPart).text = "corrupted"
      }).toThrow()
      // A plugin-style clone-and-mutate cannot affect cached state either.
      const transformed = structuredClone(first)
      transformed[0]!.parts.push(textPart(user.info.id, "injected"))
      const second = yield* history.read(info.id)
      expect(second[0]!.parts).toHaveLength(1)
      expect(second[0]!.parts[0]).toMatchObject({ text: "original" })
      expect((yield* history.stats()).messagesHydrated).toBe(before.messagesHydrated)
      expect((yield* history.stats()).partsHydrated).toBe(before.partsHydrated)
    }),
  )

  it.instance("LRU bound and instance disposal release entries", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const ctx = yield* InstanceState.context
      for (let i = 0; i < 20; i++) {
        const info = yield* sessions.create({ title: `lru-${i}` })
        const { userMessage, textPart } = loopMessages(info.id)
        const u = userMessage([])
        yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, `msg-${i}`)] })
        yield* history.read(info.id)
      }
      expect((yield* history.stats()).entries).toBeLessThanOrEqual(16)
      expect((yield* history.stats()).entries).toBeGreaterThan(0)

      yield* Effect.promise(() => disposeInstance(ctx.directory))
      expect((yield* history.stats()).entries).toBe(0)
    }),
  )

  it.live("two instances do not share cached entries", () =>
    Effect.gen(function* () {
      const run = (dir: string) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const history = yield* SessionHistory.Service
          const info = yield* sessions.create()
          const { userMessage, textPart } = loopMessages(info.id)
          const u = userMessage([])
          yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, "local")] })
          yield* history.read(info.id)
          return { sessionID: info.id, stats: yield* history.stats() }
        }).pipe(provideInstance(dir))

      const a = yield* run("/tmp/opencode-history-instance-a")
      const b = yield* run("/tmp/opencode-history-instance-b")
      expect(a.stats.entries).toBe(1)
      expect(b.stats.entries).toBe(1)
      expect(a.sessionID).not.toBe(b.sessionID)
    }),
  )

  it.instance("single-message get serves compaction summary lookup with zero hydration", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, assistantMessage, textPart } = loopMessages(info.id)
      const u = userMessage([])
      yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, "hi")] })
      const a = assistantMessage({ parentID: u.info.id })
      yield* seedMessage(sessions, { ...a, parts: [textPart(a.info.id, "summary text")] })
      yield* history.read(info.id)
      const before = yield* history.stats()

      const found = yield* history.get({ sessionID: info.id, messageID: a.info.id })
      expect(found?.parts[0]).toMatchObject({ text: "summary text" })
      const missing = yield* history.get({ sessionID: info.id, messageID: MessageID.ascending() })
      expect(missing).toBeUndefined()
      const after = yield* history.stats()
      expect(after.messagesHydrated).toBe(before.messagesHydrated)
      expect(after.partsHydrated).toBe(before.partsHydrated)
    }),
  )

  it.instance("compaction summary lookup does not trigger a full history reload", () =>
    Effect.gen(function* () {
      llm.reset()
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const compaction = yield* SessionCompaction.Service
      const info = yield* sessions.create({ permission: ALLOW_ALL })
      const { userMessage, textPart } = loopMessages(info.id)
      const u = userMessage([])
      yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, "hello")] })
      const compactionUser = userMessage([])
      const compactionPart: MessageV2.CompactionPart = {
        id: PartID.ascending(),
        sessionID: info.id,
        messageID: compactionUser.info.id,
        type: "compaction",
        auto: false,
      }
      yield* seedMessage(sessions, { ...compactionUser, parts: [compactionPart] })
      const msgs = yield* history.compacted(info.id)
      const before = yield* history.stats()

      llm.push(replyText("the compacted summary"))
      yield* compaction.process({
        parentID: compactionUser.info.id,
        messages: Array.from(msgs),
        sessionID: info.id,
        auto: false,
      })

      const after = yield* history.stats()
      expect(after.misses).toBe(before.misses)
      const updated = yield* history.read(info.id)
      expect(updated.some((m) => m.info.role === "assistant" && m.info.summary)).toBe(true)
    }),
    { config: testCfg },
  )

  it.instance("cold load reads the revision before streaming so a mid-stream commit cannot poison the cache", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const first = userMessage([])
      yield* seedMessage(sessions, { ...first, parts: [textPart(first.info.id, "first")] })

      // A TEMP VIEW records the order of reads on session_revision vs message.
      // Reading the revision before streaming keeps entry.revision a lower
      // bound when a write commits between the two queries.
      const reads: string[] = []
      yield* Effect.sync(
        InstanceState.bind(() => {
          const client = Database.Client().$client
          const fn = "opencode_history_probe"
          client.function(fn, (table: string) => {
            reads.push(table)
            return 1
          })
          client.exec(`CREATE TEMP VIEW "session_revision" AS SELECT * FROM "main"."session_revision" WHERE ${fn}('revision') = 1`)
          client.exec(`CREATE TEMP VIEW "message" AS SELECT * FROM "main"."message" WHERE ${fn}('message') = 1`)
          try {
            Effect.runSync(history.read(info.id))
          } finally {
            client.exec("DROP VIEW IF EXISTS temp.session_revision")
            client.exec("DROP VIEW IF EXISTS temp.message")
          }
        }),
      )
      expect(reads[0]).toBe("revision")
      expect(reads).toContain("message")
      expect(reads.indexOf("revision")).toBeLessThan(reads.indexOf("message"))
    }),
  )

  it.instance("cold loads and evictions prune consumed change rows", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      for (let i = 0; i < 20; i++) {
        const u = userMessage([])
        yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, `m${i}`)] })
        yield* history.invalidate(info.id)
        yield* history.read(info.id)
        expect(changeRows(info.id)).toBe(0)
      }
      const stats = yield* history.stats()
      expect(stats.misses).toBe(20)
      expect(stats.messagesHydrated).toBe(210)
    }),
  )

  it.instance("change log retention is bounded and stale revisions fall back to full reload", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const first = userMessage([])
      yield* seedMessage(sessions, { ...first, parts: [textPart(first.info.id, "first")] })
      yield* history.read(info.id)

      // 600 out-of-band writes with no reads (a write-only peer).
      yield* Effect.sync(() =>
        Database.use((db) => {
          for (let i = 0; i < 600; i++) {
            const u = userMessage([])
            insertRaw(db, { ...u, parts: [] })
          }
        }),
      )
      expect(changeRows(info.id)).toBeLessThanOrEqual(500)

      const before = yield* history.stats()
      const msgs = yield* history.read(info.id)
      expect(msgs).toHaveLength(601)
      const after = yield* history.stats()
      expect(after.misses).toBe(before.misses + 1)
      expect(after.messagesHydrated).toBe(before.messagesHydrated + 601)
      expect(changeRows(info.id)).toBe(0)
    }),
  )

  it.instance("cold predict hydrates only a bounded tail", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const config = yield* Config.Service
      const agents = yield* Agent.Service
      const status = yield* SessionStatus.Service
      const info = yield* sessions.create()
      const { userMessage, assistantMessage, textPart } = loopMessages(info.id)
      yield* Effect.sync(() =>
        Database.use((db) => {
          for (let i = 0; i < 300; i++) {
            const a = assistantMessage()
            insertRaw(db, { ...a, parts: [] })
          }
          const u = userMessage([])
          insertRaw(db, { ...u, parts: [textPart(u.info.id, "latest question")] })
          const a = assistantMessage({ parentID: u.info.id })
          if (a.info.role !== "assistant") throw new Error("expected assistant message")
          insertRaw(db, {
            ...a,
            info: { ...a.info, finish: "stop" },
            parts: [textPart(a.info.id, "latest answer")],
          })
        }),
      )
      const predictor = new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: "t" })
              controller.enqueue({ type: "text-delta", id: "t", delta: "suggested follow-up" })
              controller.enqueue({ type: "text-end", id: "t" })
              controller.enqueue({
                type: "finish",
                usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
                finishReason: { unified: "stop", raw: "stop" },
              })
              controller.close()
            },
          }),
        }),
      })
      const deps: PredictDeps = {
        config,
        history,
        agents,
        provider: {
          getModel: () => Effect.succeed(model()),
          getSmallModel: () => Effect.succeed(model()),
          getLanguage: () => Effect.succeed(predictor),
        } as unknown as Provider.Interface,
        status,
      }
      expect(yield* predict(deps, { sessionID: info.id })).toBe("suggested follow-up")
      const cold = yield* history.stats()
      expect(cold.messagesHydrated).toBe(200)
      expect(cold.misses).toBe(1)

      // A later full read extends the partial tail, and predict reuses it.
      expect(yield* history.read(info.id)).toHaveLength(302)
      const full = yield* history.stats()
      expect(full.messagesHydrated).toBe(502)
      expect(yield* predict(deps, { sessionID: info.id })).toBe("suggested follow-up")
      const after = yield* history.stats()
      expect(after.messagesHydrated).toBe(full.messagesHydrated)
      expect(after.partsHydrated).toBe(full.partsHydrated)
      expect(after.misses).toBe(full.misses)
    }),
    { config: testCfg },
  )

  it.instance("out-of-band session deletion drops the cached entry and returns empty", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const history = yield* SessionHistory.Service
      const info = yield* sessions.create()
      const { userMessage, textPart } = loopMessages(info.id)
      const u = userMessage([])
      yield* seedMessage(sessions, { ...u, parts: [textPart(u.info.id, "hi")] })
      expect(yield* history.read(info.id)).toHaveLength(1)
      expect((yield* history.stats()).entries).toBe(1)

      Database.use((db) => db.delete(SessionTable).where(eq(SessionTable.id, info.id)).run())
      expect(yield* history.read(info.id)).toEqual([])
      expect(yield* history.compacted(info.id)).toEqual([])
      expect(yield* sessions.messages({ sessionID: info.id })).toEqual([])
      expect((yield* history.stats()).entries).toBe(0)
    }),
  )
})
