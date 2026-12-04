import { NodeHttpServer } from "@effect/platform-node"
import { describe, expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpRouter } from "effect/unstable/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiError, HttpApiGroup } from "effect/unstable/httpapi"
import { SessionShare } from "../../src/share/session"
import { ApiUnauthorizedError } from "../../src/server/routes/instance/httpapi/errors"
import { mapShareFailure } from "../../src/server/routes/instance/httpapi/handlers/session-errors"
import { testEffect } from "../lib/effect"

const MESSAGE = "Cannot share without an active account token. Sign in to an account first."

const Api = HttpApi.make("test-share-error").add(
  HttpApiGroup.make("share").add(
    HttpApiEndpoint.post("missingToken", "/missing-token", {
      success: Schema.String,
      error: [ApiUnauthorizedError, HttpApiError.InternalServerError],
    }),
    HttpApiEndpoint.post("failure", "/failure", {
      success: Schema.String,
      error: [ApiUnauthorizedError, HttpApiError.InternalServerError],
    }),
  ),
)

const handlers = HttpApiBuilder.group(Api, "share", (handlers) =>
  handlers
    .handle("missingToken", () =>
      Effect.fail(mapShareFailure(new SessionShare.ShareAccountError({ message: MESSAGE }))),
    )
    .handle("failure", () => Effect.fail(mapShareFailure(new Error("share server unavailable")))),
)

const apiLayer = HttpRouter.serve(HttpApiBuilder.layer(Api).pipe(Layer.provide(handlers)), {
  disableListenLog: true,
  disableLogger: true,
}).pipe(Layer.provideMerge(NodeHttpServer.layerTest))

const it = testEffect(apiLayer)

describe("share HTTP error mapping", () => {
  it.live("missing account token returns 401 with the sign-in message", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post("/missing-token").pipe(HttpClient.execute)

      expect(response.status).toBe(401)
      expect(yield* response.json).toEqual({ name: "Unauthorized", data: { message: MESSAGE } })
    }),
  )

  it.live("unrelated share failures stay 500", () =>
    Effect.gen(function* () {
      const response = yield* HttpClientRequest.post("/failure").pipe(HttpClient.execute)
      expect(response.status).toBe(500)
    }),
  )
})
