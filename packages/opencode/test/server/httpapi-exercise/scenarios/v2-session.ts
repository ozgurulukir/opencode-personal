import { Effect } from "effect"
import { array, check, isRecord, object, stable } from "../assertions"
import { http, route } from "../dsl"
import type { Scenario, TodoInfo } from "../types"
import { settleAsyncRun, summaryText } from "./helpers"

function cursor(input: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(input)).toString("base64url")
}

export const v2SessionScenarios: Scenario[] = [
  http.protected
    .get("/api/session", "v2.session.list")
    .at((ctx) => ({ path: "/api/session?roots=true", headers: ctx.headers() }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session", "v2.session.list.filters")
    .at((ctx) => ({
      path: `/api/session?${new URLSearchParams({
        limit: "2",
        order: "asc",
        path: ".",
        roots: "false",
        start: "0",
        search: "missing",
        directory: ctx.directory ?? "",
      })}`,
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session", "v2.session.list.cursor")
    .at((ctx) => ({
      path: `/api/session?${new URLSearchParams({
        limit: "2",
        directory: ctx.directory ?? "",
        cursor: cursor({
          id: "ses_httpapi_missing",
          time: 0,
          order: "desc",
          direction: "next",
          directory: ctx.directory,
        }),
      })}`,
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session", "v2.session.list.cursor.invalid")
    .at((ctx) => ({
      path: `/api/session?${new URLSearchParams({
        cursor: cursor({ id: "ses_httpapi_missing", time: 0, order: "desc", direction: "next" }),
        search: "not-allowed-with-cursor",
      })}`,
      headers: ctx.headers(),
    }))
    .status(400, undefined, "none"),
  http.protected
    .get("/api/session/{sessionID}/context", "v2.session.context")
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/context", { sessionID: "ses_httpapi_missing" }),
      headers: ctx.headers(),
    }))
    .json(200, array, "none"),
  http.protected
    .get("/api/session/{sessionID}/message", "v2.session.messages")
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/message", { sessionID: "ses_httpapi_missing" }),
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session/{sessionID}/message", "v2.session.messages.params")
    .at((ctx) => ({
      path: `${route("/api/session/{sessionID}/message", { sessionID: "ses_httpapi_missing" })}?${new URLSearchParams({
        limit: "2",
        order: "asc",
      })}`,
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session/{sessionID}/message", "v2.session.messages.cursor")
    .at((ctx) => ({
      path: `${route("/api/session/{sessionID}/message", { sessionID: "ses_httpapi_missing" })}?${new URLSearchParams({
        limit: "2",
        directory: ctx.directory ?? "",
        cursor: cursor({ id: "msg_httpapi_missing", time: 0, order: "desc", direction: "next" }),
      })}`,
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body) => {
        object(body)
        array(body.items)
        object(body.cursor)
      },
      "none",
    ),
  http.protected
    .get("/api/session/{sessionID}/message", "v2.session.messages.cursor.invalid")
    .at((ctx) => ({
      path: `${route("/api/session/{sessionID}/message", { sessionID: "ses_httpapi_missing" })}?${new URLSearchParams({
        cursor: cursor({ id: "msg_httpapi_missing", time: 0, order: "desc", direction: "next" }),
        order: "asc",
      })}`,
      headers: ctx.headers(),
    }))
    .status(400, undefined, "none"),
  http.protected
    .post("/api/session/{sessionID}/prompt", "v2.session.prompt.invalid")
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/prompt", { sessionID: "ses_httpapi_missing" }),
      headers: ctx.headers(),
      body: {},
    }))
    .status(400, undefined, "none"),
  http.protected
    .post("/api/session/{sessionID}/prompt", "v2.session.prompt")
    .preserveDatabase()
    .withLlm()
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 prompt session" })
        yield* ctx.llmText("fake v2 assistant")
        yield* ctx.llmText("fake v2 assistant")
        return session
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/prompt", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { prompt: { text: "hello v2" } },
    }))
    .json(200, (body) => {
      object(body)
      object(body.user)
      check(body.user.type === "user", "v2 prompt should return a user message")
      check(
        typeof body.user.text === "string" && body.user.text.includes("hello v2"),
        "v2 user message should contain the prompt text",
      )
      object(body.assistant)
      check(body.assistant.type === "assistant", "v2 prompt should return the final assistant message")
    }),
  http.protected
    .post("/api/session/{sessionID}/compact", "v2.session.compact")
    .seeded((ctx) => ctx.session({ title: "Compact session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/compact", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .status(204, undefined, "none"),
  http.protected
    .post("/api/session/{sessionID}/wait", "v2.session.wait")
    .seeded((ctx) => ctx.session({ title: "Wait session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/wait", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .status(204, undefined, "none"),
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
  http.protected
    .post("/api/session/{sessionID}/prompt_async", "v2.session.prompt_async")
    .preserveDatabase()
    .withLlm()
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 async prompt" })
        yield* ctx.llmText("fake v2 async assistant")
        yield* ctx.llmText("fake v2 async assistant")
        return session
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/prompt_async", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: {
        agent: "build",
        model: { providerID: "test", modelID: "test-model" },
        parts: [{ type: "text", text: "hello async v2" }],
      },
    }))
    .status(
      204,
      (ctx) =>
        Effect.gen(function* () {
          yield* ctx.llmWait(1)
          yield* settleAsyncRun(ctx, ctx.state.id)
        }),
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/command", "v2.session.command")
    .preserveDatabase()
    .withLlm()
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 command session" })
        yield* ctx.llmText("v2 command done")
        yield* ctx.llmText("v2 command done")
        return session
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/command", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { command: "init", arguments: "", model: "test/test-model" },
    }))
    .jsonEffect(
      200,
      (body, ctx) =>
        Effect.gen(function* () {
          object(body)
          object(body.user)
          check(body.user.type === "user", "v2 command should return the user message")
          object(body.assistant)
          check(body.assistant.type === "assistant", "v2 command should return the assistant message")
          yield* ctx.llmWait(1)
        }),
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/init", "v2.session.init")
    .preserveDatabase()
    .withLlm()
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 init session" })
        const message = yield* ctx.message(session.id, { text: "initialize v2" })
        yield* ctx.llmText("v2 initialized")
        yield* ctx.llmText("v2 initialized")
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/init", { sessionID: ctx.state.session.id }),
      headers: ctx.headers(),
      body: { providerID: "test", modelID: "test-model", messageID: ctx.state.message.info.id },
    }))
    .jsonEffect(
      200,
      (body, ctx) =>
        Effect.gen(function* () {
          check(body === true, "v2 init should return true")
          yield* ctx.llmWait(1)
        }),
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/shell", "v2.session.shell")
    .preserveDatabase()
    .seeded((ctx) => ctx.session({ title: "V2 shell session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/shell", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { agent: "build", model: { providerID: "test", modelID: "test-model" }, command: "printf v2-shell-ok" },
    }))
    .status(
      204,
      (ctx) =>
        Effect.gen(function* () {
          const messages = yield* ctx.messages(ctx.state.id)
          check(
            messages.some((item) => item.info.role === "assistant"),
            "v2 shell should persist an assistant message",
          )
        }),
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/summarize", "v2.session.summarize")
    .preserveDatabase()
    .withLlm()
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 summarize session" })
        yield* ctx.message(session.id, { text: "summarize v2 work" })
        yield* ctx.llmText(summaryText)
        yield* ctx.llmText(summaryText)
        return session
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/summarize", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
      body: { providerID: "test", modelID: "test-model", auto: false },
    }))
    .jsonEffect(
      200,
      (body, ctx) =>
        Effect.gen(function* () {
          check(body === true, "v2 summarize should return true")
          const messages = yield* ctx.messages(ctx.state.id)
          check(
            messages.some((item) => item.info.role === "assistant" && item.info.summary === true),
            "v2 summarize should create a summary assistant message",
          )
          yield* ctx.llmWait(1)
        }),
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/revert", "v2.session.revert")
    .seeded((ctx) =>
      Effect.gen(function* () {
        const session = yield* ctx.session({ title: "V2 revert session" })
        const message = yield* ctx.message(session.id, { text: "revert v2" })
        return { session, message }
      }),
    )
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/revert", { sessionID: ctx.state.session.id }),
      headers: ctx.headers(),
      body: { messageID: ctx.state.message.info.id },
    }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(body.id === ctx.state.session.id, "v2 revert should return the session")
        check(
          isRecord(body.revert) && body.revert.messageID === ctx.state.message.info.id,
          "v2 revert should record the reverted message",
        )
      },
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/unrevert", "v2.session.unrevert")
    .seeded((ctx) => ctx.session({ title: "V2 unrevert session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/unrevert", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(body.id === ctx.state.id, "v2 unrevert should return the session")
      },
      "status",
    ),
  http.protected
    .post("/api/session/{sessionID}/share", "v2.session.share")
    .seeded((ctx) => ctx.session({ title: "V2 share session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/share", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(body.id === ctx.state.id, "v2 share should return the session")
      },
      "status",
    ),
  http.protected
    .delete("/api/session/{sessionID}/share", "v2.session.unshare")
    .seeded((ctx) => ctx.session({ title: "V2 unshare session" }))
    .at((ctx) => ({
      path: route("/api/session/{sessionID}/share", { sessionID: ctx.state.id }),
      headers: ctx.headers(),
    }))
    .json(
      200,
      (body, ctx) => {
        object(body)
        check(body.id === ctx.state.id, "v2 unshare should return the session")
      },
      "status",
    ),
]
