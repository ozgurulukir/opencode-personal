import { afterEach, describe, expect, mock, test } from "bun:test"
import { APICallError } from "ai"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import * as Stream from "effect/Stream"
import { Bus } from "../../src/bus"
import { Config } from "@/config/config"
import { Image } from "@/image/image"
import { Agent } from "../../src/agent/agent"
import { LLM } from "../../src/session/llm"
import { SessionCompaction } from "../../src/session/compaction"
import * as CompactionShared from "../../src/session/compaction.shared"
import * as ContextBudget from "@opencode-ai/sdk/v2/context-budget"
import * as CompactionTrigger from "../../src/session/compaction-trigger"
import * as TodoInfo from "../../src/session/todo"
import { Token } from "@/util/token"
import * as Log from "@opencode-ai/core/util/log"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { provideTmpdirInstance, TestInstance } from "../fixture/fixture"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { SessionV2 } from "../../src/v2/session"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Provider } from "@/provider/provider"
import * as SessionProcessorModule from "../../src/session/processor"
import { Snapshot } from "../../src/snapshot"
import { ProviderTest } from "../fake/provider"
import { testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { TestConfig } from "../fixture/config"
import { SyncEvent } from "@/sync"
import { Todo } from "../../src/session/todo"
import { SessionEvent } from "@/v2/session-event"

void Log.init({ print: false })

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
    stats: () => Effect.succeed({ calls: 0, commits: 0, diffPairs: [] }),
  }),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

afterEach(() => {
  mock.restore()
})

function createModel(opts: {
  context: number
  output: number
  input?: number
  cost?: Provider.Model["cost"]
  npm?: string
}): Provider.Model {
  return {
    id: "test-model",
    providerID: "test",
    name: "Test",
    limit: {
      context: opts.context,
      input: opts.input,
      output: opts.output,
    },
    cost: opts.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {
      toolcall: true,
      attachment: false,
      reasoning: false,
      temperature: true,
      input: { text: true, image: false, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    api: { npm: opts.npm ?? "@ai-sdk/anthropic" },
    options: {},
  } as Provider.Model
}

const wide = () => ProviderTest.fake({ model: createModel({ context: 100_000, output: 32_000 }) })

function createUserMessage(sessionID: SessionID, text: string, modelRef = ref) {
  return Effect.gen(function* () {
    const ssn = yield* SessionNs.Service
    const msg = yield* ssn.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: modelRef,
      time: { created: Date.now() },
    })
    yield* ssn.updatePart({
      id: PartID.ascending(),
      messageID: msg.id,
      sessionID,
      type: "text",
      text,
    })
    return msg
  })
}

function createAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string) {
  return SessionNs.Service.use((ssn) =>
    ssn.updateMessage({
      id: MessageID.ascending(),
      role: "assistant",
      sessionID,
      mode: "build",
      agent: "build",
      path: { cwd: root, root },
      cost: 0,
      tokens: {
        output: 0,
        input: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      modelID: ref.modelID,
      providerID: ref.providerID,
      parentID,
      time: { created: Date.now() },
      finish: "end_turn",
    }),
  )
}

function createSummaryAssistantMessage(sessionID: SessionID, parentID: MessageID, root: string, text: string) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID,
        mode: "compaction",
        agent: "compaction",
        path: { cwd: root, root },
        cost: 0,
        tokens: {
          output: 0,
          input: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        modelID: ref.modelID,
        providerID: ref.providerID,
        parentID,
        summary: true,
        time: { created: Date.now() },
        finish: "end_turn",
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "text",
        text,
      })
      return msg
    }),
  )
}

function createCompactionMarker(sessionID: SessionID) {
  return SessionNs.Service.use((ssn) =>
    Effect.gen(function* () {
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: ref,
        sessionID,
        agent: "build",
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: false,
      })
    }),
  )
}

function fake(
  input: Parameters<SessionProcessorModule.SessionProcessor.Interface["create"]>[0],
  result: "continue" | "compact",
) {
  const msg = input.assistantMessage
  return {
    get message() {
      return msg
    },
    updateToolCall: Effect.fn("TestSessionProcessor.updateToolCall")(() => Effect.succeed(undefined)),
    completeToolCall: Effect.fn("TestSessionProcessor.completeToolCall")(() => Effect.void),
    process: Effect.fn("TestSessionProcessor.process")(() => Effect.succeed(result)),
  } satisfies SessionProcessorModule.SessionProcessor.Handle
}

function layer(result: "continue" | "compact") {
  return Layer.succeed(
    SessionProcessorModule.SessionProcessor.Service,
    SessionProcessorModule.SessionProcessor.Service.of({
      create: Effect.fn("TestSessionProcessor.create")((input) => Effect.succeed(fake(input, result))),
    }),
  )
}

function cfg(compaction?: Config.Info["compaction"]) {
  const base = Config.Info.zod.parse({})
  return TestConfig.layer({
    get: () => Effect.succeed({ ...base, compaction }),
  })
}

const deps = Layer.mergeAll(
  wide().layer,
  layer("continue"),
  Agent.defaultLayer,
  Plugin.defaultLayer,
  Bus.layer,
  Config.defaultLayer,
  SyncEvent.defaultLayer,
  Todo.defaultLayer,
)

const env = Layer.mergeAll(
  SessionNs.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
  SessionCompaction.layer.pipe(Layer.provide(SessionNs.defaultLayer), Layer.provideMerge(deps)),
)

const it = testEffect(env)

const compactionEnv = Layer.mergeAll(SessionNs.defaultLayer, CrossSpawnSpawner.defaultLayer)
const itCompaction = testEffect(compactionEnv)

type CompactionProcessOptions = {
  result?: "continue" | "compact"
  llm?: Layer.Layer<LLM.Service>
  plugin?: Layer.Layer<Plugin.Service>
  provider?: ReturnType<typeof ProviderTest.fake>
  config?: Layer.Layer<Config.Service>
  sync?: Layer.Layer<SyncEvent.Service>
}

function withCompaction(options?: CompactionProcessOptions) {
  return Effect.provide(compactionProcessLayer(options))
}

function compactionProcessLayer(options?: CompactionProcessOptions) {
  const bus = Bus.layer
  const status = SessionStatus.layer.pipe(Layer.provide(bus))
  const processor = options?.llm
    ? SessionProcessorModule.SessionProcessor.layer.pipe(
        Layer.provide(summary),
        Layer.provide(Image.defaultLayer),
        Layer.provide(status),
      )
    : layer(options?.result ?? "continue")
  return Layer.mergeAll(SessionCompaction.layer.pipe(Layer.provide(processor)), processor, bus, status).pipe(
    Layer.provide(SessionNs.defaultLayer),
    Layer.provide((options?.provider ?? wide()).layer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(options?.llm ?? LLM.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(options?.plugin ?? Plugin.defaultLayer),
    Layer.provide(status),
    Layer.provide(bus),
    Layer.provide(options?.config ?? Config.defaultLayer),
    Layer.provide(options?.sync ?? SyncEvent.defaultLayer),
    Layer.provide(Todo.defaultLayer),
  )
}

function trackEnded(onEnded: (payload?: any) => void) {
  return Layer.mock(SyncEvent.Service)({
    run: (def, payload) =>
      Effect.sync(() => {
        if (def.type === SessionEvent.Compaction.Ended.Sync.type) {
          onEnded(payload)
        }
      }),
    replay: () => Effect.succeed("applied" as const),
    replayAll: () => Effect.succeed(undefined),
    remove: () => Effect.void,
  })
}

function createSummaryCompaction(sessionID: SessionID) {
  return SessionCompaction.use.create({ sessionID, agent: "build", model: ref, auto: false })
}

function readCompactionPart(sessionID: SessionID) {
  return SessionNs.Service.use((ssn) => ssn.messages({ sessionID })).pipe(
    Effect.map((messages) =>
      messages.at(-2)?.parts.find((item): item is MessageV2.CompactionPart => item.type === "compaction"),
    ),
  )
}

function llm() {
  const queue: Array<
    Stream.Stream<LLM.Event, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLM.Event, unknown>)
  > = []

  return {
    push(stream: Stream.Stream<LLM.Event, unknown> | ((input: LLM.StreamInput) => Stream.Stream<LLM.Event, unknown>)) {
      queue.push(stream)
    },
    layer: Layer.succeed(
      LLM.Service,
      LLM.Service.of({
        stream: (input) => {
          const item = queue.shift() ?? Stream.empty
          const stream = typeof item === "function" ? item(input) : item
          return stream.pipe(Stream.mapEffect((event) => Effect.succeed(event)))
        },
      }),
    ),
  }
}

function reply(
  text: string,
  capture?: (input: LLM.StreamInput) => void,
  finishReason: "stop" | "length" = "stop",
): (input: LLM.StreamInput) => Stream.Stream<LLM.Event, unknown> {
  return (input) => {
    capture?.(input)
    return Stream.make(
      { type: "start" } satisfies LLM.Event,
      ...(text
        ? ([
            { type: "text-start", id: "txt-0" } satisfies LLM.Event,
            { type: "text-delta", id: "txt-0", delta: text, text } as LLM.Event,
            { type: "text-end", id: "txt-0" } satisfies LLM.Event,
          ] as LLM.Event[])
        : []),
      {
        type: "finish-step",
        finishReason,
        rawFinishReason: finishReason,
        response: { id: "res", modelId: "test-model", timestamp: new Date() },
        providerMetadata: undefined,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: {
            noCacheTokens: undefined,
            cacheReadTokens: undefined,
            cacheWriteTokens: undefined,
          },
          outputTokenDetails: {
            textTokens: undefined,
            reasoningTokens: undefined,
          },
        },
      } satisfies LLM.Event,
      {
        type: "finish",
        finishReason,
        rawFinishReason: finishReason,
        totalUsage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: {
            noCacheTokens: undefined,
            cacheReadTokens: undefined,
            cacheWriteTokens: undefined,
          },
          outputTokenDetails: {
            textTokens: undefined,
            reasoningTokens: undefined,
          },
        },
      } satisfies LLM.Event,
    )
  }
}

