import { Effect } from "effect"
import { check, isRecord, object } from "../assertions"
import { http, route } from "../dsl"
import type { Scenario } from "../types"
import { settleAsyncRun, summaryText } from "./helpers"

export const v2SessionActionsScenarios: Scenario[] = [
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
