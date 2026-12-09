import { afterEach, describe, expect } from "bun:test"
import path from "path"
import { Cause, Effect, Exit } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import type { Agent } from "../../src/agent/agent"
import { InstanceState } from "../../src/effect/instance-state"
import { Session } from "../../src/session/session"
import { insertReminders, type RemindersDeps } from "../../src/session/loop/reminders"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import PROMPT_PLAN from "../../src/session/prompt/plan.txt"
import BUILD_SWITCH from "../../src/session/prompt/build-switch.txt"

const it = testEffect(CrossSpawnSpawner.defaultLayer)

const sessionID = SessionID.make("ses_reminders")
const originalFlag = Flag.OPENCODE_EXPERIMENTAL_PLAN_MODE

afterEach(() => {
  ;(Flag as { OPENCODE_EXPERIMENTAL_PLAN_MODE: boolean }).OPENCODE_EXPERIMENTAL_PLAN_MODE = originalFlag
})

function setExperimentalPlanMode(value: boolean) {
  ;(Flag as { OPENCODE_EXPERIMENTAL_PLAN_MODE: boolean }).OPENCODE_EXPERIMENTAL_PLAN_MODE = value
}

const textPart = (messageID: MessageID, text: string): MessageV2.TextPart => ({
  id: PartID.ascending(),
  sessionID,
  messageID,
  type: "text",
  text,
})

const userMessage = (parts: MessageV2.Part[], id = MessageID.ascending()): MessageV2.WithParts => ({
  info: {
    id,
    sessionID,
    role: "user",
    time: { created: 0 },
    agent: "build",
    model: { providerID: "test", modelID: "test-model" },
    tools: {},
  } as unknown as MessageV2.User,
  parts,
})

