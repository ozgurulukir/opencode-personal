import { expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import * as Log from "@opencode-ai/core/util/log"
import { Bus } from "../../src/bus"
import { Permission } from "../../src/permission"
import { PermissionID } from "../../src/permission/schema"
import { Question } from "../../src/question"
import { Session } from "../../src/session/session"
import { SessionPrompt } from "../../src/session/prompt"
import { provideTmpdirInstance } from "../fixture/fixture"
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
