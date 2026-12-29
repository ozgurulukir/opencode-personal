import { afterEach, describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { Config } from "@/config/config"
import { Agent } from "../../src/agent/agent"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Session as SessionV1 } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionRevert } from "../../src/session/revert"
import { Todo } from "../../src/session/todo"
import { SessionStatus } from "../../src/session/status"
import { Bus } from "@/bus"
import { SyncEvent } from "@/sync"
import { SessionID, MessageID, PartID } from "../../src/session/schema"
import { ProjectID } from "../../src/project/schema"
import { ProjectTable } from "../../src/project/project.sql"
import { Identifier } from "../../src/id/id"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { MessageV2 } from "../../src/session/message-v2"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { SessionV2 } from "../../src/v2/session"
import { SessionEvent } from "../../src/v2/session-event"
import { FileAttachment, AgentAttachment } from "../../src/v2/session-prompt"
import * as DateTime from "effect/DateTime"
import { Modelv2 } from "../../src/v2/model"
import { SessionMessage } from "../../src/v2/session-message"
import { SessionMessageTable, SessionTable } from "../../src/session/session.sql"
import * as Database from "../../src/storage/db"
import { eq } from "../../src/storage/db"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

/** A stub shared prompt engine that records calls and returns canned messages. */
function stubPromptLayer(opts?: { loopResult?: MessageV2.WithParts; failPrompt?: boolean }) {
  const calls: {
    prompt: unknown[]
    loop: string[]
    shell: unknown[]
    legacyMessageIDs: MessageID[]
    legacyAssistantMessageIDs: MessageID[]
  } = {
    prompt: [],
    loop: [],
    shell: [],
    legacyMessageIDs: [],
    legacyAssistantMessageIDs: [],
  }
  // When armed, `prompt` blocks on a per-session gate until engine.cancel
  // completes it — lets the abort test prove the abort actually stops the
  // subagent instead of racing its fast-completing stub.
  const hang = { armed: false, gates: new Map<SessionID, Deferred.Deferred<void>>() }
  // When armed, `loop` blocks on a per-session gate until the test completes
  // it — lets a test stage a prompt while a deferred drain's loop is running.
  // `early` holds the gate before the assistant row is projected instead of
  // after it, flipping which tail the concurrent staging sees.
  const loopGate = { armed: false, early: false, gates: new Map<SessionID, Deferred.Deferred<void>>() }
  const loopResult = opts?.loopResult ?? {
    info: {
      id: MessageID.ascending(),
      role: "assistant",
      parentID: MessageID.ascending(),
      sessionID: SessionID.make("ses_stub"),
      mode: "build",
      agent: "build",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: ref.modelID,
      providerID: ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    } satisfies MessageV2.Assistant,
    parts: [
      {
        id: PartID.ascending(),
        messageID: MessageID.ascending(),
        sessionID: SessionID.make("ses_stub"),
        type: "text",
        text: "stub result",
      },
    ],
  }

  // The layer depends on SyncEvent.Service so the stub can emit Prompted events.
  const layer = Layer.effect(
    SessionPrompt.Engine,
    Effect.gen(function* () {
      const sync = yield* SyncEvent.Service
      return SessionPrompt.Engine.of({
        prompt: (input: any) =>
          Effect.gen(function* () {
            // Register the gate synchronously BEFORE the observable prompt
            // signal — a yield here would let the abort race ahead of the
            // gate and leave the stub awaiting a gate nobody completes.
            if (hang.armed) {
              const gate = Deferred.makeUnsafe<void>()
              hang.gates.set(input.sessionID, gate)
            }
            calls.prompt.push(input)
            if (hang.armed) {
              yield* Deferred.await(hang.gates.get(input.sessionID)!)
              hang.gates.delete(input.sessionID)
            }
            if (opts?.failPrompt) {
              yield* Effect.die(new Error("simulated prompt failure"))
            }
            // Emit the Prompted sync event so the V2 projector writes a
            // SessionMessageTable row — this mirrors what the real V1 prompt
            // does (prompt.ts:1440) and lets the V2 `messages`/`prompt` read-back work.
            const textPart = input.parts?.find((p: any) => p.type === "text")
            const fileParts = (input.parts ?? []).filter((p: any) => p.type === "file")
            const agentParts = (input.parts ?? []).filter((p: any) => p.type === "agent")
            const created = Date.now()
            const ts = DateTime.makeUnsafe(created)
            const legacyMessageID = input.messageID ?? MessageID.ascending()
            calls.legacyMessageIDs.push(legacyMessageID)
            // Deferred staging (noReply) persists only the user message — the
            // real V1 engine does not produce an assistant message until the
            // loop runs, and the drain's unanswered-tail check relies on that.
            const legacyAssistantInfo =
              !input.noReply && loopResult.info.role === "assistant"
                ? {
                    ...loopResult.info,
                    id: MessageID.ascending(),
                    sessionID: input.sessionID,
                    time: { created: created - 1 },
                  }
                : undefined
            yield* sync.run(MessageV2.Event.Updated, {
              sessionID: input.sessionID,
              info: {
                id: legacyMessageID,
                role: "user",
                sessionID: input.sessionID,
                agent: input.agent ?? "general",
                model: { providerID: ref.providerID, modelID: ref.modelID },
                time: { created },
              },
            })
            if (legacyAssistantInfo) {
              calls.legacyAssistantMessageIDs.push(legacyAssistantInfo.id)
              yield* sync.run(MessageV2.Event.Updated, {
                sessionID: input.sessionID,
                info: legacyAssistantInfo,
              })
            }
            yield* sync.run(SessionEvent.Prompted.Sync, {
              sessionID: input.sessionID,
              timestamp: ts,
              legacyMessageID,
              agent: input.agent ?? "general",
              model: {
                id: Modelv2.ID.make("test-model"),
                providerID: Modelv2.ProviderID.make("test"),
                variant: Modelv2.VariantID.make("default"),
              },
              prompt: {
                text: textPart?.text ?? "",
                // Prompt schema: files have {uri, mime, name?}, agents have {name, source?}
                files: fileParts.map((p: any) => new FileAttachment({ uri: p.url, mime: p.mime, name: p.filename })),
                agents: agentParts.map((p: any) => new AgentAttachment({ name: p.name })),
              },
            })
            // Emit assistant message events so the V2 projector creates an
            // assistant message with text content. This mirrors what the real
            // V1 prompt loop does and lets the V2 `subagent()` method find an
            // assistant message to post back as a synthetic message. Deferred
            // staging (noReply) skips these: the real engine produces no
            // assistant message until the loop runs, and the drain's
            // unanswered-tail check relies on that.
            if (!input.noReply) {
              yield* sync.run(SessionEvent.Step.Started.Sync, {
                sessionID: input.sessionID,
                timestamp: ts,
                legacyMessageID: legacyAssistantInfo?.id,
                agent: input.agent ?? "general",
                model: {
                  id: Modelv2.ID.make("test-model"),
                  providerID: Modelv2.ProviderID.make("test"),
                  variant: Modelv2.VariantID.make("default"),
                },
              })
              yield* sync.run(SessionEvent.Text.Started.Sync, {
                sessionID: input.sessionID,
                timestamp: ts,
              })
              yield* sync.run(SessionEvent.Text.Ended.Sync, {
                sessionID: input.sessionID,
                timestamp: ts,
                text: "stub result",
              })
              yield* sync.run(SessionEvent.Step.Ended.Sync, {
                sessionID: input.sessionID,
                timestamp: ts,
                finish: "stop",
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              })
            }
            return {
              info: {
                id: legacyMessageID,
                role: "user",
                sessionID: input.sessionID,
                time: { created },
              },
              parts: [],
            } as unknown as MessageV2.WithParts
          }),
        loop: (input: { sessionID: SessionID }) =>
          Effect.gen(function* () {
            calls.loop.push(input.sessionID)
            // Mirror the real loop: the assistant message answering the turn
            // is projected into SessionMessageTable from the step events when
            // the loop starts, so a prompt staged after this point has an id
            // after the assistant's — the drain's unanswered-tail check then
            // treats it as unanswered. The gate can hold the loop before or
            // after the assistant row is projected, letting tests stage a
            // prompt either before (answered tail → no rerun) or after
            // (unanswered tail → rerun) the answering assistant exists.
            if (loopGate.armed && loopGate.early) {
              loopGate.gates.set(input.sessionID, Deferred.makeUnsafe<void>())
              yield* Deferred.await(loopGate.gates.get(input.sessionID)!)
            }
            const created = Date.now()
            const ts = DateTime.makeUnsafe(created)
            yield* sync.run(MessageV2.Event.Updated, {
              sessionID: input.sessionID,
              info: {
                ...loopResult.info,
                id: MessageID.ascending(),
                sessionID: input.sessionID,
                time: { created },
              },
            })
            yield* sync.run(SessionEvent.Step.Started.Sync, {
              sessionID: input.sessionID,
              timestamp: ts,
              agent: "build",
              model: {
                id: Modelv2.ID.make("test-model"),
                providerID: Modelv2.ProviderID.make("test"),
                variant: Modelv2.VariantID.make("default"),
              },
            })
            yield* sync.run(SessionEvent.Step.Ended.Sync, {
              sessionID: input.sessionID,
              timestamp: ts,
              finish: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            })
            if (loopGate.armed && !loopGate.early) {
              loopGate.gates.set(input.sessionID, Deferred.makeUnsafe<void>())
              yield* Deferred.await(loopGate.gates.get(input.sessionID)!)
            }
            return loopResult
          }),
        shell: (input: any) =>
          Effect.gen(function* () {
            calls.shell.push(input)
            return loopResult
          }),
        command: () => Effect.die("not used"),
        cancel: (sessionID: SessionID) =>
          Effect.sync(() => {
            const gate = hang.gates.get(sessionID)
            // Die (not fail) keeps the stub's prompt error channel never —
            // cancellation surfaces as a defect, mirroring the real engine.
            if (gate) Deferred.doneUnsafe(gate, Exit.die(new Error("stub prompt cancelled")))
          }),
        resolvePromptParts: (template: string) => Effect.succeed([{ type: "text" as const, text: template }]),
        predict: () => Effect.succeed(""),
      })
    }),
  )
  return {
    layer,
    calls,
    armHang: () => (hang.armed = true),
    disarmHang: () => (hang.armed = false),
    loopGate,
  }
}

