import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import Http from "node:http"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Queue } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http"
import * as Socket from "effect/socket/Socket"
import { HttpApiProxy } from "../../src/server/routes/instance/httpapi/middleware/proxy"
import { testEffect } from "../lib/effect"

function serverUrl() {
  return HttpServer.HttpServer.use((server) => Effect.succeed(HttpServer.formatAddress(server.address)))
}

const testServerLayer = Layer.mergeAll(
  NodeHttpServer.layer(Http.createServer, { host: "127.0.0.1", port: 0 }),
  NodeServices.layer,
  FetchHttpClient.layer,
  Socket.layerWebSocketConstructorGlobal,
)
const it = testEffect(testServerLayer)

type TestHandler<E, R> = (
  request: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>

function listenServer<E, R>(handler: TestHandler<E, R>) {
  return Effect.gen(function* () {
    yield* HttpServer.serveEffect()(HttpServerRequest.HttpServerRequest.use(handler))
    return yield* serverUrl()
  })
}

function listenTestServer<E, R>(handler: TestHandler<E, R>) {
  return Effect.gen(function* () {
    // Build into the current test scope so the listener stays alive until the
    // test finishes. Using Effect.provide here would release it immediately.
    const context = yield* Layer.build(NodeHttpServer.layer(Http.createServer, { host: "127.0.0.1", port: 0 }))
    const server = Context.get(context, HttpServer.HttpServer)
    yield* server.serve(HttpServerRequest.HttpServerRequest.use(handler))
    return HttpServer.formatAddress(server.address)
  })
}

function echoWebSocket(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const socket = yield* Effect.orDie(request.upgrade)
    const writer = yield* socket.writer
    const write = (chunk: Uint8Array | string | Socket.CloseEvent) => writer.write(chunk)
    // The upstream announces the negotiated protocol, then echoes every
    // received frame. The assertions use those messages to prove proxy flow.
    // In 4.2.1 the reader acquisition runs the handshake, so writing the
    // protocol line after acquiring it mirrors the old runRaw(onOpen).
    const reader = yield* socket.reader
    yield* write(`protocol:${request.headers["sec-websocket-protocol"] ?? "none"}`).pipe(
      Effect.catch(() => Effect.void),
    )
    yield* Effect.forever(
      Effect.flatMap(reader.pull, (messages) =>
        Effect.forEach(messages, (message) => write(`echo:${String(message)}`), { discard: true }),
      ),
    ).pipe(Effect.catch(() => Effect.void))
    return HttpServerResponse.empty()
  })
}

