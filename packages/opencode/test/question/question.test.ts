import { afterEach, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Question } from "../../src/question"
import { Bus } from "../../src/bus"
import { Instance } from "../../src/project/instance"
import { WithInstance } from "../../src/project/with-instance"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { QuestionID } from "../../src/question/schema"
import { disposeAllInstances, provideInstance, reloadTestInstance, tmpdirScoped } from "../fixture/fixture"
import { SessionID } from "../../src/session/schema"
import { testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"

const it = testEffect(Layer.mergeAll(Question.defaultLayer, CrossSpawnSpawner.defaultLayer))

let blockPublish = false
let publishStarted: Deferred.Deferred<void> | undefined
let publishGate: Deferred.Deferred<void> | undefined
let published = false
const blockingLayer = Layer.mergeAll(
  Question.layer.pipe(
    Layer.provide(
      Layer.mock(Bus.Service, {
        publish: () =>
          blockPublish
            ? Effect.gen(function* () {
                if (publishStarted) yield* Deferred.succeed(publishStarted, undefined)
                if (publishGate) yield* Deferred.await(publishGate)
                published = true
              })
            : Effect.void,
      }),
    ),
  ),
  CrossSpawnSpawner.defaultLayer,
)
const itBlocking = testEffect(blockingLayer)

const askEffect = Effect.fn("QuestionTest.ask")(function* (input: {
  sessionID: SessionID
  questions: ReadonlyArray<Question.Info>
  tool?: Question.Tool
}) {
  const question = yield* Question.Service
  return yield* question.ask(input)
})

const listEffect = Question.Service.use((svc) => svc.list())

const replyEffect = Effect.fn("QuestionTest.reply")(function* (input: {
  requestID: QuestionID
  answers: ReadonlyArray<Question.Answer>
}) {
  const question = yield* Question.Service
  yield* question.reply(input)
})

const rejectEffect = Effect.fn("QuestionTest.reject")(function* (id: QuestionID) {
  const question = yield* Question.Service
  yield* question.reject(id)
})

const rejectForSessionEffect = Effect.fn("QuestionTest.rejectForSession")(function* (sessionID: SessionID) {
  const question = yield* Question.Service
  yield* question.rejectForSession(sessionID)
})

afterEach(async () => {
  await disposeAllInstances()
})

/** Reject all pending questions so dangling Deferred fibers don't hang the test. */
const rejectAll = Effect.gen(function* () {
  yield* Effect.forEach(yield* listEffect, (req) => rejectEffect(req.id), { discard: true })
})

const waitForPending = (count: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < 100; i++) {
      const pending = yield* listEffect
      if (pending.length === count) return pending
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.fail(new Error(`timed out waiting for ${count} pending question request(s)`))
  })

it.instance(
  "ask - remains pending until answered",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(1)).toHaveLength(1)
      yield* rejectAll
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
    }),
  { git: true },
)

it.instance(
  "ask - adds to pending list",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Option 1", description: "First option" },
            { label: "Option 2", description: "Second option" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)
      expect(pending[0].questions).toEqual(questions)
      yield* rejectAll
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
    }),
  { git: true },
)

// reply tests

it.instance(
  "reply - resolves the pending ask with answers",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Option 1", description: "First option" },
            { label: "Option 2", description: "Second option" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      const requestID = pending[0].id

      yield* replyEffect({
        requestID,
        answers: [["Option 1"]],
      })

      expect(yield* Fiber.join(fiber)).toEqual([["Option 1"]])
    }),
  { git: true },
)

it.instance(
  "reply - removes from pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)

      yield* replyEffect({
        requestID: pending[0].id,
        answers: [["Option 1"]],
      })
      yield* Fiber.join(fiber)

      const after = yield* listEffect
      expect(after.length).toBe(0)
    }),
  { git: true },
)

it.instance(
  "reply - does nothing for unknown requestID",
  () =>
    replyEffect({
      requestID: QuestionID.make("que_unknown"),
      answers: [["Option 1"]],
    }),
  { git: true },
)

itBlocking.instance(
  "reply - interruption during publish resolves the asker and delivers the event",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      publishStarted = started
      publishGate = gate
      published = false
      blockPublish = true
      try {
        const fiber = yield* askEffect({
          sessionID: SessionID.make("ses_test"),
          questions: [
            {
              question: "What would you like to do?",
              header: "Action",
              options: [{ label: "Option 1", description: "First option" }],
            },
          ],
        }).pipe(Effect.forkScoped)

        const pending = yield* waitForPending(1)
        const replyFiber = yield* replyEffect({
          requestID: pending[0].id,
          answers: [["Option 1"]],
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(started)

        // Interruption is deferred while publish is blocked, then released so
        // the reply fiber can finish publishing the event.
        const interrupt = yield* Fiber.interrupt(replyFiber).pipe(Effect.forkScoped)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(interrupt)

        const result = yield* Effect.exit(Fiber.join(fiber).pipe(Effect.timeout("2 seconds")))
        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) expect(result.value).toEqual([["Option 1"]])
        expect(published).toBe(true)
      } finally {
        blockPublish = false
        publishGate = undefined
        publishStarted = undefined
      }
    }),
  { git: true },
)