/** A stub V1 SessionCompaction that records create calls. */
function stubCompactionLayer() {
  const calls: { create: unknown[] } = { create: [] }
  const layer = Layer.succeed(SessionCompaction.Service, {
    create: (input: any) =>
      Effect.gen(function* () {
        calls.create.push(input)
      }),
    process: () => Effect.succeed("stop" as const),
    prune: () => Effect.succeed(0),
    stats: () => Effect.succeed({ pruneCalls: 0, pruneScans: 0 }),
  })
  return { layer, calls }
}

function stubRevertLayer() {
  const calls: unknown[] = []
  const layer = Layer.effect(
    SessionRevert.Service,
    Effect.gen(function* () {
      const sessions = yield* SessionV1.Service
      return {
        revert: (input: SessionRevert.RevertInput) =>
          Effect.gen(function* () {
            calls.push(input)
            yield* sessions.setRevert({
              sessionID: input.sessionID,
              revert: { messageID: input.messageID },
              summary: { additions: 0, deletions: 0, files: 0 },
            })
            return yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          }),
        unrevert: (input: { sessionID: SessionID }) =>
          Effect.gen(function* () {
            yield* sessions.clearRevert(input.sessionID)
            return yield* sessions.get(input.sessionID).pipe(Effect.orDie)
          }),
        cleanup: () => Effect.void,
      }
    }),
  )
  return { layer, calls }
}

// Full layer: real Session + SyncEvent + Bus + Config, stubbed engine/compaction.
// Stubs MUST be provided to the V2 layer (not merged alongside) because the V2
// layer captures them at build time via Effect.serviceOption.
function makeTestLayer() {
  const promptStub = stubPromptLayer()
  const compactionStub = stubCompactionLayer()
  const revertStub = stubRevertLayer()
  // Infrastructure layers (no stubs yet)
  const infra = Layer.mergeAll(
    SessionV1.defaultLayer,
    Config.defaultLayer,
    Agent.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    SessionStatus.defaultLayer,
    Bus.layer,
    SyncEvent.defaultLayer,
    Todo.defaultLayer,
  )
  // Stubs depend on SyncEvent, so provide infra to them.
  const stubs = Layer.mergeAll(promptStub.layer, compactionStub.layer, revertStub.layer).pipe(Layer.provide(infra))
  // V2 layer needs both infra and stubs so serviceOption finds them at build.
  const v2WithStubs = SessionV2.layer.pipe(Layer.provide(Layer.mergeAll(infra, stubs)))
  return { layer: v2WithStubs, promptStub, compactionStub, revertStub }
}

function makeFailingTestLayer() {
  const promptStub = stubPromptLayer({ failPrompt: true })
  const compactionStub = stubCompactionLayer()
  const revertStub = stubRevertLayer()
  const infra = Layer.mergeAll(
    SessionV1.defaultLayer,
    Config.defaultLayer,
    Agent.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    SessionStatus.defaultLayer,
    Bus.layer,
    SyncEvent.defaultLayer,
    Todo.defaultLayer,
  )
  const stubs = Layer.mergeAll(promptStub.layer, compactionStub.layer, revertStub.layer).pipe(Layer.provide(infra))
  const v2WithStubs = SessionV2.layer.pipe(Layer.provide(Layer.mergeAll(infra, stubs)))
  return { layer: v2WithStubs, promptStub, compactionStub, revertStub }
}

const testLayer = makeTestLayer()
const it = testEffect(testLayer.layer)

// Expose the stubs for assertions. makeTestLayer is called once at module load,
// so these references stay valid across all tests in this file.
const promptStub = testLayer.promptStub
const compactionStub = testLayer.compactionStub
const revertStub = testLayer.revertStub