describe("HttpApi workspace proxy", () => {
  it.live("proxies HTTP request and returns streamed response with status and headers", () =>
    Effect.gen(function* () {
      const url = yield* listenServer(
        Effect.fnUntraced(function* (req: HttpServerRequest.HttpServerRequest) {
          const body = yield* req.text
          return yield* HttpServerResponse.json(
            { path: req.url, method: req.method, body },
            {
              status: 201,
              headers: {
                "content-encoding": "identity",
                "content-length": "999",
                "x-remote": "yes",
              },
            },
          )
        }),
      )

      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/session/abc", { method: "POST", body: "request-body" }),
      )
      const httpClient = yield* HttpClient.HttpClient
      const response = yield* HttpApiProxy.http(
        httpClient,
        `${url}/session/abc?keep=yes`,
        { "x-extra": "injected" },
        request,
      )

      expect(response.status).toBe(201)
      const client = HttpServerResponse.toClientResponse(response)
      expect(yield* client.json).toEqual({
        path: "/session/abc?keep=yes",
        method: "POST",
        body: "request-body",
      })
      expect(response.headers["x-remote"]).toBe("yes")
      expect(response.headers["content-encoding"]).toBeUndefined()
      expect(response.headers["content-length"]).toBeUndefined()
    }),
  )

  it.live("streams the request body through the real Node adapter", () =>
    Effect.gen(function* () {
      const upstream = yield* listenServer(
        Effect.fnUntraced(function* (req: HttpServerRequest.HttpServerRequest) {
          const body = yield* req.text
          return yield* HttpServerResponse.json({ method: req.method, body })
        }),
      )

      // A second real Node listener whose handler proxies the inbound request
      // onward — its request.source is a Node IncomingMessage, not a web
      // Request, which is exactly the production adapter shape.
      const proxyUrl = yield* listenTestServer(
        Effect.fnUntraced(function* (req: HttpServerRequest.HttpServerRequest) {
          const httpClient = yield* HttpClient.HttpClient
          return yield* HttpApiProxy.http(httpClient, `${upstream}/session/abc`, undefined, req)
        }),
      )

      const response = yield* HttpClientRequest.post(`${proxyUrl}/anything`)
        .pipe(
          HttpClientRequest.bodyText("proxied-payload"),
          HttpClientRequest.setHeader("content-type", "text/plain"),
          HttpClient.execute,
        )
        .pipe(Effect.flatMap((res) => res.json))

      expect(response).toEqual({ method: "POST", body: "proxied-payload" })
    }),
  )

  it.live("strips sensitive response headers from upstream", () =>
    Effect.gen(function* () {
      const request = HttpServerRequest.fromWeb(new Request("http://localhost/test"))
      const client = HttpClient.make((req) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response("ok", {
              headers: {
                "set-cookie": "session=leak",
                "x-forwarded-for": "1.2.3.4",
                "x-forwarded-host": "evil.example",
                "x-forwarded-proto": "https",
                forwarded: "for=1.2.3.4",
                "x-real-ip": "1.2.3.4",
                "x-remote": "kept",
              },
            }),
          ),
        ),
      )
      const response = yield* HttpApiProxy.http(client, "http://upstream/test", undefined, request)

      expect(response.headers["set-cookie"]).toBeUndefined()
      expect(response.headers["x-forwarded-for"]).toBeUndefined()
      expect(response.headers["x-forwarded-host"]).toBeUndefined()
      expect(response.headers["x-forwarded-proto"]).toBeUndefined()
      expect(response.headers["forwarded"]).toBeUndefined()
      expect(response.headers["x-real-ip"]).toBeUndefined()
      expect(response.headers["x-remote"]).toBe("kept")
    }),
  )

  it.live("returns 500 when remote is unreachable", () =>
    Effect.gen(function* () {
      const request = HttpServerRequest.fromWeb(new Request("http://localhost/anything"))
      const httpClient = yield* HttpClient.HttpClient
      const response = yield* HttpApiProxy.http(httpClient, "http://127.0.0.1:1/unreachable", undefined, request)

      expect(response.status).toBe(500)
    }),
  )

  it.live("strips opencode-internal headers and merges extra headers", () =>
    Effect.gen(function* () {
      let forwarded: Record<string, string> = {}
      const url = yield* listenServer((req) =>
        Effect.sync(() => {
          forwarded = req.headers
          return HttpServerResponse.empty()
        }),
      )

      const request = HttpServerRequest.fromWeb(
        new Request("http://localhost/test", {
          headers: {
            "x-opencode-directory": "/secret/path",
            "x-opencode-workspace": "ws_123",
            "x-custom": "preserved",
          },
        }),
      )
      const httpClient = yield* HttpClient.HttpClient
      yield* HttpApiProxy.http(httpClient, `${url}/test`, { "x-injected": "extra" }, request)

      expect(forwarded["x-opencode-directory"]).toBeUndefined()
      expect(forwarded["x-opencode-workspace"]).toBeUndefined()
      expect(forwarded["x-custom"]).toBe("preserved")
      expect(forwarded["x-injected"]).toBe("extra")
    }),
  )

  it.live("proxies websocket messages and protocols", () =>
    Effect.gen(function* () {
      const upstreamUrl = yield* listenTestServer(echoWebSocket)

      // Client -> proxy listener -> HttpApiProxy.websocket -> upstream listener.
      // The client never connects to upstream directly.
      const proxyUrl = yield* listenServer((request) => HttpApiProxy.websocket(request, `${upstreamUrl}/echo`))

      const socket = yield* Socket.makeWebSocket(`${proxyUrl.replace(/^http/, "ws")}/proxy`, {
        protocols: "chat",
      })
      const messages = yield* Queue.unbounded<string>()
      const reader = yield* socket.reader
      yield* Effect.forever(
        Effect.flatMap(reader.pull, (pullMessages) =>
          Effect.forEach(pullMessages, (message) => Queue.offer(messages, String(message)), { discard: true }),
        ),
      ).pipe(Effect.forkScoped)
      const writer = yield* socket.writer
      const write = (chunk: Uint8Array | string | Socket.CloseEvent) => writer.write(chunk)

      expect(yield* Queue.take(messages)).toBe("protocol:chat")
      yield* write("hello")
      expect(yield* Queue.take(messages)).toBe("echo:hello")
    }),
  )
})