itBlocking.instance(
  "reject - interruption during publish rejects the asker and delivers the event",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      publishStarted = started
      publishGate = gate
      published = false
      blockPublish = true
      try {
        const fiber = yield* askEffect({
          sessionID: SessionID.make("ses_test"),
          questions: [
            {
              question: "What would you like to do?",
              header: "Action",
              options: [{ label: "Option 1", description: "First option" }],
            },
          ],
        }).pipe(Effect.forkScoped)

        const pending = yield* waitForPending(1)
        const rejectFiber = yield* rejectEffect(pending[0].id).pipe(Effect.forkScoped)
        yield* Deferred.await(started)

        const interrupt = yield* Fiber.interrupt(rejectFiber).pipe(Effect.forkScoped)
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(interrupt)

        const exit = yield* Fiber.await(fiber)
        expect(exit._tag).toBe("Failure")
        if (exit._tag === "Failure") expect(exit.cause.toString()).toContain("QuestionRejectedError")
        expect(published).toBe(true)
      } finally {
        blockPublish = false
        publishGate = undefined
        publishStarted = undefined
      }
    }),
  { git: true },
)

it.instance(
  "reply - logs answer count instead of answer text",
  () =>
    Effect.gen(function* () {
      const infos: { message?: unknown; data?: Record<string, unknown> }[] = []
      const logger = Log._internal.loggers.get("question")
      if (!logger) throw new Error("question logger not found")
      const original = logger.info
      logger.info = (message, data) => {
        infos.push({ message, data })
      }
      try {
        const fiber = yield* askEffect({
          sessionID: SessionID.make("ses_test"),
          questions: [
            {
              question: "What would you like to do?",
              header: "Action",
              options: [{ label: "Option 1", description: "First option" }],
            },
          ],
        }).pipe(Effect.forkScoped)
        const pending = yield* waitForPending(1)
        yield* replyEffect({
          requestID: pending[0].id,
          answers: [["secret-answer-sentinel"]],
        })
        yield* Fiber.join(fiber)

        const serialized = JSON.stringify(infos)
        expect(serialized).not.toContain("secret-answer-sentinel")
        expect(serialized).toContain("answerCount")
      } finally {
        logger.info = original
      }
    }),
  { git: true },
)

// reject tests

it.instance(
  "reject - throws RejectedError",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      yield* rejectEffect(pending[0].id)

      const exit = yield* Fiber.await(fiber)
      expect(exit._tag).toBe("Failure")
      if (exit._tag === "Failure") expect(exit.cause.toString()).toContain("QuestionRejectedError")
    }),
  { git: true },
)