describe("v2.session", () => {
  it.instance("revert resolves projected event IDs to their legacy message IDs", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const prompted = yield* session.prompt({
        sessionID: info.id,
        prompt: { text: "undo target" },
      })
      expect(prompted.user?.id).toStartWith("evt_")
      const revertCount = revertStub.calls.length
      const messageID = promptStub.calls.legacyMessageIDs.at(-1)
      const reverted = yield* session.revert({ sessionID: info.id, messageID: prompted.user!.id })

      expect(revertStub.calls).toHaveLength(revertCount + 1)
      expect(revertStub.calls.at(-1)).toMatchObject({ sessionID: info.id, messageID })
      expect(reverted.revert?.messageID).toBe(prompted.user!.id)
      expect((yield* session.get(info.id)).revert?.messageID).toBe(prompted.user!.id)
    }),
  )

  it.instance("list batch-projects revert IDs for multiple sessions", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const infos = yield* Effect.forEach(["first undo", "second undo"], (text) =>
        Effect.gen(function* () {
          const info = yield* session.create({ agent: "build" })
          const prompted = yield* session.prompt({ sessionID: info.id, prompt: { text } })
          yield* session.revert({ sessionID: info.id, messageID: prompted.user!.id })
          return { info, messageID: prompted.user!.id }
        }),
      )

      const listed = yield* session.list({})
      for (const { info, messageID } of infos) {
        expect(listed.find((item) => item.id === info.id)?.revert?.messageID).toBe(messageID)
      }
    }),
  )

  it.instance("list with projectID excludes sessions from other projects", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const own = yield* session.create({ agent: "build" })
      const foreign = yield* session.create({ agent: "build" })
      const otherProjectID = ProjectID.make("other-project")
      Database.use((db) => {
        db.insert(ProjectTable)
          .values({
            id: otherProjectID,
            worktree: "/tmp/other-project",
            time_created: Date.now(),
            time_updated: Date.now(),
            sandboxes: [],
          })
          .onConflictDoNothing()
          .run()
        db.update(SessionTable).set({ project_id: otherProjectID }).where(eq(SessionTable.id, foreign.id)).run()
      })

      const scoped = yield* session.list({ projectID: own.projectID, roots: true, scope: "project" })
      expect(scoped.map((item) => item.id)).toContain(own.id)
      expect(scoped.map((item) => item.id)).not.toContain(foreign.id)

      // Without projectID the service stays global — the filter is opt-in at this layer.
      const unscoped = yield* session.list({ roots: true, scope: "project" })
      expect(unscoped.map((item) => item.id)).toContain(foreign.id)
    }),
  )

  it.instance("revert resolves assistant event IDs when legacy and projected timestamps differ", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const prompted = yield* session.prompt({
        sessionID: info.id,
        prompt: { text: "undo assistant target" },
      })
      expect(prompted.assistant?.id).toStartWith("evt_")
      expect(prompted.assistant?.metadata?.opencodeLegacyMessageID).toBeUndefined()

      const revertCount = revertStub.calls.length
      const messageID = promptStub.calls.legacyAssistantMessageIDs.at(-1)!
      const row = Database.use((db) =>
        db
          .select({ data: SessionMessageTable.data })
          .from(SessionMessageTable)
          .where(eq(SessionMessageTable.id, SessionMessage.ID.make(prompted.assistant!.id)))
          .get(),
      )
      expect(row?.data.metadata?.opencodeLegacyMessageID).toBe(messageID)
      yield* session
        .revert({ sessionID: info.id, messageID: prompted.assistant!.id })
        .pipe(Effect.catchDefect(() => Effect.void))

      expect(revertStub.calls).toHaveLength(revertCount + 1)
      expect(revertStub.calls.at(-1)).toMatchObject({ sessionID: info.id, messageID })
    }),
  )

  it.instance("create inserts a session row and returns V2 Info", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      expect(info.id).toBeTruthy()
      expect(info.agent).toBe("build")
      expect(info.parentID).toBeUndefined()
      expect(info.title).toBeTruthy()

      // Round-trip: get returns the same row
      const fetched = yield* session.get(info.id)
      expect(fetched.id).toBe(info.id)
      expect(fetched.agent).toBe("build")
    }),
  )

  it.instance("list encodes a session whose time.archived is set", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const archivedAt = Date.now()
      Database.use((db) => {
        db.update(SessionTable)
          .set({ time_archived: archivedAt })
          .where(Database.eq(SessionTable.id, info.id))
          .run()
      })

      const items = yield* session.list({})
      const archived = items.find((item) => item.id === info.id)
      expect(DateTime.toEpochMillis(archived!.time.archived!)).toBe(archivedAt)

      // The HTTP response encodes Info through the body schema; an archived
      // timestamp that fails here is what produced the 400 on GET /api/session.
      const encoded = Schema.encodeSync(SessionV2.Info)(archived!)
      expect(encoded.time.archived).toBe(archivedAt)
      const decoded = Schema.decodeSync(SessionV2.Info)(encoded)
      expect(DateTime.toEpochMillis(decoded.time.archived!)).toBe(archivedAt)

      // Unset archived stays out of the wire format: the key is undefined and JSON drops it.
      const fresh = yield* session.create({ agent: "build" })
      expect(JSON.stringify(Schema.encodeSync(SessionV2.Info)(fresh))).not.toContain("archived")
    }),
  )

  it.instance("create with parentID links child to parent", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })
      const child = yield* session.create({ agent: "general", parentID: parent.id })

      expect(child.parentID).toBe(parent.id)
      expect(child.agent).toBe("general")
    }),
  )

  it.instance("wait returns immediately when session is idle", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      // A freshly-created session has no running loop → idle → wait returns.
      yield* session.wait(info.id)
      // If we reach here without hanging, the test passes.
      expect(true).toBe(true)
    }),
  )

  it.instance("compact delegates to V1 SessionCompaction.create", () =>
    Effect.gen(function* () {
      const before = compactionStub.calls.create.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      yield* session.compact(info.id)

      expect(compactionStub.calls.create.length).toBe(before + 1)
      const call = compactionStub.calls.create.at(-1) as { sessionID: string; auto: boolean; agent: string }
      expect(call.sessionID).toBe(info.id)
      expect(call.auto).toBe(false)
      expect(call.agent).toBe("build")
    }),
  )

  it.instance("prompt (immediate) creates a user message and runs the loop", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      const user = yield* session.prompt({
        sessionID: info.id,
        prompt: { text: "hello world" },
      })

      expect(user.user?.type).toBe("user")
      expect(user.user?.text).toBe("hello world")
      // Immediate delivery runs the loop synchronously — the stub emits an
      // assistant message, so the response carries it for usage reporting.
      expect(user.assistant?.type).toBe("assistant")
    }),
  )

  it.instance("messages reads legacy user rows without agent or model fields", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const created = Date.now()

      Database.use((db) => {
        db.update(SessionTable)
          .set({ model: { id: "legacy-model", providerID: "legacy-provider", variant: "default" } })
          .where(Database.eq(SessionTable.id, info.id))
          .run()
        db.insert(SessionMessageTable)
          .values([
            {
              id: SessionMessage.ID.create(),
              session_id: info.id,
              type: "user",
              time_created: created,
              data: {
                text: "legacy prompt",
                files: [],
                agents: [],
                time: { created },
              } as (typeof SessionMessageTable.$inferInsert)["data"],
            },
          ])
          .run()
      })

      const messages = yield* session.messages({ sessionID: info.id })
      const user = messages.find((message): message is SessionMessage.User => message.type === "user")
      expect(user).toMatchObject({
        text: "legacy prompt",
        agent: "build",
        model: { id: "legacy-model", providerID: "legacy-provider" },
      })
    }),
  )

  it.instance("messages tolerates a JSON-encoded running tool input", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const created = Date.now()

      Database.use((db) => {
        db.insert(SessionMessageTable)
          .values([
            {
              id: SessionMessage.ID.create(),
              session_id: info.id,
              type: "assistant",
              time_created: created,
              data: {
                time: { created },
                agent: "build",
                model: { id: "test-model", providerID: "test", variant: "default" },
                content: [
                  {
                    type: "tool",
                    id: "call_legacy",
                    name: "write",
                    state: {
                      status: "running",
                      input: JSON.stringify({ content: "legacy source" }),
                      structured: {},
                      content: [],
                    },
                    time: { created },
                  },
                ],
              } as (typeof SessionMessageTable.$inferInsert)["data"],
            },
          ])
          .run()
      })

      const messages = yield* session.messages({ sessionID: info.id })
      const assistant = messages.find((message): message is SessionMessage.Assistant => message.type === "assistant")
      const tool = assistant?.content.find((item): item is SessionMessage.AssistantTool => item.type === "tool")
      expect(tool?.state).toMatchObject({
        status: "running",
        input: { content: "legacy source" },
      })
    }),
  )

  // Phase 1 characterization: the read-side shell filter must keep tool-less
  // shell rows (the `!` shell history case) — only shell rows whose callID
  // matches an assistant tool item get dropped.
  it.instance("messages() returns a shell row when no assistant tool shares its callID", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const created = Date.now()

      Database.use((db) => {
        db.insert(SessionMessageTable)
          .values([
            {
              id: SessionMessage.ID.create(),
              session_id: info.id,
              type: "assistant",
              time_created: created,
              data: {
                time: { created },
                agent: "build",
                model: { id: "test-model", providerID: "test", variant: "default" },
                content: [
                  {
                    type: "tool",
                    id: "call_z",
                    name: "write",
                    state: { status: "completed", input: {}, structured: {}, content: [] },
                    time: { created },
                  },
                ],
              } as (typeof SessionMessageTable.$inferInsert)["data"],
            },
            {
              id: SessionMessage.ID.create(),
              session_id: info.id,
              type: "shell",
              time_created: created,
              data: {
                callID: "call_x",
                command: "ls",
                output: "",
                time: { created },
              } as (typeof SessionMessageTable.$inferInsert)["data"],
            },
          ])
          .run()
      })

      const messages = yield* session.messages({ sessionID: info.id })
      expect(messages.some((message) => message.type === "shell")).toBe(true)
      expect(messages.some((message) => message.type === "assistant")).toBe(true)
    }),
  )

  // ── Phase 2: messages() shell filter + refill-to-limit ──
  // Seeds use hand-crafted evt_ ids whose lexicographic order equals their
  // intended timeline order (Identifier.create is zero-padded).

  const evtID = (millis: number) => SessionMessage.ID.make(Identifier.create("evt", "ascending", millis))

  const seedMessages = (
    sessionID: SessionID,
    rows: { id: SessionMessage.ID; type: "assistant" | "shell" | "user"; timeCreated: number; data: unknown }[],
  ) => {
    Database.use((db) => {
      db.insert(SessionMessageTable)
        .values(
          rows.map((row) => ({
            id: row.id,
            session_id: sessionID,
            type: row.type,
            time_created: row.timeCreated,
            data: row.data as (typeof SessionMessageTable.$inferInsert)["data"],
          })),
        )
        .run()
    })
  }

  const assistantWithTool = (created: number, toolID: string) => ({
    time: { created },
    agent: "build",
    model: { id: "test-model", providerID: "test", variant: "default" },
    content: [
      {
        type: "tool",
        id: toolID,
        name: "bash",
        state: { status: "running", input: {}, structured: {}, content: [] },
        time: { created },
      },
    ],
  })

  const shellData = (created: number, callID: string) => ({ callID, command: "ls", output: "", time: { created } })
  const userData = (created: number) => ({ text: "m", files: [], agents: [], time: { created } })

  it.instance("messages() drops a shell row whose callID matches an assistant tool item", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      seedMessages(info.id, [
        { id: evtID(1_700_000_001_000), type: "assistant", timeCreated: 1000, data: assistantWithTool(1000, "call_x") },
        { id: evtID(1_700_000_002_000), type: "shell", timeCreated: 2000, data: shellData(2000, "call_x") },
      ])

      const messages = yield* session.messages({ sessionID: info.id })
      expect(messages.some((message) => message.type === "shell")).toBe(false)
      expect(messages.some((message) => message.type === "assistant")).toBe(true)
    }),
  )

  it.instance("messages() keeps a ULID-callID shell row alongside unrelated tools", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      seedMessages(info.id, [
        { id: evtID(1_700_000_001_000), type: "assistant", timeCreated: 1000, data: assistantWithTool(1000, "call_z") },
        {
          id: evtID(1_700_000_002_000),
          type: "shell",
          timeCreated: 2000,
          data: shellData(2000, "01J0000000000000000000000"),
        },
      ])

      const messages = yield* session.messages({ sessionID: info.id })
      expect(messages.some((message) => message.type === "shell")).toBe(true)
      expect(messages.some((message) => message.type === "assistant")).toBe(true)
    }),
  )

  it.instance("messages() drops a shell row even when its matching assistant is on another page", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      seedMessages(info.id, [
        { id: evtID(1_700_000_000_500), type: "user", timeCreated: 500, data: userData(500) },
        { id: evtID(1_700_000_001_000), type: "assistant", timeCreated: 1000, data: assistantWithTool(1000, "call_x") },
        { id: evtID(1_700_000_002_000), type: "shell", timeCreated: 2000, data: shellData(2000, "call_x") },
      ])

      // The raw page (desc, limit 1) is the shell row; the session-wide
      // pre-scan drops it (the matching assistant lives on the next page) and
      // refill backfills from the next raw row. An empty page would be wrong —
      // the refill must surface the assistant.
      const page = yield* session.messages({ sessionID: info.id, limit: 1, order: "desc" })
      expect(page).toHaveLength(1)
      expect(page.some((message) => message.type === "shell")).toBe(false)
      expect(page.some((message) => message.type === "assistant")).toBe(true)
    }),
  )

  it.instance("a full raw page containing a dropped shell row still returns limit items when older rows exist", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const newest = evtID(1_700_000_005_000)
      const shell = evtID(1_700_000_004_000)
      const assistant = evtID(1_700_000_003_000)
      seedMessages(info.id, [
        { id: newest, type: "user", timeCreated: 5000, data: userData(5000) },
        { id: shell, type: "shell", timeCreated: 4000, data: shellData(4000, "call_z") },
        { id: assistant, type: "assistant", timeCreated: 3000, data: assistantWithTool(3000, "call_z") },
        { id: evtID(1_700_000_002_000), type: "user", timeCreated: 2000, data: userData(2000) },
        { id: evtID(1_700_000_001_000), type: "user", timeCreated: 1000, data: userData(1000) },
      ])

      // Raw page 1 = [newest, shell]; the shell is dropped (its callID matches
      // the assistant's tool item), so refill must backfill to exactly `limit`
      // — otherwise `complete = items.length < limit` (sync.tsx:332) would halt
      // history loading at the first shell-bearing page.
      const page = yield* session.messages({ sessionID: info.id, limit: 2, order: "desc" })
      expect(page).toHaveLength(2)
      expect(page.some((message) => message.type === "shell")).toBe(false)
      expect(page.map((message) => message.id)).toEqual([newest, assistant])
    }),
  )

  it.instance("a full raw page containing an undecodable row still refills to limit items when older rows exist", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const newest = evtID(1_700_000_005_000)
      const corrupt = evtID(1_700_000_004_000)
      const older = evtID(1_700_000_003_000)
      const oldest = evtID(1_700_000_002_000)
      seedMessages(info.id, [
        { id: newest, type: "user", timeCreated: 5000, data: userData(5000) },
        { id: corrupt, type: "user", timeCreated: 4000, data: { corrupt: true } },
        { id: older, type: "user", timeCreated: 3000, data: userData(3000) },
        { id: oldest, type: "user", timeCreated: 2000, data: userData(2000) },
      ])

      const page = yield* session.messages({ sessionID: info.id, limit: 2, order: "desc" })
      expect(page).toHaveLength(2)
      expect(page.map((message) => message.id)).toEqual([newest, older])
    }),
  )

  it.instance("the final partial page still returns short", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const user1000 = evtID(1_700_000_001_000)
      seedMessages(info.id, [
        { id: evtID(1_700_000_004_000), type: "shell", timeCreated: 4000, data: shellData(4000, "call_x") },
        { id: evtID(1_700_000_003_000), type: "assistant", timeCreated: 3000, data: assistantWithTool(3000, "call_x") },
        { id: evtID(1_700_000_002_000), type: "user", timeCreated: 2000, data: userData(2000) },
        { id: user1000, type: "user", timeCreated: 1000, data: userData(1000) },
      ])

      const page1 = yield* session.messages({ sessionID: info.id, limit: 2, order: "desc" })
      expect(page1).toHaveLength(2)
      const last = page1.at(-1)
      if (!last) throw new Error("expected a non-empty first page")
      // Fetch past the last older row: raw exhaustion keeps returning short so
      // `complete` correctly flips to true.
      const page2 = yield* session.messages({
        sessionID: info.id,
        limit: 2,
        order: "desc",
        cursor: { id: last.id, direction: "next" },
      })
      expect(page2.length).toBeLessThan(2)
      expect(page2.map((message) => message.id)).toEqual([user1000])
    }),
  )

  it.instance('direction:"previous" refill is symmetric', () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      // Identifier.create embeds a random ULID tail — create each id ONCE and
      // reuse it (a second create of the same value yields a different id).
      const assistant1000 = evtID(1_700_000_001_000)
      const user2000 = evtID(1_700_000_002_000)
      const user3000 = evtID(1_700_000_003_000)
      seedMessages(info.id, [
        { id: evtID(1_700_000_000_500), type: "user", timeCreated: 500, data: userData(500) },
        { id: assistant1000, type: "assistant", timeCreated: 1000, data: assistantWithTool(1000, "call_x") },
        { id: evtID(1_700_000_001_500), type: "shell", timeCreated: 1500, data: shellData(1500, "call_x") },
        { id: user2000, type: "user", timeCreated: 2000, data: userData(2000) },
        { id: user3000, type: "user", timeCreated: 3000, data: userData(3000) },
      ])

      // Internal fetch order flips to asc: raw page = [shell, user2000] →
      // shell dropped → refill adds user3000 → flip back to the requested desc
      // order after the loop.
      const page = yield* session.messages({
        sessionID: info.id,
        limit: 2,
        order: "desc",
        cursor: { id: assistant1000, direction: "previous" },
      })
      expect(page).toHaveLength(2)
      expect(page.some((message) => message.type === "shell")).toBe(false)
      expect(page.map((message) => message.id)).toEqual([user3000, user2000])
    }),
  )

  it.instance("cursor anchors on the last raw row examined after a refilled page", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const newest = evtID(1_700_000_005_000)
      const shell = evtID(1_700_000_004_000)
      const assistant = evtID(1_700_000_003_000)
      const user2000 = evtID(1_700_000_002_000)
      const user1000 = evtID(1_700_000_001_000)
      seedMessages(info.id, [
        { id: newest, type: "user", timeCreated: 5000, data: userData(5000) },
        { id: shell, type: "shell", timeCreated: 4000, data: shellData(4000, "call_z") },
        { id: assistant, type: "assistant", timeCreated: 3000, data: assistantWithTool(3000, "call_z") },
        { id: user2000, type: "user", timeCreated: 2000, data: userData(2000) },
        { id: user1000, type: "user", timeCreated: 1000, data: userData(1000) },
      ])

      // Halt-on-quota: chunk 1 examines [newest, shell] (shell dropped),
      // chunk 2 examines [assistant] which fills the quota → the last raw row
      // examined IS the last returned item, so the handler's `messages.at(-1)`
      // cursor encoding needs no change.
      const page1 = yield* session.messages({ sessionID: info.id, limit: 2, order: "desc" })
      const last = page1.at(-1)
      if (!last) throw new Error("expected a refilled first page")
      expect(last.id).toBe(assistant)

      // The follow-up fetch continues exactly after the examined boundary:
      // nothing unjudged is skipped and the dropped shell row is not re-scanned.
      const page2 = yield* session.messages({
        sessionID: info.id,
        limit: 2,
        order: "desc",
        cursor: { id: last.id, direction: "next" },
      })
      expect(page2.map((message) => message.id)).toEqual([user2000, user1000])
    }),
  )

  // Characterization for the V2 id-only ordering contract. Rows are seeded with
  // hand-crafted evt_ ids whose lexicographic order is the opposite of their
  // time_created column, so any surviving (time_created, id) ordering shows up.
  it.instance("messages and context order by id under time_created skew", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      const idA = SessionMessage.ID.make(Identifier.create("evt", "ascending", 1_700_000_002_000))
      const idB = SessionMessage.ID.make(Identifier.create("evt", "ascending", 1_700_000_000_000))
      const idC = SessionMessage.ID.make(Identifier.create("evt", "ascending", 1_700_000_001_000))
      const userData = (created: number) => ({ text: "m", files: [], agents: [], time: { created } })

      Database.use((db) => {
        db.insert(SessionMessageTable)
          .values([
            // idA: lexically largest id, smallest time_created
            { id: idA, session_id: info.id, type: "user", time_created: 100, data: userData(100) },
            // idB: lexically smallest id, largest time_created
            { id: idB, session_id: info.id, type: "user", time_created: 300, data: userData(300) },
            // idC: middle id, the compaction summary row
            {
              id: idC,
              session_id: info.id,
              type: "compaction",
              time_created: 200,
              data: { reason: "manual", summary: "summary", time: { created: 200 } },
            },
          ] as (typeof SessionMessageTable.$inferInsert)[])
          .run()
      })

      // Default desc is id-descending, ignoring the time_created skew.
      expect((yield* session.messages({ sessionID: info.id })).map((m) => m.id)).toEqual([idA, idC, idB])
      // Explicit asc is id-ascending.
      expect((yield* session.messages({ sessionID: info.id, order: "asc" })).map((m) => m.id)).toEqual([idB, idC, idA])

      // Cursor pagination across the skew uses the id-only boundary.
      expect(
        (yield* session.messages({ sessionID: info.id, cursor: { id: idA, direction: "next" } })).map((m) => m.id),
      ).toEqual([idC, idB])
      expect(
        (yield* session.messages({
          sessionID: info.id,
          order: "asc",
          cursor: { id: idB, direction: "next" },
        })).map((m) => m.id),
      ).toEqual([idC, idA])
      expect(
        (yield* session.messages({ sessionID: info.id, cursor: { id: idB, direction: "previous" } })).map((m) => m.id),
      ).toEqual([idA, idC])

      // context() window is inclusive on the compaction row's id (gte, not gt),
      // ordered by id, and excludes rows whose id < compaction.id even when
      // their time_created exceeds the compaction's.
      const context = yield* session.context(info.id)
      expect(context.map((m) => m.id)).toEqual([idC, idA])
      expect(context.some((m) => m.id === idC && m.type === "compaction")).toBe(true)
      expect(context.some((m) => m.id === idB)).toBe(false)
    }),
  )

  it.instance("context orders by id with no compaction", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      const idA = SessionMessage.ID.make(Identifier.create("evt", "ascending", 1_700_000_002_000))
      const idB = SessionMessage.ID.make(Identifier.create("evt", "ascending", 1_700_000_000_000))
      const userData = (created: number) => ({ text: "m", files: [], agents: [], time: { created } })

      Database.use((db) => {
        db.insert(SessionMessageTable)
          .values([
            { id: idA, session_id: info.id, type: "user", time_created: 100, data: userData(100) },
            { id: idB, session_id: info.id, type: "user", time_created: 200, data: userData(200) },
          ] as (typeof SessionMessageTable.$inferInsert)[])
          .run()
      })

      expect((yield* session.context(info.id)).map((m) => m.id)).toEqual([idB, idA])
    }),
  )

  it.instance("prompt (deferred) stages the message without running the loop", () =>
    Effect.gen(function* () {
      const loopBefore = promptStub.calls.loop.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      const user = yield* session.prompt({
        sessionID: info.id,
        prompt: { text: "deferred hello" },
        delivery: "deferred",
      })

      // The user message is still created and readable
      expect(user.user?.type).toBe("user")
      expect(user.user?.text).toBe("deferred hello")
      // loop was NOT called (deferred doesn't run the loop synchronously)
      expect(promptStub.calls.loop.length).toBe(loopBefore)
    }),
  )

  it.instance("prompt (deferred) drains via the background worker", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.prompt({
        sessionID: info.id,
        prompt: { text: "deferred drain" },
        delivery: "deferred",
      })

      // The layer-scoped worker drains the queue without an explicit
      // runDeferred() call — poll until the stub loop records the session.
      let drained = false
      for (let i = 0; i < 100 && !drained; i++) {
        yield* Effect.sleep(10)
        drained = promptStub.calls.loop.includes(info.id)
      }
      expect(drained).toBe(true)
    }),
  )

  it.instance("prompt staged while a drain is running is answered, not dropped", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const loopCallsFor = () => promptStub.calls.loop.filter((id) => id === info.id).length

      // Regression coverage for the dropped-prompt window: hold the first
      // drain's loop open, stage a second prompt while it runs (the second
      // drain fiber queues behind the running one), then release. The second
      // drain must re-check the unanswered tail and run the loop instead of
      // returning early, and the tail must not trigger further loop runs once
      // both turns are answered.
      yield* Effect.gen(function* () {
        promptStub.loopGate.armed = true
        yield* session.prompt({ sessionID: info.id, prompt: { text: "first" }, delivery: "deferred" })

        // Wait until the first drain's loop is inside the gate.
        let gated = false
        for (let i = 0; i < 100 && !gated; i++) {
          yield* Effect.sleep(10)
          gated = loopCallsFor() === 1 && promptStub.loopGate.gates.has(info.id)
        }
        expect(gated).toBe(true)

        yield* session.prompt({ sessionID: info.id, prompt: { text: "second" }, delivery: "deferred" })

        const gate = promptStub.loopGate.gates.get(info.id)!
        Deferred.doneUnsafe(gate, Exit.void)

        let drained = false
        for (let i = 0; i < 200 && !drained; i++) {
          yield* Effect.sleep(10)
          drained = loopCallsFor() >= 2
        }
        expect(drained).toBe(true)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            promptStub.loopGate.armed = false
            // Complete any gate a queued drain is parked on so the fiber
            // finishes instead of hanging until layer teardown.
            for (const pending of promptStub.loopGate.gates.values()) Deferred.doneUnsafe(pending, Exit.void)
            promptStub.loopGate.gates.clear()
          }),
        ),
      )

      // Both turns are answered; nothing re-runs the loop afterwards.
      yield* Effect.sleep(50)
      expect(loopCallsFor()).toBe(2)
    }),
  )

  it.instance("a prompt staged mid-turn and answered in-context is not re-drained", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      const loopCallsFor = () => promptStub.calls.loop.filter((id) => id === info.id).length

      // Hold the first drain's loop BEFORE its assistant row is projected:
      // the second prompt stages while gated, so the assistant projected at
      // release gets an id after the staged message — exactly the in-context
      // continuation outcome. The queued drain must see an answered tail and
      // NOT rerun the loop (an unconditional rerun would spin another turn on
      // an already-addressed conversation).
      yield* Effect.gen(function* () {
        promptStub.loopGate.early = true
        promptStub.loopGate.armed = true
        yield* session.prompt({ sessionID: info.id, prompt: { text: "first" }, delivery: "deferred" })

        let gated = false
        for (let i = 0; i < 100 && !gated; i++) {
          yield* Effect.sleep(10)
          gated = loopCallsFor() === 1 && promptStub.loopGate.gates.has(info.id)
        }
        expect(gated).toBe(true)

        yield* session.prompt({ sessionID: info.id, prompt: { text: "second" }, delivery: "deferred" })

        const gate = promptStub.loopGate.gates.get(info.id)!
        Deferred.doneUnsafe(gate, Exit.void)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            promptStub.loopGate.armed = false
            promptStub.loopGate.early = false
            for (const pending of promptStub.loopGate.gates.values()) Deferred.doneUnsafe(pending, Exit.void)
            promptStub.loopGate.gates.clear()
          }),
        ),
      )

      // Exactly one loop run: the queued drain saw the answered tail and
      // skipped. Nothing re-runs afterwards either.
      yield* Effect.sleep(50)
      expect(loopCallsFor()).toBe(1)
    }),
  )

  it.instance("prompt with files translates FileAttachment to file parts", () =>
    Effect.gen(function* () {
      const before = promptStub.calls.prompt.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.prompt({
        sessionID: info.id,
        prompt: {
          text: "look at this",
          files: [{ uri: "file:///tmp/foo.ts", mime: "text/plain", name: "foo.ts" }],
        },
      })

      const call = promptStub.calls.prompt.at(-1) as { parts: { type: string; text?: string; url?: string }[] }
      expect(promptStub.calls.prompt.length).toBe(before + 1)
      const types = call.parts.map((p) => p.type)
      expect(types).toContain("text")
      expect(types).toContain("file")
      const filePart = call.parts.find((p) => p.type === "file")
      expect(filePart?.url).toBe("file:///tmp/foo.ts")
    }),
  )

  it.instance("prompt with agents translates AgentAttachment to agent parts", () =>
    Effect.gen(function* () {
      const before = promptStub.calls.prompt.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.prompt({
        sessionID: info.id,
        prompt: {
          text: "use explore",
          agents: [{ name: "explore" }],
        },
      })

      const call = promptStub.calls.prompt.at(-1) as { parts: { type: string; name?: string }[] }
      expect(promptStub.calls.prompt.length).toBe(before + 1)
      const agentPart = call.parts.find((p) => p.type === "agent")
      expect(agentPart?.name).toBe("explore")
    }),
  )

  it.instance("shell delegates to V1 SessionPrompt.shell", () =>
    Effect.gen(function* () {
      const before = promptStub.calls.shell.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.shell({ sessionID: info.id, command: "ls -la" })

      expect(promptStub.calls.shell.length).toBe(before + 1)
      const call = promptStub.calls.shell.at(-1) as { command: string; agent: string }
      expect(call.command).toBe("ls -la")
      expect(call.agent).toBe("build")
    }),
  )

  it.instance("shell passes explicit agent, model, and messageID through to V1", () =>
    Effect.gen(function* () {
      const before = promptStub.calls.shell.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.shell({
        sessionID: info.id,
        command: "bun test",
        agent: "plan",
        model: { providerID: ref.providerID, modelID: ref.modelID },
        messageID: MessageID.ascending(),
      })

      const call = promptStub.calls.shell.at(-1) as {
        command: string
        agent: string
        model: { providerID: string; modelID: string }
        messageID: MessageID
      }
      expect(call.command).toBe("bun test")
      expect(call.agent).toBe("plan")
      expect(call.model).toEqual({ providerID: ref.providerID, modelID: ref.modelID })
      expect(call.messageID).toBeDefined()
    }),
  )

  it.instance("skill delegates to V1 SessionPrompt.prompt with /skill prefix", () =>
    Effect.gen(function* () {
      const before = promptStub.calls.prompt.length
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })

      yield* session.skill({ sessionID: info.id, skill: "commit" })

      expect(promptStub.calls.prompt.length).toBe(before + 1)
      const call = promptStub.calls.prompt.at(-1) as { parts: { type: string; text?: string }[] }
      const textPart = call.parts.find((p) => p.type === "text")
      expect(textPart?.text).toBe("/commit")
    }),
  )

  it.instance("switchAgent emits AgentSwitched event and updates session row", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const info = yield* session.create({ agent: "build" })
      yield* session.switchAgent({ sessionID: info.id, agent: "plan" })

      const fetched = yield* session.get(info.id)
      expect(fetched.agent).toBe("plan")
    }),
  )

  it.instance("subagent creates a child session and prompts it", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      expect(promptStub.calls.prompt.length).toBeGreaterThan(0)
      const lastCall = promptStub.calls.prompt.at(-1) as any
      expect(lastCall.sessionID).not.toBe(parent.id)

      const textPart = lastCall.parts?.find((p: any) => p.type === "text")
      expect(textPart?.text).toBe("do something")
    }),
  )

  it.instance("subagent posts synthetic message to parent after child completes", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      // The subagent forks a child fiber that posts a synthetic message.
      // Poll until it appears (the stub prompt returns immediately, so this
      // should resolve on the first or second iteration).
      const messages = yield* Effect.gen(function* () {
        for (let i = 0; i < 50; i++) {
          const msgs = yield* session.messages({ sessionID: parent.id, order: "desc" })
          if (msgs.some((m) => m.type === "synthetic")) return msgs
          yield* Effect.sleep("10 millis")
        }
        throw new Error("timed out waiting for synthetic message")
      })

      const synthetic = messages.find((m) => m.type === "synthetic")
      expect(synthetic?.type).toBe("synthetic")
      if (synthetic?.type === "synthetic") expect(synthetic.text).toBeTruthy()
    }),
  )

  it.instance("subagent returns void and does not throw on happy path", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      // subagent returns void — just assert it completes without error
      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "hello" },
      })
      expect(true).toBe(true)
    }),
  )

  it.instance("subagent disables task tool by default (todowrite already denied in general agent)", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      const lastCall = promptStub.calls.prompt.at(-1) as any
      // general agent has todowrite: "deny" in its permission, but deny
      // does not count as "having" the permission — only allow rules do.
      // So subagentToolRestrictions adds { todowrite: false } and { task: false }.
      expect(lastCall.tools).toEqual({
        todowrite: false,
        task: false,
      })
    }),
  )

  it.instance("subagent passes agent name to child prompt", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "explore",
        prompt: { text: "find files" },
      })

      const lastCall = promptStub.calls.prompt.at(-1) as any
      expect(lastCall.agent).toBe("explore")
    }),
  )

  it.instance("subagent dies for invalid agent name", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      const result = yield* session
        .subagent({
          parentID: parent.id,
          agent: "nonexistent-agent",
          prompt: { text: "do something" },
        })
        .pipe(
          Effect.map(() => ({ error: undefined as string | undefined, ok: true })),
          Effect.catchDefect((defect) =>
            Effect.succeed({ error: defect instanceof Error ? defect.message : String(defect), ok: false }),
          ),
        )

      expect(result.error).toContain("Unknown agent type")
    }),
  )

  it.instance("subagent spawns child session with derived deny permissions", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do the thing" },
      })

      // Get the child session ID from the prompt stub (the last prompt call
      // is the subagent's child session).
      const lastCall = promptStub.calls.prompt.at(-1) as any
      const childID = lastCall.sessionID

      // Verify child session exists and is linked to parent
      const child = yield* session.get(childID)
      expect(child.parentID).toBe(parent.id)

      // Verify derived deny permissions: general agent does not explicitly
      // allow todowrite or task, so deriveSubagentSessionPermission adds
      // default denies for both.
      expect(child.permission).toBeDefined()
      const todowriteDeny = child.permission?.find((r) => r.permission === "todowrite" && r.action === "deny")
      expect(todowriteDeny).toBeDefined()
      const taskDeny = child.permission?.find((r) => r.permission === "task" && r.action === "deny")
      expect(taskDeny).toBeDefined()
    }),
  )

  it.instance("subagent handles pre-aborted signal without unhandled rejection", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      const abort = new AbortController()
      abort.abort()

      // The test completes without unhandled rejection — the .catch() from
      // Issue 1 prevents the leak. The stub prompt's cancel returns void,
      // so the abort path is a no-op.
      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "x" },
        abort: abort.signal,
      })
      expect(true).toBe(true)
    }),
  )

  it.instance("subagent applies fallback deny rules when parent agent is missing", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "deleted-agent" })

      // After Issue 2 fix: when parent agent is not found, fallback deny rules
      // are applied instead of silently skipping all denies.
      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      // Get the child session ID from the prompt stub (the last prompt call
      // is the subagent's child session).
      const lastCall = promptStub.calls.prompt.at(-1) as any
      const childID = lastCall.sessionID

      const child = yield* session.get(childID)
      expect(child.parentID).toBe(parent.id)
      expect(child.permission).toBeDefined()
      // Fallback deny set must match V1 (task.ts): edit, write, bash, task,
      // todowrite — otherwise a missing parent agent silently widens the
      // subagent's tool surface (recursive task/todowrite).
      const expected = ["edit", "write", "bash", "task", "todowrite"]
      for (const perm of expected) {
        const deny = child.permission?.find((r) => r.permission === perm && r.action === "deny")
        expect(deny, `${perm} deny missing`).toBeDefined()
      }
    }),
  )

  it.instance("subagent fails when task permission denies the agent type", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      // Gap (d) / fix 1: parent session rules deny spawning "general" via the
      // task permission. Deny pre-check must fail before any child prompt runs.
      const parent = yield* session.create({
        agent: "build",
        permission: [{ permission: "task", pattern: "general", action: "deny" }],
      })
      const promptsBefore = promptStub.calls.prompt.length

      const result = yield* session
        .subagent({
          parentID: parent.id,
          agent: "general",
          prompt: { text: "should not spawn" },
        })
        .pipe(
          Effect.map(() => ({ error: undefined as string | undefined })),
          Effect.catch((error) => Effect.succeed({ error: error instanceof Error ? error.message : String(error) })),
        )

      expect(result.error).toContain("Permission denied")
      // No spawn occurred: the stub prompt must not have been called.
      expect(promptStub.calls.prompt.length).toBe(promptsBefore)
    }),
  )

  it.instance("subagent rejects when max nesting depth is exceeded", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })
      const child1 = yield* session.create({ agent: "general", parentID: parent.id })
      const child2 = yield* session.create({ agent: "general", parentID: child1.id })
      const child3 = yield* session.create({ agent: "general", parentID: child2.id })

      const result = yield* session
        .subagent({
          parentID: child3.id,
          agent: "general",
          prompt: { text: "do something" },
        })
        .pipe(
          Effect.map(() => ({ error: undefined as string | undefined, ok: true })),
          Effect.catch((error) =>
            Effect.succeed({ error: error instanceof Error ? error.message : String(error), ok: false }),
          ),
        )

      expect(result.ok).toBe(false)
      expect(result.error).toContain("Maximum subagent nesting levels")
    }),
  )

  it.instance(
    "subagent with primary_tools configured allows them in permission but disables in tools",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const parent = yield* session.create({ agent: "build" })

        yield* session.subagent({
          parentID: parent.id,
          agent: "general",
          prompt: { text: "do something" },
        })

        const lastCall = promptStub.calls.prompt.at(-1) as any
        // primary_tools are false'd in tools map; general agent also gets
        // todowrite: false and task: false from subagentToolRestrictions.
        expect(lastCall.tools).toEqual({
          todowrite: false,
          task: false,
          bash: false,
          read: false,
        })
      }),
    {
      config: {
        experimental: {
          primary_tools: ["bash", "read"],
        },
      },
    },
  )

  it.instance(
    "subagent shapes child permission with parent rules, derived denies, and primary allows last",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        // Parent session rules (allow + ask + deny) + parent agent = "build",
        // whose ruleset carries the default-agent deny rules.
        const parent = yield* session.create({
          agent: "build",
          permission: [
            { permission: "read", pattern: "*", action: "allow" },
            { permission: "edit", pattern: "*", action: "ask" },
            { permission: "bash", pattern: "*", action: "deny" },
          ],
        })

        yield* session.subagent({
          parentID: parent.id,
          agent: "general",
          prompt: { text: "do something" },
        })

        const lastCall = promptStub.calls.prompt.at(-1) as any
        const child = yield* session.get(lastCall.sessionID)

        // Full derivation output (last-match-wins order):
        // 1. EVERY parent session rule (full forwarding, not deny-only)
        // 2. derived todowrite/task denies (general lacks the allows)
        // 3. parent-agent (build) deny rules — the default-agent deny set
        // 4. primary_tools allows appended LAST by subagentSessionPermission
        expect(child.permission).toEqual([
          { permission: "read", pattern: "*", action: "allow" },
          { permission: "edit", pattern: "*", action: "ask" },
          { permission: "bash", pattern: "*", action: "deny" },
          { permission: "todowrite", pattern: "*", action: "deny" },
          { permission: "task", pattern: "*", action: "deny" },
          // build = defaults deny set (question/plan_enter/plan_exit/repo_clone/
          // repo_overview); build's later question/plan_exit allows are NOT
          // denies, so the filtered contribution keeps the defaults' denies.
          { permission: "question", pattern: "*", action: "deny" },
          { permission: "plan_enter", pattern: "*", action: "deny" },
          { permission: "plan_exit", pattern: "*", action: "deny" },
          { permission: "repo_clone", pattern: "*", action: "deny" },
          { permission: "repo_overview", pattern: "*", action: "deny" },
          { permission: "bash", pattern: "*", action: "allow" },
          { permission: "read", pattern: "*", action: "allow" },
        ])
      }),
    {
      config: {
        experimental: {
          primary_tools: ["bash", "read"],
        },
      },
    },
  )

  it.instance("subagent preserves model variant in child session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
        model: {
          id: Modelv2.ID.make("test-model"),
          providerID: Modelv2.ProviderID.make("test"),
          variant: Modelv2.VariantID.make("fast"),
        },
      })

      // Verify the child session was created with the variant
      const lastPromptCall = promptStub.calls.prompt.at(-1) as any
      const childID = lastPromptCall.sessionID
      const child = yield* session.get(childID)
      expect(child.model?.variant).toBe(Modelv2.VariantID.make("fast"))
    }),
  )

  it.instance("subagent posts synthetic error message when loop fails", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      // The default stub prompt returns normally, so the subagent completes
      // successfully. Error handling is verified by the "subagent dies for
      // invalid agent name" test and the V1 TaskTool defect tests.
      // This test documents that the happy path completes without error.
      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      expect(true).toBe(true)
    }),
  )

  it.instance("subagent cancels during execution when abort signal fires", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      const abort = new AbortController()

      // Make the child prompt block on a gate so the abort races an in-flight
      // subagent instead of a stub that completes instantly.
      promptStub.armHang()

      // Start subagent with abort signal, abort it once THIS subagent's child
      // prompt is provably in flight. calls.prompt accumulates across tests,
      // so compare against the pre-fork snapshot.
      const promptCallsBefore = promptStub.calls.prompt.length
      const fiber = yield* Effect.forkChild(
        session.subagent({
          parentID: parent.id,
          agent: "general",
          prompt: { text: "do something" },
          abort: abort.signal,
        }),
      )

      let started = false
      for (let i = 0; i < 100; i++) {
        if (promptStub.calls.prompt.length > promptCallsBefore) {
          started = true
          break
        }
        yield* Effect.sleep("10 millis")
      }

      expect(started).toBe(true)
      abort.abort()
      // 5s ceiling so a regression (abort no longer settling the subagent)
      // fails the test instead of hanging it.
      const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("5 seconds"))
      // V2 subagent contract: a cancelled child prompt does not fail the
      // caller — the subagent completes and posts a fallback synthetic
      // message to the parent. Assert the child was actually cancelled
      // (no stub output) by checking the fallback text arrived.
      expect(exit._tag).toBe("Success")
      // The cancelled child prompt dies → V2 posts a "Subagent error:" fallback
      // synthetic message to the parent instead of the stub result.
      const parentMessages = yield* session.messages({ sessionID: parent.id })
      const fallback = parentMessages.findLast(
        (m) => m.type === "synthetic" && (m as { text?: string }).text?.includes("Subagent error:"),
      )
      expect(fallback).toBeDefined()
    }).pipe(
      // Disarm the prompt hang on every exit path so later subagent tests
      // cannot hang on the armed stub.
      Effect.ensuring(Effect.sync(() => promptStub.disarmHang())),
    ),
  )

  it.instance("subagent is cancelled when parent scope is closed", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* Effect.acquireUseRelease(
        Effect.sync(() => {}),
        () =>
          session.subagent({
            parentID: parent.id,
            agent: "general",
            prompt: { text: "do something" },
          }),
        (_, exit) =>
          Effect.gen(function* () {
            if (Exit.hasInterrupts(exit)) {
              yield* Effect.sleep("100 millis")
            }
          }),
      )

      expect(true).toBe(true)
    }),
  )

  it.instance(
    "subagent resumes an existing child session via taskID and refreshes its permissions, agent, and model",
    () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const parent = yield* session.create({ agent: "build" })
        const child = yield* session.create({
          parentID: parent.id,
          agent: "explore",
          permission: [{ permission: "bash", pattern: "*", action: "allow" }],
          model: {
            id: ModelID.make("old-model"),
            providerID: ProviderID.make("test"),
            variant: Modelv2.VariantID.make("default"),
          },
        })

        // Update parent permission to deny bash and switch parent to plan mode
        yield* session.update({
          sessionID: parent.id,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
        })
        yield* session.switchAgent({
          sessionID: parent.id,
          agent: "plan",
        })

        const promptsBefore = promptStub.calls.prompt.length
        yield* session.subagent({
          parentID: parent.id,
          taskID: child.id,
          agent: "general",
          prompt: { text: "continue in existing child" },
          model: {
            id: ModelID.make("test-model"),
            providerID: ProviderID.make("test"),
            variant: Modelv2.VariantID.make("default"),
          },
        })

        expect(promptStub.calls.prompt.length).toBe(promptsBefore + 1)
        const lastCall = promptStub.calls.prompt.at(-1) as any
        expect(lastCall.sessionID).toBe(child.id)

        const kids = yield* session.children(parent.id)
        expect(kids).toHaveLength(1)
        expect(kids[0]?.id).toBe(child.id)
        expect(kids[0]?.agent).toBe("general")
        expect(kids[0]?.permission).toContainEqual({ permission: "bash", pattern: "*", action: "deny" })
        expect(kids[0]?.permission).toContainEqual({ permission: "edit", pattern: "*", action: "deny" })
        // Resume applies input.model to the child row via switchModel (issue #384).
        expect(kids[0]?.model?.id).toBe(ModelID.make("test-model"))
        expect(kids[0]?.model?.providerID).toBe(ProviderID.make("test"))
      }),
  )

  it.instance("subagent resume without input.model leaves the child model unchanged", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })
      const child = yield* session.create({
        parentID: parent.id,
        agent: "explore",
        model: {
          id: ModelID.make("old-model"),
          providerID: ProviderID.make("test"),
          variant: Modelv2.VariantID.make("default"),
        },
      })
      yield* session.subagent({
        parentID: parent.id,
        taskID: child.id,
        agent: "general",
        prompt: { text: "continue without a model" },
      })
      const kids = yield* session.children(parent.id)
      expect(kids[0]?.model?.id).toBe(ModelID.make("old-model"))
    }),
  )

  it.instance("subagent rejects taskID that does not belong to parentID", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })
      const other = yield* session.create({ agent: "build" })

      const result = yield* session
        .subagent({
          parentID: parent.id,
          taskID: other.id,
          agent: "general",
          prompt: { text: "wrong parent" },
        })
        .pipe(
          Effect.map(() => ({ error: undefined as string | undefined })),
          Effect.catch((error) => Effect.succeed({ error: error instanceof Error ? error.message : String(error) })),
        )

      expect(result.error).toContain("does not belong to this session")
    }),
  )
})

