import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/unstable/http"
import { WorkspaceID } from "../../src/control-plane/schema"
import { Database } from "../../src/storage/db"
import { EventSequenceTable } from "../../src/sync/event.sql"
import { fenceLayer } from "../../src/server/routes/instance/httpapi/middleware/fence"
import * as Fence from "../../src/server/shared/fence"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"

describe("Fence.scope", () => {
  const url = (path: string) => new URL(path, "http://localhost")

  test("scopes session-targeted paths to the targeted session", () => {
    expect(Fence.scope(url("/session/ses_123/message"))).toEqual(["ses_123"])
    expect(Fence.scope(url("/session/ses_123"))).toEqual(["ses_123"])
  })

  test("leaves paths without a session target unscoped", () => {
    expect(Fence.scope(url("/session"))).toBeUndefined()
    expect(Fence.scope(url("/session/status"))).toBeUndefined()
    expect(Fence.scope(url("/config"))).toBeUndefined()
  })

  test("falls back to the full scan for fork, which spawns a child aggregate", () => {
    expect(Fence.scope(url("/session/ses_123/fork"))).toBeUndefined()
  })
})

const bump = (aggregateID: string, seq: number) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .insert(EventSequenceTable)
        .values({ aggregate_id: aggregateID, seq })
        .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq } })
        .run(),
    ),
  )

const seedRow = (aggregateID: string) => bump(aggregateID, 1)

const serve = (path: HttpRouter.PathInput, handler: Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  HttpRouter.add("POST", path, handler).pipe(Layer.provide(fenceLayer), HttpRouter.serve, Layer.build)

// Requests run against a scratch router wrapped by the fence middleware. Each
// mutating handler bumps the event-sequence rows itself, so the fence header
// can be asserted directly against what the middleware loaded and diffed.
const it = testEffect(
  Layer.mergeAll(
    Layer.effectDiscard(
      Effect.gen(function* () {
        const original = Flag.OPENCODE_WORKSPACE_ID
        yield* Effect.promise(() => resetDatabase())
        Flag.OPENCODE_WORKSPACE_ID = WorkspaceID.make("wrk_test")
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            Flag.OPENCODE_WORKSPACE_ID = original
            await resetDatabase()
          }),
        )
      }),
    ),
    NodeHttpServer.layerTest,
    NodeServices.layer,
  ),
)

describe("Fence middleware", () => {
  it.live("scopes a session-targeted mutating request to the targeted aggregate", () =>
    Effect.gen(function* () {
      yield* seedRow("ses_aaa")
      yield* seedRow("ses_bbb")
      yield* seedRow("agg_other")
      // The handler bumps rows beyond the targeted session; a scoped load must
      // not observe them, so none of them may appear in the fence header.
      yield* serve(
        "/session/ses_aaa/message",
        Effect.all([bump("ses_aaa", 2), bump("ses_bbb", 2), bump("agg_other", 2)], { discard: true }).pipe(
          Effect.as(HttpServerResponse.empty({ status: 200 })),
        ),
      )

      const response = yield* HttpClient.post("/session/ses_aaa/message")

      expect(response.status).toBe(200)
      expect(JSON.parse(response.headers["x-opencode-sync"])).toEqual({ ses_aaa: 2 })
    }),
  )

  it.live("keeps the full diff on mutating requests without a session target", () =>
    Effect.gen(function* () {
      yield* seedRow("ses_aaa")
      yield* seedRow("ses_bbb")
      yield* seedRow("agg_other")
      yield* serve(
        "/find",
        Effect.all([bump("ses_aaa", 2), bump("ses_bbb", 2)], { discard: true }).pipe(
          Effect.as(HttpServerResponse.empty({ status: 200 })),
        ),
      )

      const response = yield* HttpClient.post("/find")

      expect(response.status).toBe(200)
      expect(JSON.parse(response.headers["x-opencode-sync"])).toEqual({ ses_aaa: 2, ses_bbb: 2 })
    }),
  )
})
