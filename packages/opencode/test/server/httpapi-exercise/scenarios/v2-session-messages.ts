import { Effect } from "effect"
import { check, isRecord, object } from "../assertions"
import { http, route } from "../dsl"
import type { Scenario } from "../types"

export const v2SessionMessagesScenarios: Scenario[] = [
  http.protected
    .get("/api/session/{sessionID}/message/{messageID}", "v2.session.message")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 message get" })
        const message = yield* ctx.message(session.id, { text: "read v2" })
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/message/{messageID}", {
        sessionID: ctx.state.session.id,
        messageID: ctx.state.message.info.id,
      }),
      headers: ctx.headers(),
    }))
    .json(200, (body, ctx) => {
      object(body)
      check(
        isRecord(body.info) && body.info.id === ctx.state.message.info.id,
        "v2 message should return the seeded message",
      )
      check(
        Array.isArray(body.parts) && body.parts.some((part) => isRecord(part) && part.id === ctx.state.message.part.id),
        "v2 message should include the seeded part",
      )
    }),
  http.protected
    .delete("/api/session/{sessionID}/message/{messageID}", "v2.session.deleteMessage")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 message delete" })
        const message = yield* ctx.message(session.id, { text: "delete v2 message" })
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/message/{messageID}", {
        sessionID: ctx.state.session.id,
        messageID: ctx.state.message.info.id,
      }),
      headers: ctx.headers(),
    }))
    .jsonEffect(200, (body, ctx) =>
      Effect.gen(function* () {
        check(body === true, "v2 delete message should return true")
        check((yield* ctx.messages(ctx.state.session.id)).length === 0, "v2 deleted message should not remain")
      }),
    ),
  http.protected
    .delete("/api/session/{sessionID}/message/{messageID}/part/{partID}", "v2.session.deletePart")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 part delete" })
        const message = yield* ctx.message(session.id, { text: "delete v2 part" })
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/message/{messageID}/part/{partID}", {
        sessionID: ctx.state.session.id,
        messageID: ctx.state.message.info.id,
        partID: ctx.state.message.part.id,
      }),
      headers: ctx.headers(),
    }))
    .jsonEffect(200, (body, ctx) =>
      Effect.gen(function* () {
        check(body === true, "v2 delete part should return true")
        check((yield* ctx.messages(ctx.state.session.id))[0]?.parts.length === 0, "v2 deleted part should not remain")
      }),
    ),
  http.protected
    .patch("/api/session/{sessionID}/message/{messageID}/part/{partID}", "v2.session.updatePart")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 part update" })
        const message = yield* ctx.message(session.id, { text: "before v2" })
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/message/{messageID}/part/{partID}", {
        sessionID: ctx.state.session.id,
        messageID: ctx.state.message.info.id,
        partID: ctx.state.message.part.id,
      }),
      headers: ctx.headers(),
      body: { ...ctx.state.message.part, text: "after v2" },
    }))
    .json(
      200,
      (body) => {
        object(body)
        check(body.type === "text" && body.text === "after v2", "v2 updated part should be returned")
      },
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/permissions/{permissionID}", "v2.session.permission")
    .seeded((ctx) => ctx.session({ title: "V2 permission session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/permissions/{permissionID}", {
        sessionID: ctx.state.id,
        permissionID: "per_httpapi_v2",
      }),
      headers: ctx.headers(),
      body: { response: "once" },
    }))
    .json(200, (body) => {
      check(body === true, "v2 permission response should return true even without a pending request")
    }),
  http.protected
    .post("/api/session/{sessionID}/predict", "v2.session.predict")
    .seeded((ctx) => ctx.session({ title: "V2 predict session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/predict", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(200, (body) => {
      object(body)
      check(typeof body.prediction === "string", "v2 predict should return a string prediction")
    }),
]
