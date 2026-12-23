import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import type {
  Message,
  Part,
  PermissionRequest,
  Project,
  QuestionRequest,
  Session,
  SnapshotFileDiff,
  Todo,
} from "@opencode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { State } from "./types"
import {
  applyDirectoryEvent,
  applyGlobalEvent,
  cleanupDroppedSessionCaches,
  clearPendingSessionPatchesForDirectory,
  getPendingSessionPatch,
  setPendingSessionPatch,
} from "./event-reducer"

const rootSession = (input: { id: string; parentID?: string; archived?: number }) =>
  ({
    id: input.id,
    parentID: input.parentID,
    time: {
      created: 1,
      updated: 1,
      archived: input.archived,
    },
  }) as Session

const userMessage = (id: string, sessionID: string) =>
  ({
    id,
    sessionID,
    role: "user",
    time: { created: 1 },
    agent: "assistant",
    model: { providerID: "openai", modelID: "gpt" },
  }) as Message

const textPart = (id: string, sessionID: string, messageID: string) =>
  ({
    id,
    sessionID,
    messageID,
    type: "text",
    text: id,
  }) as Part

const permissionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    permission: title,
    patterns: ["*"],
    metadata: {},
    always: [],
  }) as PermissionRequest

const questionRequest = (id: string, sessionID: string, title = id) =>
  ({
    id,
    sessionID,
    questions: [
      {
        question: title,
        header: title,
        options: [{ label: title, description: title }],
      },
    ],
  }) as QuestionRequest

const baseState = (input: Partial<State> = {}) =>
  ({
    status: "complete",
    agent: [],
    command: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider: {} as State["provider"],
    config: {} as State["config"],
    path: { directory: "/tmp" } as State["path"],
    session: [],
    sessionTotal: 0,
    session_status: {},
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp: {},
    lsp: [],
    vcs: undefined,
    limit: 10,
    message: {},
    part: {},
    ...input,
  }) as State

const promptedEvent = (id: string, sessionID: string, text: string, subtask?: Record<string, unknown>) => ({
  id,
  type: "session.next.prompted",
  properties: {
    sessionID,
    timestamp: 1,
    prompt: { text, ...(subtask ? { subtask } : {}) },
    agent: "assistant",
    model: { id: "gpt", providerID: "openai" },
  },
})

describe("applyGlobalEvent", () => {
  test("upserts project.updated in sorted position", () => {
    const project = [{ id: "a" }, { id: "c" }] as Project[]
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "project.updated", properties: { id: "b" } },
      project,
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject(next) {
        if (typeof next === "function") next(project)
      },
    })

    expect(project.map((x) => x.id)).toEqual(["a", "b", "c"])
    expect(refreshCount).toBe(0)
  })

  test("handles global.disposed by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "global.disposed" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
    })

    expect(refreshCount).toBe(1)
  })

  test("handles server.connected by triggering refresh", () => {
    let refreshCount = 0
    applyGlobalEvent({
      event: { type: "server.connected" },
      project: [],
      refresh: () => {
        refreshCount += 1
      },
      setGlobalProject() {},
    })

    expect(refreshCount).toBe(1)
  })

  test("upserts existing project on project.updated", () => {
    const project = [{ id: "a", name: "old" }] as Project[]
    const setCalls: unknown[] = []
    applyGlobalEvent({
      event: { type: "project.updated", properties: { id: "a", name: "new" } },
      project,
      refresh() {},
      setGlobalProject(next) {
        setCalls.push(typeof next === "function" ? next(project) : next)
      },
    })

    expect(project[0].name).toBe("new")
    expect(setCalls).toHaveLength(1)
  })

  test("inserts missing project on project.updated", () => {
    const project = [{ id: "a" }] as Project[]
    const setCalls: unknown[] = []
    applyGlobalEvent({
      event: { type: "project.updated", properties: { id: "b" } },
      project,
      refresh() {},
      setGlobalProject(next) {
        setCalls.push(typeof next === "function" ? next(project) : next)
      },
    })

    expect(project.map((x) => x.id)).toEqual(["a", "b"])
    expect(setCalls).toHaveLength(1)
  })
})

