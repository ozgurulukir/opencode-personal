import { Effect } from "effect"
import { array, check, isRecord, object, stable } from "../assertions"
import { http, route } from "../dsl"
import type { Scenario, TodoInfo } from "../types"

export const v2SessionCrudScenarios: Scenario[] = [
  http.protected
    .post("/api/session", "v2.session.create")
    .at((ctx) => ({ path: "/api/session", headers: ctx.headers(), body: { title: "V2 created session" } }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(typeof body.id === "string", "v2 create should return a session id")
        check(body.title === "V2 created session", "v2 create should use the requested title")
        check(body.directory === ctx.directory, "v2 create should use the scenario directory")
      },
      "status",
    ),
  http.protected
    .get("/api/session/{sessionID}", "v2.session.get")
    .seeded((ctx) => ctx.session({ title: "V2 get session" }))
    .at((ctx) => ({ path: route("/api/session/{sessionID}", { sessionID: ctx.state.id }), headers: ctx.headers() }))
    .json(200, (body, ctx) => {
      object(body)
      check(body.id === ctx.state.id, "v2 get should return the requested session")
      check(body.title === "V2 get session", "v2 get should preserve the seeded title")
    }),
  http.protected
    .get("/api/session/{sessionID}", "v2.session.get.missing")
    .at((ctx) => ({
      path: route("/api/session/{sessionID}", { sessionID: "ses_httpapi_missing" }),
      headers: ctx.headers(),
    }))
    .status(404),
  http.protected
    .patch("/api/session/{sessionID}", "v2.session.update")
    .seeded((ctx) => ctx.session({ title: "V2 before rename" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { title: "V2 after rename" },
    }))
    .json(
      200,
      (body) => {
        object(body)
        check(body.title === "V2 after rename", "v2 update should return the new title")
      },
      "status",
    ),
  http.protected
    .delete("/api/session/{sessionID}", "v2.session.remove")
    .seeded((ctx) => ctx.session({ title: "V2 delete session" }))
    .at((ctx) => ({ path: route("/api/session/{sessionID}", { sessionID: ctx.state.id }), headers: ctx.headers() }))
    .jsonEffect(200, (body, ctx) =>
      Effect.gen(function* () {
        check(body === true, "v2 remove should return true")
        check((yield* ctx.sessionGet(ctx.state.id)) === undefined, "v2 removed session should not remain in storage")
      }),
    ),
  http.protected
    .post("/api/session/{sessionID}/fork", "v2.session.fork")
    .seeded((ctx) => ctx.session({ title: "V2 fork source" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/fork", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: {},
    }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(typeof body.id === "string" && body.id !== ctx.state.id, "v2 fork should return a new session")
      },
      "status",
    ),
  http.protected
    .get("/api/session/{sessionID}/children", "v2.session.children")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const parent = yield* ctx.session({ title: "V2 parent" })
        const child = yield* ctx.session({ title: "V2 child", parentID: parent.id })
        return { parent, child }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/children", { sessionID: ctx.state.parent.id }),
      headers: ctx.headers(),
    }))
    .json(200, (body, ctx) => {
      array(body)
      check(
        body.some((item) => isRecord(item) && item.id === ctx.state.child.id && item.parentID === ctx.state.parent.id),
        "v2 children should include the seeded child",
      )
    }),
  http.protected
    .get("/api/session/status", "v2.session.status")
    .seeded((ctx) => ctx.session({ title: "V2 status session" }))
    .json(200, (body) => {
      check(isRecord(body) && Object.keys(body).length === 0, "an idle session should report no active status")
    }),
  http.protected
    .post("/api/session/{sessionID}/abort", "v2.session.abort")
    .seeded((ctx) => ctx.session({ title: "V2 abort session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/abort", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(200, (body) => {
      check(body === true, "v2 abort should return true")
    }),
  http.protected
    .get("/api/session/{sessionID}/todo", "v2.session.todo")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 todo session" })
        const todos: TodoInfo[] = [{ content: "cover v2 todo", status: "pending", priority: "high" }]
        yield* ctx.todos(session.id, todos)
        return { session, todos }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/todo", { sessionID: ctx.state.session.id }),
      headers: ctx.headers(),
    }))
    .json(200, (body, ctx) => {
      check(stable(body) === stable(ctx.state.todos), "v2 todos should match the seeded state")
    }),
  http.protected
    .get("/api/session/{sessionID}/diff", "v2.session.diff")
    .seeded((ctx) => ctx.session({ title: "V2 diff session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/diff", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(200, (body) => {
      check(Array.isArray(body) && body.length === 0, "a session without changes should have an empty diff")
    }),
]