function plugin(ready: Deferred.Deferred<void>) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.session.compacting") return Effect.succeed(output)
      return Effect.sync(() => Deferred.doneUnsafe(ready, Effect.void)).pipe(
        Effect.andThen(Effect.never),
        Effect.as(output),
      )
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

function autocontinue(enabled: boolean) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name !== "experimental.compaction.autocontinue") return Effect.succeed(output)
      return Effect.sync(() => {
        ;(output as { enabled: boolean }).enabled = enabled
        return output
      })
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

function throwingPlugin() {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, _input: Input, output: Output) => {
      if (name === "experimental.session.compacting") {
        return Effect.die(new Error("Plugin exploded"))
      }
      return Effect.succeed(output)
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

function compactingPlugin(capture: (input: { sessionID: string; previousSummary?: string }) => void) {
  return Layer.mock(Plugin.Service)({
    trigger: <Name extends string, Input, Output>(name: Name, input: Input, output: Output) => {
      if (name === "experimental.session.compacting") {
        capture(input as { sessionID: string; previousSummary?: string })
      }
      return Effect.succeed(output)
    },
    list: () => Effect.succeed([]),
    init: () => Effect.void,
  })
}

describe("session.compaction.create", () => {
  it.live(
    "creates a compaction user message and part",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service

        const info = yield* ssn.create({})

        yield* compact.create({
          sessionID: info.id,
          agent: "build",
          model: ref,
          auto: true,
          overflow: true,
        })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        expect(msgs).toHaveLength(1)
        expect(msgs[0].info.role).toBe("user")
        expect(msgs[0].parts).toHaveLength(1)
        expect(msgs[0].parts[0]).toMatchObject({
          type: "compaction",
          auto: true,
          overflow: true,
        })

        const v2 = yield* SessionV2.Service.use((svc) => svc.messages({ sessionID: info.id })).pipe(
          Effect.provide(SessionV2.defaultLayer),
        )
        expect(v2.at(-1)).toMatchObject({
          type: "compaction",
          reason: "auto",
          summary: "",
        })
      }),
    ),
  )
})

describe("session.compaction.prune", () => {
  it.live(
    "compacts old completed tool output",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a.id,
            sessionID: info.id,
            type: "text",
            text: "first",
          })
          const b: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: b.id,
            sessionID: info.id,
            type: "tool",
            callID: crypto.randomUUID(),
            tool: "bash",
            state: {
              status: "completed",
              input: {},
              output: "x".repeat(200_000),
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
            },
          })
          for (const text of ["second", "third"]) {
            const msg = yield* ssn.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: info.id,
              agent: "build",
              model: ref,
              time: { created: Date.now() },
            })
            yield* ssn.updatePart({
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: info.id,
              type: "text",
              text,
            })
          }

          yield* compact.prune({ sessionID: info.id })

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
          expect(part?.type).toBe("tool")
          expect(part?.state.status).toBe("completed")
          if (part?.type === "tool" && part.state.status === "completed") {
            expect(part.state.time.compacted).toBeNumber()
          }
        }),

      {
        config: {
          compaction: { prune: true },
        },
      },
    ),
  )

  it.live(
    "skips protected skill tool output",
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const compact = yield* SessionCompaction.Service
        const ssn = yield* SessionNs.Service
        const info = yield* ssn.create({})
        const a = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: info.id,
          agent: "build",
          model: ref,
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: a.id,
          sessionID: info.id,
          type: "text",
          text: "first",
        })
        const b: MessageV2.Assistant = {
          id: MessageID.ascending(),
          role: "assistant",
          sessionID: info.id,
          mode: "build",
          agent: "build",
          path: { cwd: dir, root: dir },
          cost: 0,
          tokens: {
            output: 0,
            input: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: ref.modelID,
          providerID: ref.providerID,
          parentID: a.id,
          time: { created: Date.now() },
          finish: "end_turn",
        }
        yield* ssn.updateMessage(b)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: b.id,
          sessionID: info.id,
          type: "tool",
          callID: crypto.randomUUID(),
          tool: "skill",
          state: {
            status: "completed",
            input: {},
            output: "x".repeat(200_000),
            title: "done",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })
        for (const text of ["second", "third"]) {
          const msg = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: msg.id,
            sessionID: info.id,
            type: "text",
            text,
          })
        }

        yield* compact.prune({ sessionID: info.id })

        const msgs = yield* ssn.messages({ sessionID: info.id })
        const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
        expect(part?.type).toBe("tool")
        if (part?.type === "tool" && part.state.status === "completed") {
          expect(part.state.time.compacted).toBeUndefined()
        }
      }),
    ),
  )

  it.live(
    "batches part updates when pruning multiple tool parts",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a.id,
            sessionID: info.id,
            type: "text",
            text: "first",
          })
          const b: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: {
              output: 0,
              input: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)

          const toolParts: MessageV2.ToolPart[] = [
            {
              id: PartID.ascending(),
              messageID: b.id,
              sessionID: info.id,
              type: "tool",
              callID: crypto.randomUUID(),
              tool: "bash",
              state: {
                status: "completed",
                input: {},
                output: "x".repeat(100_000),
                title: "done 1",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            },
            {
              id: PartID.ascending(),
              messageID: b.id,
              sessionID: info.id,
              type: "tool",
              callID: crypto.randomUUID(),
              tool: "bash",
              state: {
                status: "completed",
                input: {},
                output: "y".repeat(100_000),
                title: "done 2",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            },
            {
              id: PartID.ascending(),
              messageID: b.id,
              sessionID: info.id,
              type: "tool",
              callID: crypto.randomUUID(),
              tool: "bash",
              state: {
                status: "completed",
                input: {},
                output: "z".repeat(100_000),
                title: "done 3",
                metadata: {},
                time: { start: Date.now(), end: Date.now() },
              },
            },
          ]
          for (const part of toolParts) {
            yield* ssn.updatePart(part)
          }

          for (const text of ["second", "third"]) {
            const msg = yield* ssn.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: info.id,
              agent: "build",
              model: ref,
              time: { created: Date.now() },
            })
            yield* ssn.updatePart({
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: info.id,
              type: "text",
              text,
            })
          }

          yield* compact.prune({ sessionID: info.id })

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const pruned = msgs.flatMap((msg) => msg.parts).filter((p): p is MessageV2.ToolPart => p.type === "tool")
          expect(pruned.length).toBe(3)
          expect(
            pruned.every((p) => p.state.status === "completed" && typeof p.state.time.compacted === "number"),
          ).toBe(true)
        }),
      {
        config: {
          compaction: { prune: true, prune_protect_tokens: 0, prune_minimum_tokens: 1 },
        },
      },
    ),
  )

  it.live(
    "an image-heavy tool result counts toward the prune estimate and is pruned (#338)",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const a = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: a.id,
            sessionID: info.id,
            type: "text",
            text: "first",
          })
          const b: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: a.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: b.id,
            sessionID: info.id,
            type: "tool",
            callID: crypto.randomUUID(),
            tool: "screenshot",
            state: {
              status: "completed",
              input: {},
              output: "screenshot captured",
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
              attachments: [
                {
                  id: PartID.ascending(),
                  messageID: b.id,
                  sessionID: info.id,
                  type: "file",
                  mime: "image/png",
                  url: "data:image/png;base64," + "A".repeat(80_000),
                },
              ],
            },
          })
          for (const text of ["second", "third"]) {
            const msg = yield* ssn.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: info.id,
              agent: "build",
              model: ref,
              time: { created: Date.now() },
            })
            yield* ssn.updatePart({
              id: PartID.ascending(),
              messageID: msg.id,
              sessionID: info.id,
              type: "text",
              text,
            })
          }

          const prunedTokens = yield* compact.prune({ sessionID: info.id })
          expect(prunedTokens).toBeGreaterThan(1000)

          const msgs = yield* ssn.messages({ sessionID: info.id })
          const part = msgs.flatMap((msg) => msg.parts).find((part) => part.type === "tool")
          expect(part?.type).toBe("tool")
          if (part?.type === "tool" && part.state.status === "completed") {
            expect(part.state.time.compacted).toBeNumber()
          }
        }),
      {
        config: {
          compaction: { prune: true, prune_protect_tokens: 0, prune_minimum_tokens: 1000 },
        },
      },
    ),
  )

  it.live(
    "after an auto-compaction, tail_turns real turns are still protected from pruning (#338)",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const compact = yield* SessionCompaction.Service
          const ssn = yield* SessionNs.Service
          const info = yield* ssn.create({})
          const u1 = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: u1.id,
            sessionID: info.id,
            type: "text",
            text: "real turn 1",
          })
          const b: MessageV2.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: info.id,
            mode: "build",
            agent: "build",
            path: { cwd: dir, root: dir },
            cost: 0,
            tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ref.modelID,
            providerID: ref.providerID,
            parentID: u1.id,
            time: { created: Date.now() },
            finish: "end_turn",
          }
          yield* ssn.updateMessage(b)
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: b.id,
            sessionID: info.id,
            type: "tool",
            callID: crypto.randomUUID(),
            tool: "bash",
            state: {
              status: "completed",
              input: {},
              output: "x".repeat(100_000),
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
            },
          })

          const u2 = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: u2.id,
            sessionID: info.id,
            type: "text",
            text: "real turn 2",
          })

          // Synthetic auto-compaction and continue messages
          const compMsg = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: compMsg.id,
            sessionID: info.id,
            type: "compaction",
            auto: true,
          })

          const contMsg = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: contMsg.id,
            sessionID: info.id,
            type: "text",
            text: "Continue...",
            metadata: { compaction_continue: true },
          })

          // Only 1 real user turn (u2) exists after u1; tail_turns is 2.
          // Synthetic compMsg and contMsg must NOT count toward tail_turns!
          let pruned = yield* compact.prune({ sessionID: info.id })
          expect(pruned).toBe(0)

          let msgs = yield* ssn.messages({ sessionID: info.id })
          let toolPart = msgs.flatMap((m) => m.parts).find((p) => p.type === "tool")
          expect(toolPart?.type).toBe("tool")
          if (toolPart?.type === "tool" && toolPart.state.status === "completed") {
            expect(toolPart.state.time.compacted).toBeUndefined()
          }

          // Add a second real user turn (u3)
          const u3 = yield* ssn.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: info.id,
            agent: "build",
            model: ref,
            time: { created: Date.now() },
          })
          yield* ssn.updatePart({
            id: PartID.ascending(),
            messageID: u3.id,
            sessionID: info.id,
            type: "text",
            text: "real turn 3",
          })

          // Now 2 real turns exist (u2 and u3), so u1 is eligible for pruning
          pruned = yield* compact.prune({ sessionID: info.id })
          expect(pruned).toBeGreaterThan(0)

          msgs = yield* ssn.messages({ sessionID: info.id })
          toolPart = msgs.flatMap((m) => m.parts).find((p) => p.type === "tool")
          if (toolPart?.type === "tool" && toolPart.state.status === "completed") {
            expect(toolPart.state.time.compacted).toBeNumber()
          }
        }),
      {
        config: {
          compaction: { prune: true, tail_turns: 2, prune_protect_tokens: 0, prune_minimum_tokens: 1 },
        },
      },
    ),
  )
})