it.instance(
  "reject - removes from pending list",
  () =>
    Effect.gen(function* () {
      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions: [
          {
            question: "What would you like to do?",
            header: "Action",
            options: [
              { label: "Option 1", description: "First option" },
              { label: "Option 2", description: "Second option" },
            ],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)
      expect(pending.length).toBe(1)

      yield* rejectEffect(pending[0].id)
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure")

      const after = yield* listEffect
      expect(after.length).toBe(0)
    }),
  { git: true },
)

it.instance("reject - does nothing for unknown requestID", () => rejectEffect(QuestionID.make("que_unknown")), {
  git: true,
})

it.instance(
  "rejectForSession - rejects all pending questions for the session and leaves other sessions untouched",
  () =>
    Effect.gen(function* () {
      // No-op when nothing is pending for the session.
      yield* rejectForSessionEffect(SessionID.make("ses_idle"))
      expect(yield* listEffect).toHaveLength(0)

      const question = (text: string) => [{ question: text, header: "H", options: [{ label: "A", description: "a" }] }]

      const fiber1 = yield* askEffect({
        sessionID: SessionID.make("ses_cancel"),
        questions: question("First?"),
      }).pipe(Effect.forkScoped)

      const fiber2 = yield* askEffect({
        sessionID: SessionID.make("ses_cancel"),
        questions: question("Second?"),
      }).pipe(Effect.forkScoped)

      const other = yield* askEffect({
        sessionID: SessionID.make("ses_other"),
        questions: question("Other?"),
      }).pipe(Effect.forkScoped)

      expect(yield* waitForPending(3)).toHaveLength(3)

      yield* rejectForSessionEffect(SessionID.make("ses_cancel"))

      for (const fiber of [fiber1, fiber2]) {
        const exit = yield* Fiber.await(fiber)
        expect(exit._tag).toBe("Failure")
        if (exit._tag === "Failure") expect(exit.cause.toString()).toContain("QuestionRejectedError")
      }

      const remaining = yield* listEffect
      expect(remaining).toHaveLength(1)
      expect(remaining[0].sessionID).toBe(SessionID.make("ses_other"))

      yield* rejectAll
      expect((yield* Fiber.await(other))._tag).toBe("Failure")
    }),
  { git: true },
)

// multiple questions tests

it.instance(
  "ask - handles multiple questions",
  () =>
    Effect.gen(function* () {
      const questions = [
        {
          question: "What would you like to do?",
          header: "Action",
          options: [
            { label: "Build", description: "Build the project" },
            { label: "Test", description: "Run tests" },
          ],
        },
        {
          question: "Which environment?",
          header: "Env",
          options: [
            { label: "Dev", description: "Development" },
            { label: "Prod", description: "Production" },
          ],
        },
      ]

      const fiber = yield* askEffect({
        sessionID: SessionID.make("ses_test"),
        questions,
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(1)

      yield* replyEffect({
        requestID: pending[0].id,
        answers: [["Build"], ["Dev"]],
      })

      expect(yield* Fiber.join(fiber)).toEqual([["Build"], ["Dev"]])
    }),
  { git: true },
)

// list tests

it.instance(
  "list - returns all pending requests",
  () =>
    Effect.gen(function* () {
      const fiber1 = yield* askEffect({
        sessionID: SessionID.make("ses_test1"),
        questions: [
          {
            question: "Question 1?",
            header: "Q1",
            options: [{ label: "A", description: "A" }],
          },
        ],
      }).pipe(Effect.forkScoped)

      const fiber2 = yield* askEffect({
        sessionID: SessionID.make("ses_test2"),
        questions: [
          {
            question: "Question 2?",
            header: "Q2",
            options: [{ label: "B", description: "B" }],
          },
        ],
      }).pipe(Effect.forkScoped)

      const pending = yield* waitForPending(2)
      expect(pending.length).toBe(2)
      yield* rejectAll
      expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
      expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
    }),
  { git: true },
)

it.instance(
  "list - returns empty when no pending",
  () =>
    Effect.gen(function* () {
      const pending = yield* listEffect
      expect(pending.length).toBe(0)
    }),
  { git: true },
)

it.live("questions stay isolated by directory", () =>
  Effect.gen(function* () {
    const one = yield* tmpdirScoped({ git: true })
    const two = yield* tmpdirScoped({ git: true })

    const fiber1 = yield* askEffect({
      sessionID: SessionID.make("ses_one"),
      questions: [
        {
          question: "Question 1?",
          header: "Q1",
          options: [{ label: "A", description: "A" }],
        },
      ],
    }).pipe(provideInstance(one), Effect.forkScoped)

    const fiber2 = yield* askEffect({
      sessionID: SessionID.make("ses_two"),
      questions: [
        {
          question: "Question 2?",
          header: "Q2",
          options: [{ label: "B", description: "B" }],
        },
      ],
    }).pipe(provideInstance(two), Effect.forkScoped)

    const onePending = yield* waitForPending(1).pipe(provideInstance(one))
    const twoPending = yield* waitForPending(1).pipe(provideInstance(two))

    expect(onePending.length).toBe(1)
    expect(twoPending.length).toBe(1)
    expect(onePending[0].sessionID).toBe(SessionID.make("ses_one"))
    expect(twoPending[0].sessionID).toBe(SessionID.make("ses_two"))

    yield* rejectEffect(onePending[0].id).pipe(provideInstance(one))
    yield* rejectEffect(twoPending[0].id).pipe(provideInstance(two))

    expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
    expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
  }),
)

it.live("pending question rejects on instance dispose", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const fiber = yield* askEffect({
      sessionID: SessionID.make("ses_dispose"),
      questions: [
        {
          question: "Dispose me?",
          header: "Dispose",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ],
    }).pipe(provideInstance(dir), Effect.forkScoped)

    expect(yield* waitForPending(1).pipe(provideInstance(dir))).toHaveLength(1)
    yield* Effect.promise(() =>
      WithInstance.provide({ directory: dir, fn: () => InstanceRuntime.disposeInstance(Instance.current) }),
    )

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
  }),
)

it.live("pending question rejects on instance reload", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    const fiber = yield* askEffect({
      sessionID: SessionID.make("ses_reload"),
      questions: [
        {
          question: "Reload me?",
          header: "Reload",
          options: [{ label: "Yes", description: "Yes" }],
        },
      ],
    }).pipe(provideInstance(dir), Effect.forkScoped)

    expect(yield* waitForPending(1).pipe(provideInstance(dir))).toHaveLength(1)
    yield* Effect.promise(() => reloadTestInstance({ directory: dir }))

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
  }),
)
