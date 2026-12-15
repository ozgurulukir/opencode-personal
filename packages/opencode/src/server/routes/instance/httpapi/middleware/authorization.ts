import { ServerAuth } from "@/server/auth"
import { Effect, Layer, Redacted } from "effect"
import { Base64 } from "effect/encoding"
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiError, HttpApiMiddleware } from "effect/http-api"
import { hasPtyConnectTicketURL, isPtyConnectPath } from "@/server/shared/pty-ticket"
import { isPublicUIPath } from "@/server/shared/public-ui"
import { EventPaths } from "../event"

const AUTH_TOKEN_QUERY = "auth_token"
const UNAUTHORIZED = 401
const WWW_AUTHENTICATE = 'Basic realm="Secure Area"'

// Avoid HttpApiSecurity alternatives here: Effect security middleware wraps the
// full handler, so a downstream failure can make the next auth alternative run
// and remap an authorized NotFound into Unauthorized.
export class Authorization extends HttpApiMiddleware.Service<Authorization>()(
  "@opencode/ExperimentalHttpApiAuthorization",
  {
    error: HttpApiError.UnauthorizedNoContent,
  },
) {}

function emptyCredential() {
  return {
    username: "",
    password: Redacted.make(""),
  }
}

function validateCredential<A, E, R extends HttpServerRequest.HttpServerRequest>(
  effect: Effect.Effect<A, E, R>,
  credential: ServerAuth.DecodedCredentials,
  config: ServerAuth.Info,
) {
  return Effect.gen(function* () {
    if (!ServerAuth.required(config)) return yield* effect
    if (!ServerAuth.authorized(credential, config)) {
      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeader(response, "www-authenticate", WWW_AUTHENTICATE)),
      )
      return yield* new HttpApiError.Unauthorized({})
    }
    return yield* effect
  })
}

function decodeCredential(input: string) {
  return Effect.fromResult(Base64.decodeString(input)).pipe(
      Effect.match({
        onFailure: emptyCredential,
        onSuccess: (header) => {
          // RFC 7617: the user-id cannot contain a colon, so split at the first
          // one. Splitting on every colon rejects valid passwords containing ":".
          const separator = header.indexOf(":")
          if (separator === -1) return emptyCredential()
          return {
            username: header.slice(0, separator),
            password: Redacted.make(header.slice(separator + 1)),
          }
        },
      }),
    )
}

function credentialFromRequest(request: HttpServerRequest.HttpServerRequest) {
  // Typed API groups are consumed by header-capable clients (SDK/TUI fetch).
  return credentialFromURL(new URL(request.url, "http://localhost"), request, "never")
}

function credentialFromURL(
  url: URL,
  request: HttpServerRequest.HttpServerRequest,
  queryScope: "never" | "websocket-or-ui",
) {
  // Query-string credentials leak into access logs, browser history, and
  // Referer headers, so they are only accepted where custom headers are
  // impossible: WebSocket upgrades (the pty terminal), and the UI catch-all
  // route — which only receives requests that matched no API route (browser
  // page navigations; entry.tsx consumes and strips the token). Raw API
  // routes (/event, /doc, the pty connect path) and every typed API group
  // must authenticate via the Authorization header.
  const allowQueryToken =
    queryScope === "websocket-or-ui" &&
    (request.headers.upgrade?.toLowerCase() === "websocket" || !isRawApiPath(url.pathname))
  if (!allowQueryToken) return credentialFromHeadersOnly(request)
  const token = url.searchParams.get(AUTH_TOKEN_QUERY)
  if (token) return decodeCredential(token)
  return credentialFromHeadersOnly(request)
}

// Raw routes the router middleware wraps and that are consumed by
// header-capable clients, so query credentials are rejected there. A new raw
// API route must be added here — unlisted paths fall through to the UI
// catch-all semantics and keep accepting query credentials.
function isRawApiPath(pathname: string) {
  return pathname === "/doc" || pathname === EventPaths.event || isPtyConnectPath(pathname)
}

function credentialFromHeadersOnly(request: HttpServerRequest.HttpServerRequest) {
  const match = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? "")
  if (match) return decodeCredential(match[1])
  return Effect.succeed(emptyCredential())
}

function validateRawCredential<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  credential: ServerAuth.DecodedCredentials,
  config: ServerAuth.Info,
) {
  if (!ServerAuth.required(config)) return effect
  if (!ServerAuth.authorized(credential, config))
    return Effect.succeed(
      HttpServerResponse.empty({
        status: UNAUTHORIZED,
        headers: { "www-authenticate": WWW_AUTHENTICATE },
      }),
    )
  return effect
}

export const authorizationRouterMiddleware = HttpRouter.middleware()(
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config)) return (effect) => effect

    return (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        if (isPublicUIPath(request.method, url.pathname)) return yield* effect
        if (hasPtyConnectTicketURL(url)) return yield* effect
        return yield* credentialFromURL(url, request, "websocket-or-ui").pipe(
          Effect.flatMap((credential) => validateRawCredential(effect, credential, config)),
        )
      })
  }),
)

export const authorizationLayer = Layer.effect(
  Authorization,
  Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config)) return Authorization.of((effect) => effect)
    return Authorization.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        return yield* credentialFromRequest(request).pipe(
          Effect.flatMap((credential) => validateCredential(effect, credential, config)),
        )
      }),
    )
  }),
)