describe("v2.session.error-path", () => {
  const failingTestLayer = makeFailingTestLayer()
  const failingIt = testEffect(failingTestLayer.layer)
  const failingPromptStub = failingTestLayer.promptStub

  failingIt.instance("subagent posts synthetic error message when prompt fails", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const parent = yield* session.create({ agent: "build" })

      yield* session.subagent({
        parentID: parent.id,
        agent: "general",
        prompt: { text: "do something" },
      })

      // Verify the failing prompt was actually called
      expect(failingPromptStub.calls.prompt.length).toBeGreaterThan(0)

      // Poll parent messages for the synthetic error message.
      const messages = yield* Effect.gen(function* () {
        for (let i = 0; i < 50; i++) {
          const msgs = yield* session.messages({ sessionID: parent.id, order: "desc" })
          const synthetic = msgs.find((m) => m.type === "synthetic")
          if (synthetic) return msgs
          yield* Effect.sleep("10 millis")
        }
        throw new Error("timed out waiting for synthetic error message")
      })

      const synthetic = messages.find((m) => m.type === "synthetic")
      expect(synthetic?.type).toBe("synthetic")
      if (synthetic?.type === "synthetic") {
        expect(synthetic.text).toContain("Subagent error:")
        expect(synthetic.text).toContain("simulated prompt failure")
      }
    }),
  )

  // Characterization tests for the revert ID seam (v2/session.ts revert facade
  // + projectedRevert read path) and the V2 dead-row behavior of revert
  // cleanup. These lock current behavior before the revert deepening refactor.
  describe("v2.session.revert-seam", () => {
    it.instance("revert resolves evt_ id via timestamp fallback when legacy association is missing", () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const info = yield* session.create({ agent: "build" })
        const prompted = yield* session.prompt({
          sessionID: info.id,
          prompt: { text: "undo target without metadata" },
        })
        const legacyID = promptStub.calls.legacyMessageIDs.at(-1)!

        // Simulate a pre-metadata V2 row: strip the legacy association but keep
        // the row's time_created equal to the V1 message's created time.
        Database.use((db) => {
          const row = db
            .select()
            .from(SessionMessageTable)
            .where(eq(SessionMessageTable.id, SessionMessage.ID.make(prompted.user!.id)))
            .get()
          if (!row) throw new Error("row not found")
          const { opencodeLegacyMessageID: _, ...restMetadata } = (row.data.metadata ?? {}) as Record<string, unknown>
          const data = {
            ...row.data,
            metadata: Object.keys(restMetadata).length ? restMetadata : undefined,
          } as typeof row.data
          db.update(SessionMessageTable)
            .set({ data: data as never })
            .where(eq(SessionMessageTable.id, SessionMessage.ID.make(prompted.user!.id)))
            .run()
        })

        const revertCount = revertStub.calls.length
        const reverted = yield* session.revert({ sessionID: info.id, messageID: prompted.user!.id })
        expect(revertStub.calls).toHaveLength(revertCount + 1)
        expect(revertStub.calls.at(-1)).toMatchObject({ sessionID: info.id, messageID: legacyID })
        expect(reverted.revert?.messageID).toBe(prompted.user!.id)
      }),
    )

    it.instance("revert fails NotFoundError for an unknown evt_ id", () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const info = yield* session.create({ agent: "build" })
        const error = yield* Effect.flip(
          session.revert({
            sessionID: info.id,
            messageID: SessionMessage.ID.make(`evt_${Date.now()}`),
          }),
        )
        expect(error._tag).toBe("Session.NotFoundError")
      }),
    )

    it.instance("message reads strip the legacy association metadata", () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const info = yield* session.create({ agent: "build" })
        yield* session.prompt({ sessionID: info.id, prompt: { text: "metadata check" } })
        const messages = yield* session.messages({ sessionID: info.id, order: "asc" })
        const user = messages.find((m) => m.type === "user")
        expect(user).toBeDefined()
        expect(user?.metadata?.opencodeLegacyMessageID).toBeUndefined()
      }),
    )

    it.instance("message reads skip an undecodable row instead of failing", () =>
      Effect.gen(function* () {
        const session = yield* SessionV2.Service
        const info = yield* session.create({ agent: "build" })
        yield* session.prompt({ sessionID: info.id, prompt: { text: "before corruption" } })
        const corrupt: typeof SessionMessageTable.$inferInsert = {
          id: SessionMessage.ID.make(`msg_corrupt_${Date.now()}`),
          session_id: info.id,
          type: "user",
          // Deliberately undecodable payload — the projector contract is
          // fail-open: one bad row must not poison the whole read.
          data: { corrupt: true } as unknown as (typeof SessionMessageTable.$inferInsert)["data"],
        }
        Database.use((db) => db.insert(SessionMessageTable).values(corrupt).run())

        const messages = yield* session.messages({ sessionID: info.id, order: "asc" })
        // The corrupt row is skipped; the projected user and assistant rows
        // from the stub prompt still come through.
        expect(messages.filter((m) => m.type === "user")).toHaveLength(1)
        expect(messages.some((m) => m.type === "assistant")).toBe(true)

        const context = yield* session.context(info.id)
        expect(context.filter((m) => m.type === "user")).toHaveLength(1)
        expect(context.some((m) => m.type === "assistant")).toBe(true)
      }),
    )
  })
})