describe("applyDirectoryEvent", () => {
  test("inserts root sessions in sorted order and updates sessionTotal", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "b" })],
        sessionTotal: 1,
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["a", "b"])
    expect(store.sessionTotal).toBe(2)

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: rootSession({ id: "c", parentID: "a" }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.sessionTotal).toBe(2)
  })

  test("cleans session caches when archived", () => {
    const message = userMessage("msg_1", "ses_1")
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_1" }), rootSession({ id: "ses_2" })],
        sessionTotal: 2,
        message: { ses_1: [message] },
        part: { [message.id]: [textPart("prt_1", "ses_1", message.id)] },
        session_diff: { ses_1: [] },
        todo: { ses_1: [] },
        permission: { ses_1: [] },
        question: { ses_1: [] },
        session_status: { ses_1: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.next.updated", properties: { info: rootSession({ id: "ses_1", archived: 10 }) } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["ses_2"])
    expect(store.sessionTotal).toBe(1)
    expect(store.message.ses_1).toBeUndefined()
    expect(store.part[message.id]).toBeUndefined()
    expect(store.session_diff.ses_1).toBeUndefined()
    expect(store.todo.ses_1).toBeUndefined()
    expect(store.permission.ses_1).toBeUndefined()
    expect(store.question.ses_1).toBeUndefined()
    expect(store.session_status.ses_1).toBeUndefined()
  })

  test("archiving a subagent with a partial patch keeps sessionTotal", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "child", parentID: "root" }), rootSession({ id: "root" })],
        sessionTotal: 1,
      }),
    )

    // The archive patch omits `parentID` — the stored session still has it, so
    // the root total must not be decremented for this subagent.
    applyDirectoryEvent({
      event: {
        type: "session.next.updated",
        properties: { sessionID: "child", info: { time: { archived: 10 } } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session.map((x) => x.id)).toEqual(["root"])
    expect(store.sessionTotal).toBe(1)
  })

  test("cleans session caches when deleted and decrements only root totals", () => {
    const cases = [
      { info: rootSession({ id: "ses_1" }), expectedTotal: 1 },
      { info: rootSession({ id: "ses_2", parentID: "ses_1" }), expectedTotal: 2 },
    ]

    for (const item of cases) {
      const message = userMessage("msg_1", item.info.id)
      const [store, setStore] = createStore(
        baseState({
          session: [
            rootSession({ id: "ses_1" }),
            rootSession({ id: "ses_2", parentID: "ses_1" }),
            rootSession({ id: "ses_3" }),
          ],
          sessionTotal: 2,
          message: { [item.info.id]: [message] },
          part: { [message.id]: [textPart("prt_1", item.info.id, message.id)] },
          session_diff: { [item.info.id]: [] },
          todo: { [item.info.id]: [] },
          permission: { [item.info.id]: [] },
          question: { [item.info.id]: [] },
          session_status: { [item.info.id]: { type: "busy" } },
        }),
      )

      applyDirectoryEvent({
        event: { type: "session.next.deleted", properties: { info: item.info } },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })

      expect(store.session.find((x) => x.id === item.info.id)).toBeUndefined()
      expect(store.sessionTotal).toBe(item.expectedTotal)
      expect(store.message[item.info.id]).toBeUndefined()
      expect(store.part[message.id]).toBeUndefined()
      expect(store.session_diff[item.info.id]).toBeUndefined()
      expect(store.todo[item.info.id]).toBeUndefined()
      expect(store.permission[item.info.id]).toBeUndefined()
      expect(store.question[item.info.id]).toBeUndefined()
      expect(store.session_status[item.info.id]).toBeUndefined()
    }
  })

  test("cleans caches for trimmed sessions on session.created", () => {
    const dropped = rootSession({ id: "ses_b" })
    const kept = rootSession({ id: "ses_a" })
    const message = userMessage("msg_1", dropped.id)
    const todos: string[] = []
    const [store, setStore] = createStore(
      baseState({
        limit: 1,
        session: [dropped],
        message: { [dropped.id]: [message] },
        part: { [message.id]: [textPart("prt_1", dropped.id, message.id)] },
        session_diff: { [dropped.id]: [] },
        todo: { [dropped.id]: [] },
        permission: { [dropped.id]: [] },
        question: { [dropped.id]: [] },
        session_status: { [dropped.id]: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: kept } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      setSessionTodo(sessionID, value) {
        if (value !== undefined) return
        todos.push(sessionID)
      },
    })

    expect(store.session.map((x) => x.id)).toEqual([kept.id])
    expect(store.message[dropped.id]).toBeUndefined()
    expect(store.part[message.id]).toBeUndefined()
    expect(store.session_diff[dropped.id]).toBeUndefined()
    expect(store.todo[dropped.id]).toBeUndefined()
    expect(store.permission[dropped.id]).toBeUndefined()
    expect(store.question[dropped.id]).toBeUndefined()
    expect(store.session_status[dropped.id]).toBeUndefined()
    expect(todos).toEqual([dropped.id])
  })

  test("cleanupDroppedSessionCaches clears part-only orphan state", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_keep" })],
        part: { msg_1: [textPart("prt_1", "ses_drop", "msg_1")] },
      }),
    )

    cleanupDroppedSessionCaches(store, setStore, store.session)

    expect(store.part.msg_1).toBeUndefined()
  })

  test("prompted inserts user message with text and file parts and resolves optimistic entries", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const resolved: string[] = []

    applyDirectoryEvent({
      event: promptedEvent("evt_2", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      resolveOptimistic(sessionID_, text) {
        resolved.push(`${sessionID_}:${text}`)
      },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_2"])
    expect(resolved).toEqual([`${sessionID}:hello`])
    const parts = store.part["evt_2"] ?? []
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: "text", text: "hello" })

    // Re-delivering the same event id upserts instead of duplicating.
    applyDirectoryEvent({
      event: promptedEvent("evt_2", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_2"])
  })

  test("prompted preserves the subtask attachment", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_2", sessionID, "delegate", {
        agent: "explore",
        description: "inspect",
        prompt: "read",
      }),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part["evt_2"]?.[1]).toMatchObject({ type: "subtask", agent: "explore", prompt: "read" })
  })

  test("prompted inserts in sorted position between existing messages", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        message: { [sessionID]: [userMessage("evt_1", sessionID), userMessage("evt_3", sessionID)] },
      }),
    )

    applyDirectoryEvent({
      event: promptedEvent("evt_2", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1", "evt_2", "evt_3"])
  })

  test("a new prompt keeps the previous assistant attached to its user turn", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.text.started", properties: { sessionID, timestamp: 2 } })
    apply({ type: "session.next.text.delta", properties: { sessionID, delta: "hi" } })

    apply(promptedEvent("evt_3", sessionID, "next"))

    expect(store.message[sessionID]?.find((x) => x.id === "evt_2")).toMatchObject({
      role: "assistant",
      parentID: "evt_1",
    })
  })

  test("multi-step turns keep synthetic notes on the user message parts", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.synthetic",
      properties: {
        sessionID,
        timestamp: 2,
        text: "The user made the following comment regarding line 3 of src/a.ts: fix this",
      },
    })
    apply({
      id: "evt_3",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 3, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({
      id: "evt_4",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 4, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.text.started", properties: { sessionID, timestamp: 4 } })
    apply({ type: "session.next.text.delta", properties: { sessionID, delta: "final" } })

    expect(store.message[sessionID]?.find((x) => x.id === "evt_3")).toMatchObject({ parentID: "evt_1" })
    expect(store.message[sessionID]?.find((x) => x.id === "evt_4")).toMatchObject({ parentID: "evt_1" })
    expect(store.part["evt_1"]?.some((part) => part.type === "text" && part.synthetic)).toBe(true)
  })

  test("synthetic comment notes attach to the latest user message and others are skipped", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.synthetic",
        properties: {
          sessionID,
          timestamp: 2,
          text: "The user made the following comment regarding line 3 of src/a.ts: fix this",
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.synthetic",
        properties: { sessionID, timestamp: 3, text: "subagent result" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]).toHaveLength(1)
    const parts = store.part["evt_1"] ?? []
    expect(parts).toHaveLength(2)
    expect(parts[0]).toMatchObject({ type: "text", text: "hello" })
    expect(parts[1]).toMatchObject({ type: "text", synthetic: true })
  })

  test("shell events build the user wrapper, assistant and bash tool lifecycle", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "run it"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.shell.started",
        properties: { sessionID, timestamp: 2, callID: "call_9", command: "ls" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1", "evt_2", "evt_2:assistant"])
    expect(store.part["evt_2"]?.[0]).toMatchObject({
      type: "text",
      text: "The following tool was executed by the user",
      synthetic: true,
    })
    const tool = store.part["evt_2:assistant"]?.[0]
    expect(tool).toMatchObject({
      type: "tool",
      tool: "bash",
      callID: "call_9",
      state: { status: "running", input: { command: "ls" } },
    })

    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.shell.ended",
        properties: { sessionID, timestamp: 3, callID: "call_9", output: "out" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const completed = store.part["evt_2:assistant"]?.[0]
    expect(completed).toMatchObject({
      state: { status: "completed", output: "out", metadata: { output: "out", description: "" } },
    })
    const assistant = store.message[sessionID]?.find((x) => x.id === "evt_2:assistant")
    expect(assistant?.role === "assistant" && assistant.time.completed).toBe(3)
  })

  // Phase 2 regression (a): tool-side bash — the step assistant already carries
  // the bash tool part when Shell.Started/Ended fire. shell.started must not
  // build a wrapper, shell.ended must not touch the real step assistant
  // (pre-completing the part would starve tool.success's running check at :650),
  // and tool.success must own completion with the structured metadata.
  test("tool-side bash: shell.started/ended are ignored and tool.success owns the part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "run it"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.input.started",
        properties: { sessionID, timestamp: 3, callID: "call_x", name: "bash" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.shell.started",
        properties: { sessionID, timestamp: 4, callID: "call_x", command: "ls" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const ids = store.message[sessionID]?.map((x) => x.id) ?? []
    expect(ids).not.toContain("evt_3")
    expect(ids).not.toContain("evt_3:assistant")
    expect(store.part["evt_3"]).toBeUndefined()
    expect(store.part["evt_3:assistant"]).toBeUndefined()

    applyDirectoryEvent({
      event: {
        id: "evt_4",
        type: "session.next.shell.ended",
        properties: { sessionID, timestamp: 5, callID: "call_x", output: "out" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const tool = store.part["evt_2"]?.[0]
    expect(tool).toMatchObject({ type: "tool", callID: "call_x", state: { status: "pending" } })
    const stepAssistant = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(stepAssistant?.role === "assistant" && stepAssistant.time.completed).toBeUndefined()

    applyDirectoryEvent({
      event: {
        type: "session.next.tool.called",
        properties: { sessionID, timestamp: 6, callID: "call_x", input: { command: "ls" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.success",
        properties: {
          sessionID,
          timestamp: 7,
          callID: "call_x",
          structured: { output: "out", exit: 0, description: "ls", truncated: false },
          content: [{ type: "text", text: "out" }],
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const done = store.part["evt_2"]?.[0]
    expect(done).toMatchObject({
      state: {
        status: "completed",
        output: "out",
        metadata: { output: "out", exit: 0, description: "ls", truncated: false },
      },
    })
  })

  // Phase 2 regression (b): shell.ended must not stamp time.completed on the
  // real step assistant — handleStepEnded depends on it being undefined
  // (activeAssistant requires time.completed === undefined).
  test("step.ended still applies finish/cost/tokens after tool-side shell events", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "run it"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.input.started",
        properties: { sessionID, timestamp: 3, callID: "call_x", name: "bash" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.shell.started",
        properties: { sessionID, timestamp: 4, callID: "call_x", command: "ls" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.message[sessionID]?.map((x) => x.id)).not.toContain("evt_3:assistant")
    applyDirectoryEvent({
      event: {
        id: "evt_4",
        type: "session.next.shell.ended",
        properties: { sessionID, timestamp: 5, callID: "call_x", output: "out" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_5",
        type: "session.next.step.ended",
        properties: {
          sessionID,
          timestamp: 6,
          finish: "stop",
          cost: 0.5,
          tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const assistant = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(assistant).toMatchObject({
      time: { completed: 6 },
      finish: "stop",
      cost: 0.5,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    })
  })

  // Phase 2 regression (c): a sibling tool in the same step must keep updating
  // after tool-side shell events — shell.ended must not strand
  // activeAssistantParts by completing the real step assistant.
  test("sibling tool call_y still updates after tool-side shell events", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "run it"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    for (const callID of ["call_x", "call_y"]) {
      applyDirectoryEvent({
        event: {
          type: "session.next.tool.input.started",
          properties: { sessionID, timestamp: 3, callID, name: "bash" },
        },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.called",
        properties: { sessionID, timestamp: 4, callID: "call_x", input: { command: "ls" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.called",
        properties: { sessionID, timestamp: 4, callID: "call_y", input: { command: "pwd" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.shell.started",
        properties: { sessionID, timestamp: 5, callID: "call_x", command: "ls" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.message[sessionID]?.map((x) => x.id)).not.toContain("evt_3:assistant")
    applyDirectoryEvent({
      event: {
        id: "evt_4",
        type: "session.next.shell.ended",
        properties: { sessionID, timestamp: 6, callID: "call_x", output: "out" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const parts = store.part["evt_2"] ?? []
    const bash = parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.callID === "call_x")
    expect(bash?.state.status).toBe("running")

    applyDirectoryEvent({
      event: {
        type: "session.next.tool.success",
        properties: {
          sessionID,
          timestamp: 7,
          callID: "call_y",
          structured: { exit: 0 },
          content: [{ type: "text", text: "/tmp" }],
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    const sibling = parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.callID === "call_y")
    expect(sibling).toMatchObject({ state: { status: "completed", metadata: { exit: 0 } } })
  })

  // Phase 2 secondary: a re-emitted tool.input.started for a live callID must
  // not insert a second part (deterministic part IDs are keyed by index).
  test("tool.input.started with an existing callID inserts one part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "run it"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    for (const timestamp of [3, 4]) {
      applyDirectoryEvent({
        event: {
          type: "session.next.tool.input.started",
          properties: { sessionID, timestamp, callID: "call_x", name: "bash" },
        },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }

    const tools = (store.part["evt_2"] ?? []).filter((p) => p.type === "tool" && p.callID === "call_x")
    expect(tools).toHaveLength(1)
  })

  test("step events drive the assistant lifecycle", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const assistant = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(assistant).toMatchObject({ role: "assistant", parentID: "evt_1", agent: "assistant", mode: "assistant" })

    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.step.ended",
        properties: {
          sessionID,
          timestamp: 3,
          finish: "stop",
          cost: 0.5,
          tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const ended = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(ended).toMatchObject({
      time: { created: 2, completed: 3 },
      finish: "stop",
      cost: 0.5,
      tokens: { input: 1, output: 2 },
    })
  })

  test("step failed records the error on the active assistant", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.step.failed",
        properties: { sessionID, timestamp: 3, error: { type: "unknown", message: "boom" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const failed = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(failed).toMatchObject({
      time: { completed: 3 },
      finish: "error",
      error: { name: "UnknownError", data: { message: "boom" } },
    })
  })

  test("step failed preserves the explicit V2 abort error", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({
      type: "session.next.step.failed",
      properties: { sessionID, timestamp: 3, error: { type: "aborted", message: "Aborted" } },
    })

    expect(store.message[sessionID]?.find((item) => item.id === "evt_2")).toMatchObject({
      error: { name: "MessageAbortedError", data: { message: "Aborted" } },
    })
  })

  test("text events stream into the active assistant's text part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.text.started", properties: { sessionID, timestamp: 2 } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.text.delta", properties: { sessionID, delta: "hi" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.text.delta", properties: { sessionID, delta: " there" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.text.ended", properties: { sessionID, text: "hi there" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const parts = store.part["evt_2"] ?? []
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: "text", text: "hi there" })
  })

  test("retried clears the failed attempt's parts so the retry does not duplicate them", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: Parameters<typeof applyDirectoryEvent>[0]["event"]) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.text.started", properties: { sessionID, timestamp: 2 } })
    apply({ type: "session.next.text.delta", properties: { sessionID, delta: "partial" } })
    expect(store.part["evt_2"]).toHaveLength(1)

    apply({
      id: "evt_3",
      type: "session.next.retried",
      properties: { sessionID, timestamp: 3, attempt: 1, error: { message: "boom", isRetryable: true } },
    })
    expect(store.part["evt_2"] ?? []).toHaveLength(0)

    // The retry's fresh stream repopulates the same assistant without duplication.
    apply({ type: "session.next.text.started", properties: { sessionID, timestamp: 4 } })
    apply({ type: "session.next.text.delta", properties: { sessionID, delta: "fresh" } })
    apply({ type: "session.next.text.ended", properties: { sessionID, text: "fresh" } })
    expect(store.part["evt_2"]).toHaveLength(1)
    expect(store.part["evt_2"]?.[0]).toMatchObject({ type: "text", text: "fresh" })

    // A retried event with no active assistant is a no-op.
    apply({
      id: "evt_4",
      type: "session.next.retried",
      properties: { sessionID: "ses_unknown", timestamp: 5, attempt: 1, error: { message: "boom", isRetryable: true } },
    })
    expect(store.part["evt_2"]).toHaveLength(1)
  })

  test("tool events drive the tool part state machine", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.input.started",
        properties: { sessionID, timestamp: 2, callID: "call_1", name: "bash" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.input.delta",
        properties: { sessionID, callID: "call_1", delta: '{"command"' },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    let tool = store.part["evt_2"]?.[0]
    expect(tool).toMatchObject({
      type: "tool",
      tool: "bash",
      callID: "call_1",
      state: { status: "pending", raw: '{"command"' },
    })

    applyDirectoryEvent({
      event: {
        type: "session.next.tool.called",
        properties: { sessionID, timestamp: 3, callID: "call_1", input: { command: "ls" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.progress",
        properties: { sessionID, callID: "call_1", structured: { partial: true }, content: [] },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    tool = store.part["evt_2"]?.[0]
    // Solid store proxies (browser build) defeat the matcher; unwrap before comparing
    expect(JSON.parse(JSON.stringify(tool))).toMatchObject({
      state: { status: "running", input: { command: "ls" }, metadata: { partial: true } },
    })

    applyDirectoryEvent({
      event: {
        type: "session.next.tool.success",
        properties: {
          sessionID,
          timestamp: 4,
          callID: "call_1",
          structured: { done: true },
          content: [
            { type: "text", text: "out" },
            { type: "file", uri: "file:///tmp/output.png", mime: "image/png", name: "output.png" },
          ],
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    tool = store.part["evt_2"]?.[0]
    expect(JSON.parse(JSON.stringify(tool))).toMatchObject({
      state: {
        status: "completed",
        output: "out",
        metadata: { done: true },
        time: { start: 3, end: 4 },
        attachments: [{ filename: "output.png", url: "file:///tmp/output.png" }],
      },
    })
  })

  test("tool failure records the error state", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.input.started",
        properties: { sessionID, timestamp: 2, callID: "call_1", name: "bash" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.called",
        properties: { sessionID, timestamp: 3, callID: "call_1", input: { command: "ls" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.tool.failed",
        properties: { sessionID, timestamp: 4, callID: "call_1", error: { type: "unknown", message: "nope" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part["evt_2"]?.[0]).toMatchObject({
      state: { status: "error", error: "nope", time: { start: 3, end: 4 } },
    })
  })

  test("reasoning events stream into the active assistant's reasoning part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.step.started",
        properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.reasoning.started", properties: { sessionID, reasoningID: "rsn_1" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: { type: "session.next.reasoning.delta", properties: { sessionID, reasoningID: "rsn_1", delta: "think" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        type: "session.next.reasoning.ended",
        properties: { sessionID, reasoningID: "rsn_1", text: "thinking" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part["evt_2"]?.[0]).toMatchObject({ type: "reasoning", text: "thinking" })
  })

  test("reasoning ended without text preserves the streamed deltas", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.reasoning.started", properties: { sessionID, reasoningID: "rsn_1" } })
    apply({ type: "session.next.reasoning.delta", properties: { sessionID, reasoningID: "rsn_1", delta: "think" } })
    // An ended event missing `text` must not blank the part and crash the renderer's `.trim()`.
    apply({ type: "session.next.reasoning.ended", properties: { sessionID, reasoningID: "rsn_1" } })

    expect(store.part["evt_2"]?.[0]).toMatchObject({ type: "reasoning", text: "think" })
  })

  test("updates interleaved reasoning parts by reasoning ID", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.reasoning.started", properties: { sessionID, timestamp: 3, reasoningID: "rsn_a" } })
    apply({ type: "session.next.reasoning.started", properties: { sessionID, timestamp: 4, reasoningID: "rsn_b" } })
    apply({ type: "session.next.reasoning.delta", properties: { sessionID, reasoningID: "rsn_a", delta: "A" } })
    apply({ type: "session.next.reasoning.delta", properties: { sessionID, reasoningID: "rsn_b", delta: "B" } })

    // Solid store proxies (browser build) defeat the matcher; unwrap before comparing
    expect(JSON.parse(JSON.stringify(store.part["evt_2"]))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reasoning", id: "evt_2:0000:reasoning:rsn_a", text: "A" }),
        expect.objectContaining({ type: "reasoning", id: "evt_2:0001:reasoning:rsn_b", text: "B" }),
      ]),
    )
  })

  test("orders reasoning parts with text by content position", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({ type: "session.next.reasoning.started", properties: { sessionID, reasoningID: "rsn_1" } })
    apply({ type: "session.next.reasoning.delta", properties: { sessionID, reasoningID: "rsn_1", delta: "think" } })
    apply({ type: "session.next.text.started", properties: { sessionID, timestamp: 3 } })
    apply({ type: "session.next.text.delta", properties: { sessionID, delta: "answer" } })

    expect(store.part["evt_2"]?.map((part) => part.type)).toEqual(["reasoning", "text"])
    expect(store.part["evt_2"]?.map((part) => part.id)).toEqual(["evt_2:0000:reasoning:rsn_1", "evt_2:0001:text"])
  })

  test("compaction started builds a user wrapper with a compaction part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 2, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1", "evt_2"])
    expect(store.part["evt_2"]?.[0]).toMatchObject({ type: "compaction", auto: true })
  })

  test("compaction delta appends live summary text to the compaction message", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 2, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.delta",
        properties: { sessionID, text: "summary part one" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.delta",
        properties: { sessionID, text: " summary part two" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const parts = store.part["evt_2"] ?? []
    expect(parts).toEqual([
      expect.objectContaining({ type: "compaction", auto: true }),
      expect.objectContaining({ type: "text", text: "summary part one summary part two" }),
    ])
  })

  test("compaction ended folds final summary into the text part", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 2, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.delta",
        properties: { sessionID, text: "streamed" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.ended",
        properties: { sessionID, text: "final summary", include: "inc_1" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    const parts = store.part["evt_2"] ?? []
    expect(parts).toEqual([
      expect.objectContaining({ type: "compaction", auto: true }),
      expect.objectContaining({ type: "text", text: "final summary" }),
    ])
  })

  test("compaction delta targets the newest compaction message", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 2, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.ended",
        properties: { sessionID, text: "first summary" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 3, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_3",
        type: "session.next.compaction.delta",
        properties: { sessionID, text: "second" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part["evt_2"]).toEqual([
      expect.objectContaining({ type: "compaction", auto: true }),
      expect.objectContaining({ type: "text", text: "first summary" }),
    ])
    expect(store.part["evt_3"]).toEqual([
      expect.objectContaining({ type: "compaction", auto: true }),
      expect.objectContaining({ type: "text", text: "second" }),
    ])
  })

  test("failed compaction ended with empty text drops the partial summary", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: promptedEvent("evt_1", sessionID, "hello"),
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.started",
        properties: { sessionID, timestamp: 2, reason: "auto" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.delta",
        properties: { sessionID, text: "partial" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    applyDirectoryEvent({
      event: {
        id: "evt_2",
        type: "session.next.compaction.ended",
        properties: { sessionID, text: "", status: "failed", error: "ContextOverflowError" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part["evt_2"]).toEqual([expect.objectContaining({ type: "compaction", auto: true })])
  })

  test("tracks permission and question request lifecycles", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        permission: { [sessionID]: [permissionRequest("perm_1", sessionID), permissionRequest("perm_3", sessionID)] },
        question: { [sessionID]: [questionRequest("q_1", sessionID), questionRequest("q_3", sessionID)] },
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "session.next.permission.asked",
        properties: { timestamp: 1, sessionID, request: permissionRequest("perm_2", sessionID) },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_2", "perm_3"])

    applyDirectoryEvent({
      event: {
        type: "session.next.permission.asked",
        properties: { timestamp: 1, sessionID, request: permissionRequest("perm_2", sessionID, "updated") },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.find((x) => x.id === "perm_2")?.permission).toBe("updated")

    applyDirectoryEvent({
      event: {
        type: "session.next.permission.replied",
        properties: { timestamp: 1, sessionID, requestID: "perm_2", reply: "once" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.permission[sessionID]?.map((x) => x.id)).toEqual(["perm_1", "perm_3"])

    applyDirectoryEvent({
      event: { type: "question.asked", properties: questionRequest("q_2", sessionID) },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_2", "q_3"])

    applyDirectoryEvent({
      event: { type: "question.asked", properties: questionRequest("q_2", sessionID, "updated") },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.find((x) => x.id === "q_2")?.questions[0]?.header).toBe("updated")

    applyDirectoryEvent({
      event: { type: "question.rejected", properties: { sessionID, requestID: "q_2" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })
    expect(store.question[sessionID]?.map((x) => x.id)).toEqual(["q_1", "q_3"])
  })

  test("updates vcs branch in store and cache", () => {
    const [store, setStore] = createStore(baseState({ vcs: { branch: "main", default_branch: "main" } }))
    const [cacheStore, setCacheStore] = createStore({
      value: { branch: "main", default_branch: "main" } as State["vcs"],
    })

    applyDirectoryEvent({
      event: { type: "vcs.branch.updated", properties: { branch: "feature/test" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      vcsCache: {
        store: cacheStore,
        setStore: setCacheStore,
        ready: () => true,
      },
    })

    expect(store.vcs).toEqual({ branch: "feature/test", default_branch: "main" })
    expect(cacheStore.value).toEqual({ branch: "feature/test", default_branch: "main" })
  })

  test("reconciles session.diff by file key", () => {
    const sessionID = "ses_1"
    const diffA = {
      file: "a.ts",
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      patch: "p",
    } as SnapshotFileDiff
    const diffB = { file: "b.ts", status: "added" as const, additions: 0, deletions: 1, patch: "p" } as SnapshotFileDiff
    const [store, setStore] = createStore(
      baseState({
        session_diff: { [sessionID]: [diffA] },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.next.diff", properties: { sessionID, diff: [diffB] } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session_diff[sessionID]?.map((x) => x.file)).toEqual(["b.ts"])
  })

  test("replaces todo list and calls setSessionTodo on todo.updated", () => {
    const sessionID = "ses_1"
    const todos: (string | undefined)[] = []
    const [store, setStore] = createStore(
      baseState({
        todo: { [sessionID]: [{ content: "old", status: "pending", priority: "medium" } as Todo] },
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "session.next.todo",
        properties: { sessionID, todos: [{ content: "new", status: "pending", priority: "medium" } as Todo] },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      setSessionTodo(sessionID_, next) {
        todos.push(sessionID_)
        todos.push(next?.[0]?.content)
      },
    })

    expect(store.todo[sessionID]?.map((x) => x.content)).toEqual(["new"])
    expect(todos).toEqual([sessionID, "new"])
  })

  test("reconciles session.status", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        session_status: { [sessionID]: { type: "idle" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.next.status", properties: { sessionID, status: { type: "busy" } } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session_status[sessionID]).toEqual({ type: "busy" })
  })

  test("retains the session_status key when a session goes idle", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(
      baseState({
        session_status: { [sessionID]: { type: "busy" } },
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.next.status", properties: { sessionID, status: { type: "idle" } } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(Object.keys(store.session_status)).toEqual([sessionID])
    expect(store.session_status[sessionID]).toEqual({ type: "idle" })
  })

  test("ignores text deltas when no assistant is active", () => {
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: { type: "session.next.text.delta", properties: { sessionID: "ses_1", delta: "x" } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.part).toEqual({})
  })

  test("reconciles existing session on session.created without incrementing total", () => {
    const existing = rootSession({ id: "ses_1" })
    const updated = { ...existing, time: { ...existing.time, updated: 2 } } as Session
    const [store, setStore] = createStore(
      baseState({
        session: [existing],
        sessionTotal: 1,
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.created", properties: { info: updated } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session).toHaveLength(1)
    expect(store.session[0].time.updated).toBe(2)
    expect(store.sessionTotal).toBe(1)
  })

  test("reconciles existing session on session.next.updated without archiving", () => {
    const existing = rootSession({ id: "ses_1" })
    const updated = { ...existing, time: { ...existing.time, updated: 2 } } as Session
    const [store, setStore] = createStore(
      baseState({
        session: [existing],
      }),
    )

    applyDirectoryEvent({
      event: { type: "session.next.updated", properties: { info: updated } },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session).toHaveLength(1)
    expect(store.session[0].time.updated).toBe(2)
  })

  test("merges partial session.next.updated patch (no id, e.g. revert) into existing entry", () => {
    const existing = { ...rootSession({ id: "ses_1" }), title: "original" } as Session
    const [store, setStore] = createStore(
      baseState({
        session: [existing],
      }),
    )

    // Real server payload: partial patch keyed by sessionID with no `id`.
    applyDirectoryEvent({
      event: {
        type: "session.next.updated",
        properties: {
          sessionID: "ses_1",
          info: {
            revert: { messageID: "msg_9", diff: "d" },
            summary: { additions: 3, deletions: 1, files: 2 },
          },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session).toHaveLength(1)
    expect(store.session[0].id).toBe("ses_1")
    expect(store.session[0].title).toBe("original") // unrelated fields preserved
    expect(store.session[0].revert?.messageID).toBe("msg_9")
  })

  test("merges nested time fields in a partial session update", () => {
    const existing = rootSession({ id: "ses_1" })
    const [store, setStore] = createStore(
      baseState({
        session: [existing],
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "session.next.updated",
        properties: {
          sessionID: "ses_1",
          info: { time: { updated: 3 } },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session[0].time).toEqual({ created: 1, updated: 3 })
  })

  test("does not insert an incomplete session for an unknown partial update", () => {
    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: "ses_existing" })],
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "session.next.updated",
        properties: {
          sessionID: "ses_unknown",
          info: { title: "partial only" },
        },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.session).toHaveLength(1)
    expect(store.session[0].id).toBe("ses_existing")
  })

  test("skips permission.replied when permission list is missing", () => {
    const [store, setStore] = createStore(baseState())

    applyDirectoryEvent({
      event: {
        type: "session.next.permission.replied",
        properties: { timestamp: 1, sessionID: "ses_1", requestID: "perm_1", reply: "once" },
      },
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
    })

    expect(store.permission).toEqual({})
  })

  test("routes disposal and lsp events to side-effect handlers", () => {
    const [store, setStore] = createStore(baseState())
    const pushes: string[] = []
    let lspLoads = 0

    applyDirectoryEvent({
      event: { type: "server.instance.disposed" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    applyDirectoryEvent({
      event: { type: "lsp.updated" },
      store,
      setStore,
      push(directory) {
        pushes.push(directory)
      },
      directory: "/tmp",
      loadLsp() {
        lspLoads += 1
      },
    })

    expect(pushes).toEqual(["/tmp"])
    expect(lspLoads).toBe(1)
  })
})

describe("missing event.id", () => {
  afterEach(() => {
    mock.restore()
  })

  // Both prompted cases share the same expectations: the insert is dropped
  // before any mutation (including resolveOptimistic), so the seeded message
  // list and part slices stay untouched and the optimistic entry survives.
  const expectPromptedDropped = (event: { type: string; id?: string; properties: Record<string, unknown> }) => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState({ message: { [sessionID]: [userMessage("evt_1", sessionID)] } }))
    const resolved: string[] = []
    const warn = spyOn(console, "warn").mockImplementation(() => {})

    applyDirectoryEvent({
      event,
      store,
      setStore,
      push() {},
      directory: "/tmp",
      loadLsp() {},
      resolveOptimistic(sid, text) {
        resolved.push(`${sid}:${text}`)
      },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1"])
    expect(store.part).toEqual({})
    expect(resolved).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(`[event-reducer] ${event.type} missing event.id; dropping insert`)
  }

  test("session.prompted with missing id drops the insert and keeps the optimistic entry", () => {
    const prompted = promptedEvent("evt_2", "ses_1", "hello")
    expectPromptedDropped({ type: prompted.type, properties: prompted.properties })
  })

  test("session.prompted with empty id drops the insert and keeps the optimistic entry", () => {
    expectPromptedDropped(promptedEvent("", "ses_1", "hello"))
  })

  test("session.shell.started with missing id drops the wrapper and assistant insert", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "run it"))
    apply({
      type: "session.next.shell.started",
      properties: { sessionID, timestamp: 2, callID: "call_9", command: "ls" },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1"])
    expect(store.part[""]).toBeUndefined()
    expect(store.part[":assistant"]).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  test("session.step.started with missing id drops the insert and leaves the active assistant uncompleted", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 2, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    // Malformed follow-up with a later timestamp: the guard must run before the
    // completion block, so evt_2 stays open and no id-less assistant appears.
    apply({
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 3, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1", "evt_2"])
    const assistant = store.message[sessionID]?.find((x) => x.id === "evt_2")
    expect(assistant?.role === "assistant" && assistant.time.completed).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  test("session.compaction.started with missing id drops the wrapper insert", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      type: "session.next.compaction.started",
      properties: { sessionID, timestamp: 2, reason: "auto" },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1"])
    expect(store.part[""]).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  test("control: the same events with a valid id insert normally and do not warn", () => {
    const sessionID = "ses_1"
    const [store, setStore] = createStore(baseState())
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const apply = (event: { type: string; id?: string; properties: Record<string, unknown> }) =>
      applyDirectoryEvent({ event, store, setStore, push() {}, directory: "/tmp", loadLsp() {} })

    apply(promptedEvent("evt_1", sessionID, "hello"))
    apply({
      id: "evt_2",
      type: "session.next.shell.started",
      properties: { sessionID, timestamp: 2, callID: "call_9", command: "ls" },
    })
    apply({
      id: "evt_3",
      type: "session.next.step.started",
      properties: { sessionID, timestamp: 3, agent: "assistant", model: { id: "gpt", providerID: "openai" } },
    })
    apply({
      id: "evt_4",
      type: "session.next.compaction.started",
      properties: { sessionID, timestamp: 4, reason: "auto" },
    })

    expect(store.message[sessionID]?.map((x) => x.id)).toEqual(["evt_1", "evt_2", "evt_2:assistant", "evt_3", "evt_4"])
    expect(warn).not.toHaveBeenCalled()
  })

  test("session.next.updated buffers patches for unknown sessions and merges them into session.created", () => {
    const sessionID = "ses_buffered_1"
    const directory = "/test/dir"
    const [store, setStore] = createStore(baseState())

    // 1. Update arrives before session.created
    applyDirectoryEvent({
      event: {
        type: "session.next.updated",
        properties: {
          sessionID,
          info: { title: "Generated Session Name" },
        },
      },
      store,
      setStore,
      push() {},
      directory,
      loadLsp() {},
    })

    // Session is not yet in store
    expect(store.session.find((s) => s.id === sessionID)).toBeUndefined()

    // 2. session.created arrives later with initial/placeholder title
    const createdSession: Session = {
      ...rootSession({ id: sessionID }),
      slug: "slug-1",
      projectID: "prj_1",
      directory,
      title: "New Session",
    }

    applyDirectoryEvent({
      event: {
        type: "session.created",
        properties: {
          info: createdSession,
        },
      },
      store,
      setStore,
      push() {},
      directory,
      loadLsp() {},
    })

    // Buffered patch was applied!
    const found = store.session.find((s) => s.id === sessionID)
    expect(found).toBeDefined()
    expect(found?.title).toBe("Generated Session Name")
  })

  test("session.updated event updates existing session title", () => {
    const sessionID = "ses_legacy_1"
    const directory = "/test/dir"
    const initialSession: Session = {
      ...rootSession({ id: sessionID }),
      slug: "slug-1",
      projectID: "prj_1",
      directory,
      title: "Initial Title",
    }
    const [store, setStore] = createStore(
      baseState({
        session: [initialSession],
      }),
    )

    applyDirectoryEvent({
      event: {
        type: "session.updated",
        properties: {
          sessionID,
          info: { title: "Updated Title Via Legacy Event" },
        },
      },
      store,
      setStore,
      push() {},
      directory,
      loadLsp() {},
    })

    expect(store.session[0]?.title).toBe("Updated Title Via Legacy Event")
  })

  test("cleanupDroppedSessionCaches keeps message and part cache for preserved sessions", () => {
    const keptSessionID = "ses_kept"
    const preservedSessionID = "ses_preserved"
    const droppedSessionID = "ses_dropped"

    const [store, setStore] = createStore(
      baseState({
        session: [rootSession({ id: keptSessionID })],
        message: {
          [keptSessionID]: [userMessage("m1", keptSessionID)],
          [preservedSessionID]: [userMessage("m2", preservedSessionID)],
          [droppedSessionID]: [userMessage("m3", droppedSessionID)],
        },
        part: {
          m1: [textPart("p1", keptSessionID, "m1")],
          m2: [textPart("p2", preservedSessionID, "m2")],
          m3: [textPart("p3", droppedSessionID, "m3")],
        },
      }),
    )

    cleanupDroppedSessionCaches(store, setStore, [rootSession({ id: keptSessionID })], undefined, [preservedSessionID])

    // keptSessionID and preservedSessionID messages/parts are preserved
    expect(store.message[keptSessionID]).toBeDefined()
    expect(store.part.m1).toBeDefined()
    expect(store.message[preservedSessionID]).toBeDefined()
    expect(store.part.m2).toBeDefined()

    // droppedSessionID messages/parts were evicted
    expect(store.message[droppedSessionID]).toBeUndefined()
    expect(store.part.m3).toBeUndefined()
  })

  test("clearPendingSessionPatchesForDirectory clears all buffered patches for a directory", () => {
    const dirA = "/tmp/dirA"
    const dirB = "/tmp/dirB"
    setPendingSessionPatch(dirA, "ses_a1", { title: "Title A1" })
    setPendingSessionPatch(dirB, "ses_b1", { title: "Title B1" })

    expect(getPendingSessionPatch(dirA, "ses_a1")?.title).toBe("Title A1")
    expect(getPendingSessionPatch(dirB, "ses_b1")?.title).toBe("Title B1")

    clearPendingSessionPatchesForDirectory(dirA)

    expect(getPendingSessionPatch(dirA, "ses_a1")).toBeUndefined()
    expect(getPendingSessionPatch(dirB, "ses_b1")?.title).toBe("Title B1")

    clearPendingSessionPatchesForDirectory(dirB)
  })

  test("setPendingSessionPatch evicts oldest patch when max limit of 100 is reached", () => {
    const dir = "/tmp/dirCap"
    clearPendingSessionPatchesForDirectory(dir)

    for (let i = 0; i < 100; i++) {
      setPendingSessionPatch(dir, `ses_${i}`, { title: `Title ${i}` })
    }

    expect(getPendingSessionPatch(dir, "ses_0")).toBeDefined()

    // 101st item should evict ses_0
    setPendingSessionPatch(dir, "ses_100", { title: "Title 100" })
    expect(getPendingSessionPatch(dir, "ses_0")).toBeUndefined()
    expect(getPendingSessionPatch(dir, "ses_100")).toBeDefined()

    clearPendingSessionPatchesForDirectory(dir)
  })

  test("applyDirectoryEvent safely handles malformed or empty session events without throwing", () => {
    const [store, setStore] = createStore(baseState())

    expect(() => {
      applyDirectoryEvent({
        event: { type: "session.next.updated", properties: undefined },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }).not.toThrow()

    expect(() => {
      applyDirectoryEvent({
        event: { type: "session.created", properties: {} },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }).not.toThrow()

    expect(() => {
      applyDirectoryEvent({
        event: { type: "session.deleted", properties: {} },
        store,
        setStore,
        push() {},
        directory: "/tmp",
        loadLsp() {},
      })
    }).not.toThrow()
  })
})