describe("session.compaction.process", () => {
  it.instance(
    "throws when parent is not a user message",
    Effect.gen(function* () {
      const test = yield* TestInstance
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const reply = yield* createAssistantMessage(session.id, msg.id, test.directory)
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const exit = yield* Effect.exit(
        SessionCompaction.use.process({
          parentID: reply.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        }),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(Error)
        if (error instanceof Error) {
          expect(error.message).toContain(`Compaction parent must be a user message: ${reply.id}`)
        }
      }
    }),
  )

  it.instance(
    "publishes compacted event on continue",
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const done = yield* Deferred.make<void, Error>()
      let seen = false
      const unsub = yield* bus.subscribeCallback(SessionCompaction.Event.Compacted, (evt) => {
        if (evt.properties.sessionID !== session.id) return
        seen = true
        Deferred.doneUnsafe(done, Effect.void)
      })
      yield* Effect.addFinalizer(() => Effect.sync(unsub))

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      yield* Deferred.await(done).pipe(Effect.timeout("500 millis"))
      expect(result).toBe("continue")
      expect(seen).toBe(true)
    }),
  )

  itCompaction.instance(
    "marks summary message as errored on compact result",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const summary = (yield* ssn.messages({ sessionID: session.id })).find(
        (msg) => msg.info.role === "assistant" && msg.info.summary,
      )

      expect(result).toBe("stop")
      expect(summary?.info.role).toBe("assistant")
      if (summary?.info.role === "assistant") {
        expect(summary.info.finish).toBe("error")
        expect(JSON.stringify(summary.info.error)).toContain("Session too large to compact")
      }
    }).pipe(withCompaction({ result: "compact" })),
  )

  it.instance(
    "adds synthetic continue prompt when auto is enabled",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts[0]).toMatchObject({
        type: "text",
        synthetic: true,
        metadata: { compaction_continue: true },
      })
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("Continue if you have next steps")
      }
    }),
  )

  it.instance(
    "copies tools, system, and format from userMessage onto continueMsg when auto is true",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: session.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
        tools: { bash: true, edit: false },
        system: "custom system instruction",
        format: { type: "text" },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: session.id,
        type: "text",
        text: "initial task",
      })

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      expect(result).toBe("continue")
      const all = yield* ssn.messages({ sessionID: session.id })
      const continueMsg = all.find(
        (m) =>
          m.info.role === "user" &&
          m.info.id !== msg.id &&
          m.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue),
      )

      expect(continueMsg).toBeDefined()
      if (continueMsg && continueMsg.info.role === "user") {
        expect(continueMsg.info.tools).toEqual({ bash: true, edit: false })
        expect(continueMsg.info.system).toBe("custom system instruction")
        expect(continueMsg.info.format).toEqual({ type: "text" })
        expect(continueMsg.info.agent).toBe("build")
        expect(continueMsg.info.model).toEqual(ref)
      }
    }),
  )

  it.instance(
    "generates [IN PROGRESS] badge in continue message when todo is in_progress",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const todoSvc = yield* Todo.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "start working")

      yield* todoSvc.update({
        sessionID: session.id,
        todos: [
          { content: "implement feature", status: "in_progress", priority: "high" },
          { content: "write tests", status: "pending", priority: "medium" },
          { content: "done task", status: "completed", priority: "low" },
        ],
      })

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      expect(result).toBe("continue")
      const all = yield* ssn.messages({ sessionID: session.id })
      const continueMsg = all.find(
        (m) =>
          m.info.role === "user" &&
          m.info.id !== msg.id &&
          m.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue),
      )

      expect(continueMsg).toBeDefined()
      const textPart = continueMsg?.parts.find((p) => p.type === "text")
      expect(textPart?.type).toBe("text")
      if (textPart?.type === "text") {
        expect(textPart.text).toContain("Pending todos:")
        expect(textPart.text).toContain("- [H] [IN PROGRESS] implement feature")
        expect(textPart.text).toContain("- [M] write tests")
        expect(textPart.text).not.toContain("done task")
      }
    }),
  )

  it.instance(
    "allows subsequent auto-compaction when a prior turn in the session was a continue message",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const compact = yield* SessionCompaction.Service
      const session = yield* ssn.create({})

      // Turn 1: user message
      const u1 = yield* createUserMessage(session.id, "initial request")

      // Auto-compaction 1 generates continue message
      const continueMsg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: session.id,
        agent: "build",
        model: ref,
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: continueMsg.id,
        sessionID: session.id,
        type: "text",
        synthetic: true,
        metadata: { compaction_continue: true },
        text: "Continue if you have next steps...",
      })

      // Turn 2: Assistant finished response after continue
      const a1: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: continueMsg.id,
        sessionID: session.id,
        mode: "build",
        agent: "build",
        path: { cwd: "/", root: "/" },
        tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "end_turn",
      }
      yield* ssn.updateMessage(a1)

      // Verify that while at the continue turn, isCurrentTurnContinue is true
      let currentMsgs = yield* ssn.messages({ sessionID: session.id })
      expect(CompactionTrigger.isCurrentTurnContinue(currentMsgs, continueMsg.id)).toBe(true)

      // Turn 3: User sends a new prompt (subsequent turn)
      const u2 = yield* createUserMessage(session.id, "new user task")

      // Turn 4: Assistant responds with overflowing tokens
      const a2: MessageV2.Assistant = {
        id: MessageID.ascending(),
        role: "assistant",
        parentID: u2.id,
        sessionID: session.id,
        mode: "build",
        agent: "build",
        path: { cwd: "/", root: "/" },
        tokens: { input: 90_000, output: 20_000, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: Date.now() },
        finish: "end_turn",
      }
      yield* ssn.updateMessage(a2)

      // Re-evaluate the scoped guard on the new user turn
      currentMsgs = yield* ssn.messages({ sessionID: session.id })

      // Guard correctly identifies that the current turn is NOT a continue turn
      expect(CompactionTrigger.isCurrentTurnContinue(currentMsgs, u2.id)).toBe(false)

      // And the turn overflows the budget
      const model = createModel({ context: 100_000, output: 32_000 })
      expect(ContextBudget.isOverflow({}, a2.tokens, model)).toBe(true)

      // Auto-compaction create succeeds on the subsequent turn
      yield* compact.create({
        sessionID: session.id,
        agent: u2.agent,
        model: u2.model,
        auto: true,
      })

      const allMsgs = yield* ssn.messages({ sessionID: session.id })
      const lastMsg = allMsgs.at(-1)
      expect(lastMsg?.info.role).toBe("user")
      expect(lastMsg?.parts[0]).toMatchObject({
        type: "compaction",
        auto: true,
      })
    }),
  )

  itCompaction.instance(
    "persists tail_start_id for retained recent turns",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      const keep = yield* createUserMessage(session.id, "second")
      yield* createUserMessage(session.id, "third")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) })),
  )

  itCompaction.instance(
    "shrinks retained tail to fit preserve token budget",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "first")
      yield* createUserMessage(session.id, "x".repeat(2_000))
      const keep = yield* createUserMessage(session.id, "tiny")
      yield* createSummaryCompaction(session.id)

      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({
        parentID: parent!,
        messages: msgs,
        sessionID: session.id,
        auto: false,
      })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 100 }) })),
  )

  itCompaction.instance(
    "falls back to full summary when even one recent turn exceeds preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first")
        yield* createUserMessage(session.id, "y".repeat(2_000))
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBeUndefined()
        expect(captured).toContain("yyyy")
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 20 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "a turn containing a large image does not exhaust the tail budget (#341)",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent image turn")
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: recent.id,
          sessionID: session.id,
          type: "file",
          mime: "image/png",
          filename: "big.png",
          url: `data:image/png;base64,${"a".repeat(4_000)}`,
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBe(recent.id)
        expect(captured).toContain("older")
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "retains a split turn suffix when a later message fits the preserve token budget",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const test = yield* TestInstance
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older")
        const recent = yield* createUserMessage(session.id, "recent turn")
        const large = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: large.id,
          sessionID: session.id,
          type: "text",
          text: "z".repeat(2_000),
        })
        const keep = yield* createAssistantMessage(session.id, recent.id, test.directory)
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: keep.id,
          sessionID: session.id,
          type: "text",
          text: "keep tail",
        })
        yield* createSummaryCompaction(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        const part = yield* readCompactionPart(session.id)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBe(keep.id)
        expect(captured).toContain("zzzz")
        expect(captured).not.toContain("keep tail")

        const filtered = MessageV2.filterCompacted(MessageV2.stream(session.id))
        expect(filtered.map((msg) => msg.info.id).slice(0, 3)).toEqual([parent!, expect.any(String), keep.id])
        expect(filtered[1]?.info.role).toBe("assistant")
        expect(filtered[1]?.info.role === "assistant" ? filtered[1].info.summary : false).toBe(true)
        expect(filtered.map((msg) => msg.info.id)).not.toContain(large.id)
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "allows plugins to disable synthetic continue prompt",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* createUserMessage(session.id, "hello")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      const all = yield* ssn.messages({ sessionID: session.id })
      const last = all.at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("assistant")
      expect(
        all.some(
          (msg) =>
            msg.info.role === "user" &&
            msg.parts.some(
              (part) => part.type === "text" && part.synthetic && part.text.includes("Continue if you have next steps"),
            ),
        ),
      ).toBe(false)
    }).pipe(withCompaction({ plugin: autocontinue(false) })),
  )

  it.instance(
    "replays the prior user turn on overflow when earlier context exists",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "root")
      const replay = yield* createUserMessage(session.id, "image")
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: replay.id,
        sessionID: session.id,
        type: "file",
        mime: "image/png",
        filename: "cat.png",
        url: "https://example.com/cat.png",
      })
      const msg = yield* createUserMessage(session.id, "current")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      expect(last?.parts.some((part) => part.type === "file")).toBe(false)
      expect(
        last?.parts.some((part) => part.type === "text" && part.text.includes("Attached image/png: cat.png")),
      ).toBe(true)
    }),
  )

  it.instance(
    "falls back to overflow guidance when no replayable turn exists",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "earlier")
      const msg = yield* createUserMessage(session.id, "current")
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
        overflow: true,
      })

      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)

      expect(result).toBe("continue")
      expect(last?.info.role).toBe("user")
      if (last?.parts[0]?.type === "text") {
        expect(last.parts[0].text).toContain("previous request exceeded the provider's size limit")
        expect(last.parts[0].text).not.toContain("due to large media attachments")
      }
    }),
  )

  it.instance(
    "continue message inherits tools, format, and system metadata from parent (#329)",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const msg = yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: session.id,
        agent: "build",
        model: ref,
        tools: { write: false },
        format: { type: "json_schema", schema: { type: "object" } },
        system: "Custom system instructions",
        time: { created: Date.now() },
      })
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: session.id,
        type: "compaction",
        auto: true,
      })
      const msgs = yield* ssn.messages({ sessionID: session.id })

      const result = yield* SessionCompaction.use.process({
        parentID: msg.id,
        messages: msgs,
        sessionID: session.id,
        auto: true,
      })

      expect(result).toBe("continue")
      const last = (yield* ssn.messages({ sessionID: session.id })).at(-1)
      expect(last?.info.role).toBe("user")
      if (last?.info.role === "user") {
        expect(last.info.tools).toEqual({ write: false })
        expect(last.info.format).toEqual({ type: "json_schema", schema: { type: "object" } })
        expect(last.info.system).toBe("Custom system instructions")
      }
    }),
  )

  it.instance(
    "failed summary sets finish: 'error' so stale task is not pending for future user prompts (#332)",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* createUserMessage(session.id, "initial request")
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: u1.id,
        sessionID: session.id,
        type: "compaction",
        auto: true,
      })

      // Simulate failed compaction assistant message
      yield* ssn.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID: session.id,
        parentID: u1.id,
        agent: "compaction",
        mode: "compaction",
        modelID: ref.modelID,
        providerID: ref.providerID,
        summary: true,
        error: { name: "APIError", data: { message: "Network failure", isRetryable: false } },
        finish: "error",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        path: { cwd: "/", root: "/" },
        time: { created: Date.now() },
      })

      const u2 = yield* createUserMessage(session.id, "subsequent request")
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const { tasks, user } = MessageV2.latest(msgs)

      expect(tasks.length).toBe(0)
      expect(user?.id).toBe(u2.id)
    }),
  )

  itCompaction.instance(
    "stops quickly when aborted during retry backoff",
    () => {
      const stub = llm()
      stub.push(
        Stream.fromAsyncIterable(
          {
            async *[Symbol.asyncIterator]() {
              yield { type: "start" } as LLM.Event
              throw new APICallError({
                message: "boom",
                url: "https://example.com/v1/chat/completions",
                requestBodyValues: {},
                statusCode: 503,
                responseHeaders: { "retry-after-ms": "10000" },
                responseBody: '{"error":"boom"}',
                isRetryable: true,
              })
            },
          },
          (err) => err,
        ),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const bus = yield* Bus.Service
        const ready = yield* Deferred.make<void>()
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const off = yield* bus.subscribeCallback(SessionStatus.Event.Status, (evt) => {
          if (evt.properties.sessionID !== session.id) return
          if (evt.properties.status.type !== "retry") return
          Deferred.doneUnsafe(ready, Effect.void)
        })
        yield* Effect.addFinalizer(() => Effect.sync(off))

        const fiber = yield* SessionCompaction.use
          .process({
            parentID: msg.id,
            messages: msgs,
            sessionID: session.id,
            auto: false,
          })
          .pipe(Effect.forkChild)

        yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
        const start = Date.now()
        yield* Fiber.interrupt(fiber)
        const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("1 second"))

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(Date.now() - start).toBeLessThan(1500)
        }
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "does not leave a summary assistant when aborted before processor setup",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>()
        return yield* Effect.gen(function* () {
          const ssn = yield* SessionNs.Service
          const session = yield* ssn.create({})
          const msg = yield* createUserMessage(session.id, "hello")
          const msgs = yield* ssn.messages({ sessionID: session.id })
          const fiber = yield* SessionCompaction.use
            .process({
              parentID: msg.id,
              messages: msgs,
              sessionID: session.id,
              auto: false,
            })
            .pipe(Effect.forkChild)

          yield* Deferred.await(ready).pipe(Effect.timeout("1 second"))
          yield* Fiber.interrupt(fiber)
          const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("250 millis"))
          const all = yield* ssn.messages({ sessionID: session.id })

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.hasInterrupts(exit.cause)).toBe(true)
          expect(all.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(false)
        }).pipe(withCompaction({ plugin: plugin(ready) }))
      }),
    { git: true },
  )

  itCompaction.instance(
    "does not allow tool calls while generating the summary",
    () => {
      const stub = llm()
      stub.push(
        Stream.make(
          { type: "start" } satisfies LLM.Event,
          { type: "tool-input-start", id: "call-1", toolName: "_noop" } satisfies LLM.Event,
          { type: "tool-call", toolCallId: "call-1", toolName: "_noop", input: {} } satisfies LLM.Event,
          {
            type: "finish-step",
            finishReason: "tool-calls",
            rawFinishReason: "tool_calls",
            response: { id: "res", modelId: "test-model", timestamp: new Date() },
            providerMetadata: undefined,
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
              inputTokenDetails: {
                noCacheTokens: undefined,
                cacheReadTokens: undefined,
                cacheWriteTokens: undefined,
              },
              outputTokenDetails: {
                textTokens: undefined,
                reasoningTokens: undefined,
              },
            },
          } satisfies LLM.Event,
          {
            type: "finish",
            finishReason: "tool-calls",
            rawFinishReason: "tool_calls",
            totalUsage: {
              inputTokens: 1,
              outputTokens: 1,
              totalTokens: 2,
              inputTokenDetails: {
                noCacheTokens: undefined,
                cacheReadTokens: undefined,
                cacheWriteTokens: undefined,
              },
              outputTokenDetails: {
                textTokens: undefined,
                reasoningTokens: undefined,
              },
            },
          } satisfies LLM.Event,
        ),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const msg = yield* createUserMessage(session.id, "hello")
        const msgs = yield* ssn.messages({ sessionID: session.id })
        yield* SessionCompaction.use.process({ parentID: msg.id, messages: msgs, sessionID: session.id, auto: false })

        const summary = (yield* ssn.messages({ sessionID: session.id })).find(
          (item) => item.info.role === "assistant" && item.info.summary,
        )

        expect(summary?.info.role).toBe("assistant")
        expect(summary?.parts.some((part) => part.type === "tool")).toBe(false)
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "summarizes only the head while keeping recent tail out of summary input",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(
        reply("summary", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createUserMessage(session.id, "and this one too")
        yield* createCompactionMarker(session.id)

        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({
          parentID: parent!,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(captured).toContain("older context")
        expect(captured).not.toContain("keep this turn")
        expect(captured).not.toContain("and this one too")
        expect(captured).not.toContain("What did we do so far?")
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance(
    "anchors repeated compactions with the previous summary",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary one"))
      stub.push(
        reply("summary two", (input) => {
          captured = JSON.stringify(input.messages)
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "older context")
        yield* createUserMessage(session.id, "keep this turn")
        yield* createCompactionMarker(session.id)

        let msgs = yield* ssn.messages({ sessionID: session.id })
        let parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        yield* createUserMessage(session.id, "latest turn")
        yield* createCompactionMarker(session.id)

        msgs = MessageV2.filterCompacted(MessageV2.stream(session.id))
        parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(captured).toContain("<previous-summary>")
        expect(captured).toContain("summary one")
        expect(captured.match(/summary one/g)?.length).toBe(1)
        expect(captured).toContain("## Constraints & Preferences")
        expect(captured).toContain("## Progress")
      }).pipe(withCompaction({ llm: stub.layer }))
    },
    { git: true },
  )

  itCompaction.instance("keeps recent pre-compaction turns across repeated compactions", () => {
    const stub = llm()
    stub.push(reply("summary one"))
    stub.push(reply("summary two"))

    return Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const session = yield* ssn.create({})
      const u1 = yield* createUserMessage(session.id, "one")
      const u2 = yield* createUserMessage(session.id, "two")
      const u3 = yield* createUserMessage(session.id, "three")
      yield* createCompactionMarker(session.id)

      let msgs = yield* ssn.messages({ sessionID: session.id })
      let parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const u4 = yield* createUserMessage(session.id, "four")
      yield* createCompactionMarker(session.id)

      msgs = MessageV2.filterCompacted(MessageV2.stream(session.id))
      parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const filtered = MessageV2.filterCompacted(MessageV2.stream(session.id))
      const ids = filtered.map((msg) => msg.info.id)

      expect(ids).not.toContain(u1.id)
      expect(ids).not.toContain(u2.id)
      expect(ids).toContain(u3.id)
      expect(ids).toContain(u4.id)
      expect(filtered.some((msg) => msg.info.role === "assistant" && msg.info.summary)).toBe(true)
      expect(
        filtered.some((msg) => msg.info.role === "user" && msg.parts.some((part) => part.type === "compaction")),
      ).toBe(true)
    }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 2, preserve_recent_tokens: 10_000 }) }))
  })

  itCompaction.instance(
    "ignores previous summaries when sizing the retained tail",
    Effect.gen(function* () {
      const ssn = yield* SessionNs.Service
      const test = yield* TestInstance
      const session = yield* ssn.create({})
      yield* createUserMessage(session.id, "older")
      const keep = yield* createUserMessage(session.id, "keep this turn")
      const keepReply = yield* createAssistantMessage(session.id, keep.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: keepReply.id,
        sessionID: session.id,
        type: "text",
        text: "keep reply",
      })

      yield* createCompactionMarker(session.id)
      const firstCompaction = (yield* ssn.messages({ sessionID: session.id })).at(-1)?.info.id
      expect(firstCompaction).toBeTruthy()
      yield* createSummaryAssistantMessage(session.id, firstCompaction!, test.directory, "summary ".repeat(800))

      const recent = yield* createUserMessage(session.id, "recent turn")
      const recentReply = yield* createAssistantMessage(session.id, recent.id, test.directory)
      yield* ssn.updatePart({
        id: PartID.ascending(),
        messageID: recentReply.id,
        sessionID: session.id,
        type: "text",
        text: "recent reply",
      })

      yield* createCompactionMarker(session.id)
      const msgs = yield* ssn.messages({ sessionID: session.id })
      const parent = msgs.at(-1)?.info.id
      expect(parent).toBeTruthy()
      yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

      const part = yield* readCompactionPart(session.id)
      expect(part?.type).toBe("compaction")
      expect(part?.tail_start_id).toBe(keep.id)
    }).pipe(withCompaction({ config: cfg({ tail_turns: 2, preserve_recent_tokens: 500 }) })),
  )

  itCompaction.instance(
    "invalid parent emits Compaction.Ended once (#333)",
    () => {
      let endedCount = 0
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        const exit = yield* Effect.exit(
          SessionCompaction.use.process({
            parentID: MessageID.ascending(),
            messages: [],
            sessionID: session.id,
            auto: false,
          }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(endedCount).toBe(1)
      }).pipe(
        withCompaction({
          sync: trackEnded(() => endedCount++),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "missing model emits Compaction.Ended once and marks message finish: 'error' (#333)",
    () => {
      let endedCount = 0
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})

        const userMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: session.id,
          agent: "build",
          model: { providerID: ProviderID.make("non-existent"), modelID: ModelID.make("ghost-model") },
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: userMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })

        const exit = yield* Effect.exit(
          SessionCompaction.use.process({
            parentID: userMsg.id,
            messages: msgs,
            sessionID: session.id,
            auto: false,
          }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(endedCount).toBe(1)

        const allMsgs = yield* ssn.messages({ sessionID: session.id })
        const failedCompaction = allMsgs.find((m) => m.info.role === "assistant" && m.info.mode === "compaction")
        expect(failedCompaction).toBeTruthy()
        const asst = failedCompaction?.info as MessageV2.Assistant
        expect(asst.finish).toBe("error")
        expect(asst.error?.name).toBe("UnknownError")
      }).pipe(
        withCompaction({
          sync: trackEnded(() => endedCount++),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "throwing plugin hook emits Compaction.Ended once (#333)",
    () => {
      let endedCount = 0
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})

        yield* createUserMessage(session.id, "hello")
        yield* createCompactionMarker(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()

        const exit = yield* Effect.exit(
          SessionCompaction.use.process({
            parentID: parent!,
            messages: msgs,
            sessionID: session.id,
            auto: false,
          }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(endedCount).toBe(1)
      }).pipe(
        withCompaction({
          sync: trackEnded(() => endedCount++),
          plugin: throwingPlugin(),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "truncates head messages when head exceeds summarizer window (#334)",
    () => {
      const stub = llm()
      let captured = ""
      stub.push(reply("summary", (input) => (captured = JSON.stringify(input.messages))))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        for (let i = 1; i <= 5; i++) {
          yield* createUserMessage(session.id, `turn-${i}-content: ${"z".repeat(3000)}`)
        }
        yield* createSummaryCompaction(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id
        expect(parent).toBeTruthy()

        const result = yield* SessionCompaction.use.process({
          parentID: parent!,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })
        expect(result).toBe("continue")
        expect(captured).not.toContain("turn-1-content")
        expect(captured).toContain("turn-5-content")
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ context_limit: 2500, preserve_recent_tokens: 100 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "synthetic auto-continue messages do not consume tail_turns slot (#335)",
    () => {
      const stub = llm()
      stub.push(reply("summary 1"))
      stub.push(reply("summary 2"))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "real turn 0")
        yield* createUserMessage(session.id, "real turn 1")
        const u2 = yield* createUserMessage(session.id, "real turn 2")
        yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
        let msgs = yield* ssn.messages({ sessionID: session.id })
        let parent = msgs.at(-1)?.info.id
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: true })

        msgs = yield* ssn.messages({ sessionID: session.id })
        const continueMsg = msgs.find((m) => m.parts.some((p) => p.type === "text" && p.metadata?.compaction_continue))
        expect(continueMsg).toBeTruthy()

        yield* createUserMessage(session.id, "real turn 3")
        yield* SessionCompaction.use.create({ sessionID: session.id, agent: "build", model: ref, auto: true })
        msgs = yield* ssn.messages({ sessionID: session.id })
        parent = msgs.at(-1)?.info.id
        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: true })

        const all = yield* ssn.messages({ sessionID: session.id })
        const part = all
          .flatMap((m) => m.parts)
          .filter((p): p is MessageV2.CompactionPart => p.type === "compaction")
          .at(-1)
        expect(part?.type).toBe("compaction")
        expect(part?.tail_start_id).toBe(u2.id)
      }).pipe(
        withCompaction({
          llm: stub.layer,
          plugin: autocontinue(true),
          config: cfg({ tail_turns: 2, preserve_recent_tokens: 5000 }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "huge newest turn under auto-compaction replays the user prompt (#335)",
    () => {
      const stub = llm()
      stub.push(reply("summary"))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first prompt")
        yield* createUserMessage(session.id, "huge prompt: " + "w".repeat(3000))
        yield* createCompactionMarker(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id

        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: true })

        const allMsgs = yield* ssn.messages({ sessionID: session.id })
        const replayed = allMsgs.find(
          (m) =>
            m.info.id > parent! &&
            m.info.role === "user" &&
            m.parts.some((p) => p.type === "text" && p.text?.includes("huge prompt")),
        )
        expect(replayed).toBeTruthy()
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 50 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "overflow replay marks the replayed text parts as compaction_replay (#611)",
    () => {
      const stub = llm()
      stub.push(reply("summary"))
      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "first prompt")
        yield* createUserMessage(session.id, "huge prompt: " + "w".repeat(3000))
        yield* createCompactionMarker(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id

        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: true })

        const allMsgs = yield* ssn.messages({ sessionID: session.id })
        const replayed = allMsgs.find(
          (m) =>
            m.info.id > parent! &&
            m.info.role === "user" &&
            m.parts.some((p) => p.type === "text" && p.text?.includes("huge prompt")),
        )
        expect(replayed).toBeTruthy()
        expect(replayed!.parts.some(CompactionTrigger.isCompactionReplayPart)).toBe(true)
        // The replay turn must not count as a continue turn: it may still
        // trigger another auto-compaction and feed the breaker.
        expect(CompactionTrigger.isCurrentTurnContinue(allMsgs, replayed!.info.id as MessageID)).toBe(false)
        expect(CompactionTrigger.isCurrentTurnReplay(allMsgs, replayed!.info.id as MessageID)).toBe(true)
      }).pipe(withCompaction({ llm: stub.layer, config: cfg({ tail_turns: 1, preserve_recent_tokens: 50 }) }))
    },
    { git: true },
  )

  itCompaction.instance(
    "passes maxOutputTokens and previousSummary to compaction processor (#336)",
    () => {
      let capturedMaxOutputTokens: number | undefined
      let capturedHookSummary: string | undefined
      const stub = llm()
      stub.push(
        reply("summary 2", (input) => {
          capturedMaxOutputTokens = input.maxOutputTokens
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const priorCompactionUser = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: ref,
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: priorCompactionUser.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const priorAssistant = yield* createAssistantMessage(session.id, priorCompactionUser.id, "")
        yield* ssn.updateMessage({ ...priorAssistant, summary: true, finish: "end_turn" })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: priorAssistant.id,
          sessionID: session.id,
          type: "text",
          text: "Previous summary content",
        })

        yield* createUserMessage(session.id, "turn 2")
        yield* createCompactionMarker(session.id)
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const parent = msgs.at(-1)?.info.id

        yield* SessionCompaction.use.process({ parentID: parent!, messages: msgs, sessionID: session.id, auto: false })

        expect(capturedMaxOutputTokens).toBe(1500)
        expect(capturedHookSummary).toBe("Previous summary content")
      }).pipe(
        withCompaction({
          llm: stub.layer,
          plugin: compactingPlugin((input) => {
            capturedHookSummary = input.previousSummary
          }),
          config: cfg({ summary_max_tokens: 1500 }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "uses small side-channel options on compaction summarizer and fails on empty summary",
    () => {
      let capturedVariant: string | undefined = "not-called"
      let capturedSmall: boolean | undefined
      let capturedDisableReasoning: boolean | undefined
      let capturedMaxOutputTokens: number | undefined
      const ended: Array<Record<string, unknown>> = []
      const stub = llm()
      stub.push(
        reply("", (input) => {
          capturedVariant = input.user.model.variant
          capturedSmall = input.small
          capturedDisableReasoning = input.disableReasoning
          capturedMaxOutputTokens = input.maxOutputTokens
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: { ...ref, variant: "high" },
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(capturedVariant).toBeUndefined()
        expect(capturedSmall).toBe(true)
        expect(capturedDisableReasoning).toBe(true)
        expect(capturedMaxOutputTokens).toBe(8_000)
        expect(outcome).toBe("stop")
        expect(ended).toHaveLength(1)
        expect(ended[0]?.status).toBe("failed")
        expect(ended[0]?.text).toBe("")
      }).pipe(
        withCompaction({
          llm: stub.layer,
          provider: ProviderTest.fake({
            model: (() => {
              const base = createModel({ context: 100_000, output: 32_000 })
              return { ...base, capabilities: { ...base.capabilities, reasoning: true } }
            })(),
          }),
          sync: trackEnded((payload) => {
            if (payload) ended.push(payload)
          }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "retries on a small model when the summarizer exhausts output before producing text",
    () => {
      const calls: Array<{
        small?: boolean
        disableReasoning?: boolean
        modelID: string
        maxOutputTokens?: number
      }> = []
      const ended: Array<Record<string, unknown>> = []
      const stub = llm()
      stub.push(
        reply(
          "",
          (input) => {
            calls.push({
              small: input.small,
              disableReasoning: input.disableReasoning,
              modelID: input.model.id,
              maxOutputTokens: input.maxOutputTokens,
            })
          },
          "length",
        ),
      )
      stub.push(
        reply("fallback summary", (input) => {
          calls.push({
            small: input.small,
            disableReasoning: input.disableReasoning,
            modelID: input.model.id,
            maxOutputTokens: input.maxOutputTokens,
          })
        }),
      )
      stub.push(
        reply("fallback summary", (input) => {
          calls.push({ small: input.small, modelID: input.model.id, maxOutputTokens: input.maxOutputTokens })
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: { ...ref, variant: "high" },
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(outcome).toBe("continue")
        expect(calls).toHaveLength(2)
        expect(calls[0]).toEqual({
          small: true,
          disableReasoning: true,
          modelID: "test-model",
          maxOutputTokens: 8_000,
        })
        expect(calls[1]?.small).toBe(true)
        expect(calls[1]?.disableReasoning).toBe(true)
        expect(calls[1]?.modelID).toBe("test-small")
        expect(ended).toHaveLength(1)
        expect(ended[0]?.status).toBe("ok")
        expect(ended[0]?.text).toBe("fallback summary")
      }).pipe(
        withCompaction({
          llm: stub.layer,
          provider: ProviderTest.fake({
            model: (() => {
              const base = createModel({ context: 100_000, output: 32_000 })
              return { ...base, capabilities: { ...base.capabilities, reasoning: true } }
            })(),
            getSmallModel: () =>
              Effect.succeed({
                ...createModel({ context: 32_000, output: 8_000 }),
                id: ModelID.make("test-small"),
              }),
          }),
          sync: trackEnded((payload) => {
            if (payload) ended.push(payload)
          }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "caps the small-model fallback retry with summary_max_tokens",
    () => {
      const caps: number[] = []
      const stub = llm()
      stub.push(reply("", (input) => caps.push(input.maxOutputTokens ?? -1), "length"))
      stub.push(reply("fallback summary", (input) => caps.push(input.maxOutputTokens ?? -1)))

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: { ...ref, variant: "high" },
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(outcome).toBe("continue")
        expect(caps).toEqual([1200, 1200])
      }).pipe(
        withCompaction({
          llm: stub.layer,
          config: cfg({ summary_max_tokens: 1200 }),
          provider: ProviderTest.fake({
            model: (() => {
              const base = createModel({ context: 100_000, output: 32_000 })
              return { ...base, capabilities: { ...base.capabilities, reasoning: true } }
            })(),
            getSmallModel: () =>
              Effect.succeed({
                ...createModel({ context: 32_000, output: 8_000 }),
                id: ModelID.make("test-small"),
              }),
          }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "retries once without the native reasoning-off payload on 400",
    () => {
      type Call = { small?: boolean; disableReasoning?: boolean; skipNativeReasoningOff?: boolean }
      const calls: Call[] = []
      const capture = (input: LLM.StreamInput) =>
        calls.push({
          small: input.small,
          disableReasoning: input.disableReasoning,
          skipNativeReasoningOff: input.skipNativeReasoningOff,
        })
      const ended: Array<Record<string, unknown>> = []
      const stub = llm()
      stub.push((input) => {
        capture(input)
        return Stream.fail(
          new APICallError({
            message: "Unsupported parameter: enable_thinking",
            url: "https://api.siliconflow.cn/v1/chat/completions",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: '{"error":"Unsupported parameter: enable_thinking"}',
            isRetryable: false,
          }),
        )
      })
      stub.push(reply("summary", capture))
      const siliconflowRef = {
        providerID: ProviderID.make("siliconflow-cn"),
        modelID: ModelID.make("test-model"),
      }

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1", siliconflowRef)
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: { ...siliconflowRef, variant: "high" },
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(outcome).toBe("continue")
        expect(calls).toEqual([
          { small: true, disableReasoning: true, skipNativeReasoningOff: undefined },
          { small: true, disableReasoning: true, skipNativeReasoningOff: true },
        ])
        expect(ended).toHaveLength(1)
        expect(ended[0]?.status).toBe("ok")
        expect(ended[0]?.text).toBe("summary")
      }).pipe(
        withCompaction({
          llm: stub.layer,
          provider: ProviderTest.fake({
            model: {
              ...createModel({ context: 100_000, output: 32_000 }),
              providerID: siliconflowRef.providerID,
              api: { id: "test-model", url: "https://api.siliconflow.cn/v1", npm: "@ai-sdk/openai-compatible" },
              capabilities: {
                ...createModel({ context: 100_000, output: 32_000 }).capabilities,
                reasoning: true,
                reasoningToggle: true,
                reasoningEfforts: ["low", "medium", "xhigh"],
              },
            },
          }),
          sync: trackEnded((payload) => {
            if (payload) ended.push(payload)
          }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "does not retry 400 for providers without a native reasoning-off payload",
    () => {
      let calls = 0
      const stub = llm()
      stub.push(
        Stream.fail(
          new APICallError({
            message: "Bad request",
            url: "https://example.com/v1/chat/completions",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: '{"error":"Bad request"}',
            isRetryable: false,
          }),
        ),
      )
      stub.push(reply("should not be called", () => calls++))

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: ref,
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(outcome).toBe("stop")
        expect(calls).toBe(0)
      }).pipe(
        withCompaction({
          llm: stub.layer,
          provider: ProviderTest.fake({
            model: (() => {
              const base = createModel({ context: 100_000, output: 32_000 })
              return {
                ...base,
                api: { id: "test-model", url: "https://example.com/v1", npm: "@ai-sdk/openai-compatible" },
                capabilities: { ...base.capabilities, reasoning: true, reasoningToggle: true },
              }
            })(),
          }),
        }),
      )
    },
    { git: true },
  )

  itCompaction.instance(
    "keeps provider reasoning enabled when compaction.reasoning is true",
    () => {
      let capturedSmall: boolean | undefined
      let capturedDisableReasoning: boolean | undefined
      let capturedMaxOutputTokens: number | undefined
      const stub = llm()
      stub.push(
        reply("summary", (input) => {
          capturedSmall = input.small
          capturedDisableReasoning = input.disableReasoning
          capturedMaxOutputTokens = input.maxOutputTokens
        }),
      )

      return Effect.gen(function* () {
        const ssn = yield* SessionNs.Service
        const session = yield* ssn.create({})
        yield* createUserMessage(session.id, "turn 1")
        const parentMsg = yield* ssn.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          model: ref,
          sessionID: session.id,
          agent: "build",
          time: { created: Date.now() },
        })
        yield* ssn.updatePart({
          id: PartID.ascending(),
          messageID: parentMsg.id,
          sessionID: session.id,
          type: "compaction",
          auto: false,
        })
        const msgs = yield* ssn.messages({ sessionID: session.id })
        const outcome = yield* SessionCompaction.use.process({
          parentID: parentMsg.id,
          messages: msgs,
          sessionID: session.id,
          auto: false,
        })

        expect(outcome).toBe("continue")
        expect(capturedSmall).toBe(false)
        expect(capturedDisableReasoning).toBe(false)
        expect(capturedMaxOutputTokens).toBe(32_000)
      }).pipe(
        withCompaction({
          llm: stub.layer,
          config: cfg({ reasoning: true }),
          provider: ProviderTest.fake({
            model: (() => {
              const base = createModel({ context: 100_000, output: 32_000 })
              return { ...base, capabilities: { ...base.capabilities, reasoning: true } }
            })(),
          }),
        }),
      )
    },
    { git: true },
  )

  test("splitTurn performs a single O(N) estimation pass per message (#341)", async () => {
    const count = 50
    const messages: MessageV2.WithParts[] = Array.from({ length: count }, (_, idx) => ({
      info: {
        id: MessageID.ascending(),
        role: idx === 0 ? "user" : "assistant",
        sessionID: SessionID.make("ses_test"),
        time: { created: Date.now() },
      } as MessageV2.Info,
      parts: [],
    }))
    let estimateCalls = 0
    const result = await Effect.runPromise(
      CompactionShared.planTailSplit({
        messages,
        turn: { start: 0, end: count, id: messages[0]!.info.id },
        budget: 100,
        estimate: (slice) =>
          Effect.sync(() => {
            estimateCalls++
            expect(slice).toHaveLength(1)
            return 10
          }),
      }),
    )
    expect(estimateCalls).toBe(count)
    expect(result).toEqual({
      start: 40,
      id: messages[40]!.info.id,
    })
  })
})

describe("util.token.estimate", () => {
  test("estimates tokens from text (4 chars per token)", () => {
    const text = "x".repeat(4000)
    expect(Token.estimate(text)).toBe(1000)
  })

  test("estimates tokens from larger text", () => {
    const text = "y".repeat(20_000)
    expect(Token.estimate(text)).toBe(5000)
  })

  test("returns 0 for empty string", () => {
    expect(Token.estimate("")).toBe(0)
  })
})

describe("SessionNs.getUsage", () => {
  test("normalizes standard usage to token format", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(500)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
  })

  test("extracts cached tokens to cache.read", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: 800,
          cacheReadTokens: 200,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("handles anthropic cache write metadata", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
      metadata: {
        anthropic: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.cache.write).toBe(300)
  })

  test("subtracts cached tokens for anthropic provider", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    // AI SDK v6 normalizes inputTokens to include cached tokens for all providers
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: 800,
          cacheReadTokens: 200,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
      metadata: {
        anthropic: {},
      },
    })

    expect(result.tokens.input).toBe(800)
    expect(result.tokens.cache.read).toBe(200)
  })

  test("separates reasoning tokens from output tokens", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: 400,
          reasoningTokens: 100,
        },
      },
    })

    expect(result.tokens.input).toBe(1000)
    expect(result.tokens.output).toBe(400)
    expect(result.tokens.reasoning).toBe(100)
    expect(result.tokens.total).toBe(1500)
  })

  test("does not double count reasoning tokens in cost", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 0,
        output: 15,
        cache: { read: 0, write: 0 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 0,
        outputTokens: 1_000_000,
        totalTokens: 1_000_000,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: 750_000,
          reasoningTokens: 250_000,
        },
      },
    })

    expect(result.tokens.output).toBe(750_000)
    expect(result.tokens.reasoning).toBe(250_000)
    expect(result.cost).toBe(15)
  })

  test("handles undefined optional values gracefully", () => {
    const model = createModel({ context: 100_000, output: 32_000 })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
    })

    expect(result.tokens.input).toBe(0)
    expect(result.tokens.output).toBe(0)
    expect(result.tokens.reasoning).toBe(0)
    expect(result.tokens.cache.read).toBe(0)
    expect(result.tokens.cache.write).toBe(0)
    expect(Number.isNaN(result.cost)).toBe(false)
  })

  test("calculates cost correctly", () => {
    const model = createModel({
      context: 100_000,
      output: 32_000,
      cost: {
        input: 3,
        output: 15,
        cache: { read: 0.3, write: 3.75 },
      },
    })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        totalTokens: 1_100_000,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
    })

    expect(result.cost).toBe(3 + 1.5)
  })

  test.each(["@ai-sdk/anthropic", "@ai-sdk/amazon-bedrock", "@ai-sdk/google-vertex/anthropic"])(
    "computes total from components for %s models",
    (npm) => {
      const model = createModel({ context: 100_000, output: 32_000, npm })
      // AI SDK v6: inputTokens includes cached tokens for all providers
      const usage = {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: 800,
          cacheReadTokens: 200,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      }
      if (npm === "@ai-sdk/amazon-bedrock") {
        const result = SessionNs.getUsage({
          model,
          usage,
          metadata: {
            bedrock: {
              usage: {
                cacheWriteInputTokens: 300,
              },
            },
          },
        })

        // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
        expect(result.tokens.input).toBe(500)
        expect(result.tokens.cache.read).toBe(200)
        expect(result.tokens.cache.write).toBe(300)
        // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
        expect(result.tokens.total).toBe(1500)
        return
      }

      const result = SessionNs.getUsage({
        model,
        usage,
        metadata: {
          anthropic: {
            cacheCreationInputTokens: 300,
          },
        },
      })

      // inputTokens (1000) includes cache, so adjusted = 1000 - 200 - 300 = 500
      expect(result.tokens.input).toBe(500)
      expect(result.tokens.cache.read).toBe(200)
      expect(result.tokens.cache.write).toBe(300)
      // total = adjusted (500) + output (500) + cacheRead (200) + cacheWrite (300)
      expect(result.tokens.total).toBe(1500)
    },
  )

  test("extracts cache write tokens from vertex metadata key", () => {
    const model = createModel({ context: 100_000, output: 32_000, npm: "@ai-sdk/google-vertex/anthropic" })
    const result = SessionNs.getUsage({
      model,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        inputTokenDetails: {
          noCacheTokens: 800,
          cacheReadTokens: 200,
          cacheWriteTokens: undefined,
        },
        outputTokenDetails: {
          textTokens: undefined,
          reasoningTokens: undefined,
        },
      },
      metadata: {
        vertex: {
          cacheCreationInputTokens: 300,
        },
      },
    })

    expect(result.tokens.input).toBe(500)
    expect(result.tokens.cache.read).toBe(200)
    expect(result.tokens.cache.write).toBe(300)
  })
})

// Characterization for the extracted pure builder: pins the exact auto-continue
// text (overflow wording, media wording, pending-todo badges) against drift.
describe("autoContinueText", () => {
  const CONTINUE =
    "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed."

  test("plain continue with no overflow and no todos", () => {
    expect(SessionCompaction.autoContinueText({ overflow: false, hasMedia: false })).toBe(CONTINUE)
  })

  test("overflow wording without media", () => {
    const text = SessionCompaction.autoContinueText({ overflow: true, hasMedia: false })
    expect(text).toStartWith(
      "The previous request exceeded the provider's size limit. The conversation was compacted to fit within context limits.\n\n",
    )
    expect(text.endsWith(CONTINUE)).toBe(true)
  })

  test("overflow wording with media mentions removed attachments", () => {
    const text = SessionCompaction.autoContinueText({ overflow: true, hasMedia: true })
    expect(text).toStartWith("The previous request exceeded the provider's size limit due to large media attachments.")
    expect(text).toContain("attachments were too large to process")
    expect(text.endsWith(CONTINUE)).toBe(true)
  })

  test("no overflow wording when overflow is false even with media", () => {
    const text = SessionCompaction.autoContinueText({ overflow: false, hasMedia: true })
    expect(text).toBe(CONTINUE)
  })

  test("pending todos rendered with priority and status badges", () => {
    const todos = [
      { content: "fix bug", priority: "high", status: "pending" },
      { content: "write docs", priority: "low", status: "in_progress" },
      { content: "refactor", priority: "medium", status: "pending" },
    ] as Todo.Info[]
    const text = SessionCompaction.autoContinueText({ overflow: false, hasMedia: false, todos })
    expect(text).toBe(
      CONTINUE + "\n\nPending todos:\n" + "- [H] fix bug\n" + "- [L] [IN PROGRESS] write docs\n" + "- [M] refactor",
    )
  })

  test("completed and cancelled todos are excluded", () => {
    const todos = [
      { content: "done thing", priority: "high", status: "completed" },
      { content: "dropped thing", priority: "high", status: "cancelled" },
      { content: "kept thing", priority: "medium", status: "pending" },
    ] as Todo.Info[]
    const text = SessionCompaction.autoContinueText({ overflow: false, hasMedia: false, todos })
    expect(text).toContain("kept thing")
    expect(text).not.toContain("done thing")
    expect(text).not.toContain("dropped thing")
  })
})

describe("compaction.shared", () => {
  function sharedMsg(role: "user" | "assistant"): MessageV2.WithParts {
    const info =
      role === "user"
        ? ({
            id: MessageID.ascending(),
            role: "user",
            sessionID: SessionID.make("ses_test"),
            time: { created: Date.now() },
          } as MessageV2.User)
        : ({
            id: MessageID.ascending(),
            role: "assistant",
            sessionID: SessionID.make("ses_test"),
            time: { created: Date.now() },
          } as MessageV2.Assistant)
    return { info, parts: [{ type: "text", text: "body" } as MessageV2.Part] }
  }

  function userTurnsToMessages(n: number): MessageV2.WithParts[] {
    const out: MessageV2.WithParts[] = []
    for (let i = 0; i < n; i++) {
      out.push(sharedMsg("user"))
      out.push(sharedMsg("assistant"))
    }
    return out
  }

  test("planTail keeps newest turns within budget and splits the oldest kept turn", async () => {
    const messages = userTurnsToMessages(3)
    // Each turn (user+assistant) costs 20; budget retains one assistant tail message.
    const result = await Effect.runPromise(
      CompactionShared.planTail({
        messages,
        tailTurns: 2,
        budget: 15,
        estimate: (slice) => Effect.succeed(slice.length * 10),
      }),
    )
    expect(result.tail_start_id).toBe(messages[5]!.info.id)
    expect(result.head).toHaveLength(5)
    expect(result.fallback).toBe(false)
  })

  test("planTail returns full history when tailTurns is disabled", async () => {
    const messages = userTurnsToMessages(2)
    const result = await Effect.runPromise(
      CompactionShared.planTail({
        messages,
        tailTurns: 0,
        budget: 0,
        estimate: () => Effect.succeed(10),
      }),
    )
    expect(result.head).toBe(messages)
    expect(result.tail_start_id).toBeUndefined()
    expect(result.fallback).toBe(false)
  })

  test("planTail ignores compaction markers and continue prompts when finding turns", async () => {
    const messages = userTurnsToMessages(1)
    messages.push({
      info: {
        id: MessageID.ascending(),
        role: "user",
        sessionID: SessionID.make("ses_test"),
        time: { created: Date.now() },
      } as MessageV2.User,
      parts: [
        {
          type: "text",
          synthetic: true,
          metadata: CompactionTrigger.COMPACTION_CONTINUE_METADATA,
          text: "Continue if you have next steps",
        } as unknown as MessageV2.Part,
      ],
    })
    const result = await Effect.runPromise(
      CompactionShared.planTail({
        messages,
        tailTurns: 2,
        budget: 1000,
        estimate: (slice) => Effect.succeed(slice.length * 10),
      }),
    )
    // Only the single real user turn exists, so the whole history is retained as tail.
    expect(result.head).toBe(messages)
    expect(result.tail_start_id).toBeUndefined()
  })

  test("planTail falls back to summarizing everything when the budget retains nothing", async () => {
    const messages = userTurnsToMessages(3)
    const result = await Effect.runPromise(
      CompactionShared.planTail({
        messages,
        tailTurns: 2,
        budget: 5,
        estimate: (slice) => Effect.succeed(slice.length * 10),
      }),
    )
    expect(result.head).toBe(messages)
    expect(result.tail_start_id).toBeUndefined()
    expect(result.fallback).toBe(true)
  })

  test("planHead drops oldest messages until the head fits the summarizer capacity", async () => {
    const head = Array.from({ length: 5 }, () => sharedMsg("assistant"))
    const result = await Effect.runPromise(
      CompactionShared.planHead({
        head,
        promptTokens: 50,
        summarizerCapacity: 400,
        toolOutputMaxChars: 1000,
        estimate: (slice) => Effect.succeed(slice.length * 100),
      }),
    )
    expect(result.dropped).toBe(2)
    expect(result.head).toHaveLength(3)
    expect(result.headTokens).toBe(300)
    expect(result.toolOutputMaxChars).toBe(1000)
  })

  test("planHead halves toolOutputMaxChars when messages alone still overflow", async () => {
    const head = Array.from({ length: 2 }, () => sharedMsg("assistant"))
    const result = await Effect.runPromise(
      CompactionShared.planHead({
        head,
        promptTokens: 50,
        summarizerCapacity: 200,
        toolOutputMaxChars: 500,
        // Overflowing unless tool output is capped to <= 250 chars.
        estimate: (_slice, toolOutputMaxChars) => Effect.succeed(toolOutputMaxChars <= 250 ? 100 : 10_000),
      }),
    )
    expect(result.dropped).toBe(1)
    expect(result.head).toHaveLength(1)
    expect(result.toolOutputMaxChars).toBe(250)
    expect(result.headTokens).toBe(100)
  })

  test("planHead is a no-op when the head fits", async () => {
    const head = Array.from({ length: 3 }, () => sharedMsg("assistant"))
    const result = await Effect.runPromise(
      CompactionShared.planHead({
        head,
        promptTokens: 10,
        summarizerCapacity: 100_000,
        toolOutputMaxChars: 1000,
        estimate: (slice) => Effect.succeed(slice.length * 10),
      }),
    )
    expect(result.dropped).toBe(0)
    expect(result.head).toHaveLength(3)
    expect(result.head[0]).toBe(head[0])
    expect(result.head[2]).toBe(head[2])
    expect(result.toolOutputMaxChars).toBe(1000)
  })

  test("planHead passes a fresh array reference on each drop (memo-safe)", async () => {
    const head = Array.from({ length: 4 }, () => sharedMsg("assistant"))
    const seen: MessageV2.WithParts[][] = []
    const result = await Effect.runPromise(
      CompactionShared.planHead({
        head,
        promptTokens: 0,
        summarizerCapacity: 100,
        toolOutputMaxChars: 1000,
        estimate: (slice) => {
          seen.push(slice)
          return Effect.succeed(slice.length * 100)
        },
      }),
    )
    // 400 > 100 → drop → 300 > 100 → drop → 200 > 100 → drop → 100 ≤ 100 stop.
    expect(result.dropped).toBe(3)
    expect(result.head).toHaveLength(1)
    // Identity-memoizing estimate callbacks (compaction.ts estimateHead) rely
    // on each drop handing them a distinct array; a mutated shared reference
    // would make the memo return the pre-drop token count for every iteration.
    expect(new Set(seen).size).toBe(seen.length)
  })
})
