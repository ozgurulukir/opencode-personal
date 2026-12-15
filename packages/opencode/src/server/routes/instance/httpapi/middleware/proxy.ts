import { ProxyUtil } from "@/server/proxy-util"
import { Effect, Stream } from "effect"
import { HttpBody, HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as Socket from "effect/socket/Socket"
import { WebSocketTracker } from "../websocket-tracker"
import * as Log from "@opencode-ai/core/util/log"

function effectifyWriter(writer: Socket.Writer) {
  return (chunk: Uint8Array | string | Socket.CloseEvent) => writer.write(chunk)
}

function requestBody(request: HttpServerRequest.HttpServerRequest) {
  if (request.method === "GET" || request.method === "HEAD") return HttpBody.empty
  const len = request.headers["content-length"]
  const options = {
    contentType: request.headers["content-type"],
    contentLength: len ? Number(len) : undefined,
  }
  const web = request.source instanceof Request ? request.source : undefined
  if (web) return HttpBody.raw(web.body ?? null, options)
  // The Node adapter's source is a Node IncomingMessage, so its body is not a
  // web Request body. Stream it instead of silently dropping the payload of
  // every proxied mutating request.
  return HttpBody.stream(request.stream, options.contentType, options.contentLength)
}

export function websocket(
  request: HttpServerRequest.HttpServerRequest,
  target: string | URL,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Socket.WebSocketConstructor> {
  return Effect.scoped(
    Effect.gen(function* () {
      const inbound = yield* Effect.orDie(request.upgrade)
      const outbound = yield* Socket.makeWebSocket(ProxyUtil.websocketTargetURL(target), {
        protocols: ProxyUtil.websocketProtocols(request.headers),
      })
      const inboundWriter = yield* inbound.writer
      const writeInbound = effectifyWriter(inboundWriter)
      const outboundWriter = yield* outbound.writer
      const writeOutbound = effectifyWriter(outboundWriter)
      const closeSocket = (
        socket: Socket.Socket,
        write: (event: Socket.CloseEvent) => Effect.Effect<void, unknown>,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* socket.reader
            yield* write(WebSocketTracker.SERVER_CLOSING_EVENT()).pipe(Effect.catch(() => Effect.void))
          }),
        ).pipe(
          Effect.timeout("1 second"),
          Effect.catchCause(() => Effect.void),
        )
      const closeAccepted = Effect.all([closeSocket(inbound, writeInbound), closeSocket(outbound, writeOutbound)], {
        concurrency: "unbounded",
        discard: true,
      })
      const registered = yield* WebSocketTracker.register(
        Effect.all(
          [
            writeInbound(WebSocketTracker.SERVER_CLOSING_EVENT()),
            writeOutbound(WebSocketTracker.SERVER_CLOSING_EVENT()),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      )
      if (!registered) {
        yield* closeAccepted
        return HttpServerResponse.empty()
      }

      const outboundReader = yield* outbound.reader
      yield* Effect.forever(
        Effect.flatMap(outboundReader.pull, (messages) =>
          Effect.forEach(messages, (message) => writeInbound(message), { discard: true }),
        ),
      ).pipe(
        Effect.catchTag("SocketError", (error) => {
          const reason = error.reason
          const close =
            reason._tag === "SocketCloseError" ? new Socket.CloseEvent(reason.code, reason.closeReason) : new Socket.CloseEvent(1011, "proxy error")
          return writeInbound(close).pipe(Effect.catch(() => Effect.void))
        }),
        Effect.forkScoped,
      )

      const inboundReader = yield* inbound.reader
      yield* Effect.forever(
        Effect.flatMap(inboundReader.pull, (messages) =>
          Effect.forEach(
            messages,
            (message) => writeOutbound(typeof message === "string" ? message : message.slice()),
            { discard: true },
          ),
        ),
      ).pipe(
        Effect.catch(() => Effect.void),
        Effect.ensuring(writeOutbound(new Socket.CloseEvent()).pipe(Effect.catch(() => Effect.void))),
      )
      return HttpServerResponse.empty()
    }).pipe(Effect.orDie),
  )
}

function statusText(response: unknown) {
  return (response as { source?: Response }).source?.statusText
}

export function http(
  client: HttpClient.HttpClient,
  url: string | URL,
  extra: HeadersInit | undefined,
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<HttpServerResponse.HttpServerResponse> {
  return Effect.gen(function* () {
    const response = yield* client.execute(
      HttpClientRequest.make(request.method as never)(url, {
        headers: ProxyUtil.headers(request.headers as HeadersInit, extra),
        body: requestBody(request),
      }),
    )
    const headers = new Headers(response.headers as HeadersInit)
    headers.delete("content-encoding")
    headers.delete("content-length")
    ProxyUtil.sanitizeResponseHeaders(headers)

    return HttpServerResponse.stream(response.stream.pipe(Stream.catchCause(() => Stream.empty)), {
      status: response.status,
      statusText: statusText(response),
      headers,
    })
  }).pipe(
    Effect.catch((err) => {
      Log.Default.error("http proxy request failed", { url: String(url), error: err })
      return Effect.succeed(HttpServerResponse.empty({ status: 500 }))
    }),
  )
}

export * as HttpApiProxy from "./proxy"