const assistantMessage = (agent: string): MessageV2.WithParts => ({
  info: {
    id: MessageID.ascending(),
    sessionID,
    role: "assistant",
    time: { created: 0, completed: 1 },
    parentID: MessageID.ascending(),
    modelID: "test-model",
    providerID: "test",
    mode: agent,
    agent,
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as unknown as MessageV2.Assistant,
  parts: [],
})

const agentInfo = (name: string): Agent.Info => ({ name, mode: "primary", permission: [], options: {} }) as Agent.Info

const sessionInfo = (slug: string): Session.Info =>
  ({ id: sessionID, slug, time: { created: 1_700_000_000_000 } }) as Session.Info

function setup(opts: { exists?: boolean; ensureDir?: Effect.Effect<void, Error> } = {}) {
  const calls = {
    updated: [] as MessageV2.Part[],
    ensured: [] as string[],
  }
  const deps: RemindersDeps = {
    sessions: {
      updatePart: (part: MessageV2.Part) => {
        calls.updated.push(part)
        return Effect.succeed(part)
      },
    } as unknown as Session.Interface,
    fsys: {
      existsSafe: () => Effect.succeed(opts.exists ?? false),
      ensureDir: (dir: string) => {
        calls.ensured.push(dir)
        return opts.ensureDir ?? Effect.void
      },
    } as unknown as RemindersDeps["fsys"],
  }
  return { deps, calls }
}

describe("session.loop.reminders (insertReminders)", () => {
  describe("without experimental plan mode", () => {
    it.live("returns the input unchanged when there is no user message", () =>
      Effect.gen(function* () {
        setExperimentalPlanMode(false)
        const { deps } = setup()
        const messages = [assistantMessage("build")]
        const result = yield* insertReminders(deps, {
          messages,
          agent: agentInfo("build"),
          session: sessionInfo("plain"),
        })
        expect(result).toBe(messages)
      }),
    )

    it.live("returns the input unchanged when neither plan reminder applies", () =>
      Effect.gen(function* () {
        setExperimentalPlanMode(false)
        const { deps, calls } = setup()
        const messages = [userMessage([textPart(MessageID.ascending(), "hi")])]
        const result = yield* insertReminders(deps, {
          messages,
          agent: agentInfo("build"),
          session: sessionInfo("plain"),
        })
        expect(result).toBe(messages)
        expect(calls.updated).toEqual([])
      }),
    )

    it.live("appends the plan prompt to the last user message for the plan agent", () =>
      Effect.gen(function* () {
        setExperimentalPlanMode(false)
        const { deps } = setup()
        const user = userMessage([textPart(MessageID.ascending(), "hi")])
        const result = yield* insertReminders(deps, {
          messages: [user],
          agent: agentInfo("plan"),
          session: sessionInfo("plain"),
        })
        expect(result).toHaveLength(1)
        expect(result[0].parts).toHaveLength(2)
        const part = result[0].parts[1]
        expect(part.type).toBe("text")
        if (part.type !== "text") return
        expect(part.text).toBe(PROMPT_PLAN)
        expect(part.synthetic).toBe(true)
        expect(part.messageID).toBe(user.info.id)
        expect(part.sessionID).toBe(sessionID)
      }),
    )

    it.live("appends the build switch when leaving plan mode", () =>
      Effect.gen(function* () {
        setExperimentalPlanMode(false)
        const { deps } = setup()
        const user = userMessage([textPart(MessageID.ascending(), "go")])
        const result = yield* insertReminders(deps, {
          messages: [user, assistantMessage("plan")],
          agent: agentInfo("build"),
          session: sessionInfo("plain"),
        })
        expect(result).toHaveLength(2)
        const part = result[0].parts[1]
        expect(part.type).toBe("text")
        if (part.type !== "text") return
        expect(part.text).toBe(BUILD_SWITCH)
        expect(part.synthetic).toBe(true)
      }),
    )

    it.live("targets the last user message and preserves the surrounding messages", () =>
      Effect.gen(function* () {
        setExperimentalPlanMode(false)
        const { deps } = setup()
        const first = userMessage([textPart(MessageID.ascending(), "first")])
        const second = userMessage([textPart(MessageID.ascending(), "second")])
        const tail = assistantMessage("build")
        const result = yield* insertReminders(deps, {
          messages: [first, second, tail],
          agent: agentInfo("plan"),
          session: sessionInfo("plain"),
        })
        expect(result).toHaveLength(3)
        expect(result[0]).toBe(first)
        expect(result[2]).toBe(tail)
        expect(result[1].parts).toHaveLength(2)
      }),
    )
  })

  describe("with experimental plan mode", () => {
    it.live("leaves messages untouched when switching from plan without a plan file", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: false })
          const messages = [userMessage([textPart(MessageID.ascending(), "go")]), assistantMessage("plan")]
          const result = yield* insertReminders(deps, {
            messages,
            agent: agentInfo("build"),
            session: sessionInfo("switch-no-file"),
          })
          expect(result).toBe(messages)
          expect(calls.updated).toEqual([])
        }),
      ),
    )

    it.live("persists a build-switch part pointing at the existing plan file", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: true })
          const session = sessionInfo("switch-with-file")
          const result = yield* insertReminders(deps, {
            messages: [userMessage([textPart(MessageID.ascending(), "go")]), assistantMessage("plan")],
            agent: agentInfo("build"),
            session,
          })
          const plan = Session.plan(session, yield* InstanceState.context)
          expect(calls.updated).toHaveLength(1)
          const part = calls.updated[0]
          expect(part.type).toBe("text")
          if (part.type !== "text") return
          expect(part.text).toContain(BUILD_SWITCH)
          expect(part.text).toContain(`A plan file exists at ${plan}`)
          expect(part.synthetic).toBe(true)
          expect(result[0].parts.at(-1)).toBe(part)
        }),
      ),
    )

    it.live("leaves messages untouched when already in plan mode and the assistant was plan", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: false })
          const messages = [userMessage([textPart(MessageID.ascending(), "keep planning")]), assistantMessage("plan")]
          const result = yield* insertReminders(deps, {
            messages,
            agent: agentInfo("plan"),
            session: sessionInfo("plan-stay"),
          })
          expect(result).toBe(messages)
          expect(calls.updated).toEqual([])
          expect(calls.ensured).toEqual([])
        }),
      ),
    )

    it.live("leaves messages untouched for a build agent that was never in plan mode", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: false })
          const messages = [userMessage([textPart(MessageID.ascending(), "hi")])]
          const result = yield* insertReminders(deps, {
            messages,
            agent: agentInfo("build"),
            session: sessionInfo("build-no-plan"),
          })
          expect(result).toBe(messages)
          expect(calls.updated).toEqual([])
        }),
      ),
    )

    it.live("creates the plan directory and persists a plan-mode reminder when no plan file exists", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: false })
          const session = sessionInfo("plan-new-file")
          const result = yield* insertReminders(deps, {
            messages: [userMessage([textPart(MessageID.ascending(), "start planning")])],
            agent: agentInfo("plan"),
            session,
          })
          const plan = Session.plan(session, yield* InstanceState.context)
          expect(calls.ensured).toEqual([path.dirname(plan)])
          expect(calls.updated).toHaveLength(1)
          const part = calls.updated[0]
          expect(part.type).toBe("text")
          if (part.type !== "text") return
          expect(part.text).toContain("Plan mode is active")
          expect(part.text).toContain(`No plan file exists yet. You should create your plan at ${plan}`)
          expect(result[0].parts.at(-1)).toBe(part)
        }),
      ),
    )

    it.live("skips ensureDir and points at the existing plan file", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps, calls } = setup({ exists: true })
          const session = sessionInfo("plan-existing-file")
          yield* insertReminders(deps, {
            messages: [userMessage([textPart(MessageID.ascending(), "start planning")])],
            agent: agentInfo("plan"),
            session,
          })
          const plan = Session.plan(session, yield* InstanceState.context)
          expect(calls.ensured).toEqual([])
          expect(calls.updated).toHaveLength(1)
          const part = calls.updated[0]
          if (part.type !== "text") return
          expect(part.text).toContain(`A plan file already exists at ${plan}`)
        }),
      ),
    )

    it.live("dies when the plan directory cannot be created", () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          setExperimentalPlanMode(true)
          const { deps } = setup({ exists: false, ensureDir: Effect.fail(new Error("EACCES")) })
          const exit = yield* insertReminders(deps, {
            messages: [userMessage([textPart(MessageID.ascending(), "start planning")])],
            agent: agentInfo("plan"),
            session: sessionInfo("plan-error"),
          }).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(true)
        }),
      ),
    )
  })
})
