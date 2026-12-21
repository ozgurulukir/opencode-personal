import { promisify } from "node:util"
import { deflate, gzip } from "node:zlib"
import { Effect } from "effect"
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

const gzipAsync = promisify(gzip)
const deflateAsync = promisify(deflate)

// Mirror of Hono's compressible content-type set so wire behavior matches.
const COMPRESSIBLE_CONTENT_TYPE_REGEX =
  /^\s*(?:text\/(?!event-stream(?:[;\s]|$))[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i

const NO_TRANSFORM_REGEX = /(?:^|,)\s*?no-transform\s*?(?:,|$)/i

const STREAMING_PATHS = new Set(["/event", "/global/event"])
const STREAMING_POST_REGEX = /^\/session\/[^/]+\/(?:message|prompt_async)$/

const THRESHOLD_BYTES = 1024

type Encoding = "gzip" | "deflate"

const SUPPORTED_ENCODINGS: Encoding[] = ["gzip", "deflate"]

// Parse Accept-Encoding per RFC 9110: entries carry optional q-values
// (default 1), q=0 means "not acceptable", and `*` covers encodings not
// listed explicitly. Highest q wins; header order breaks ties.
function pickEncoding(acceptEncoding: string | undefined): Encoding | undefined {
  if (!acceptEncoding) return undefined
  const entries = acceptEncoding
    .split(",")
    .map((part, index) => {
      const [rawName, ...params] = part.split(";")
      const qParam = params.map((param) => param.trim()).find((param) => param.toLowerCase().startsWith("q="))
      const parsed = qParam ? Number.parseFloat(qParam.slice(2)) : 1
      return { name: rawName.trim().toLowerCase(), q: Number.isNaN(parsed) ? 0 : parsed, index }
    })
    .filter((entry) => entry.name !== "")
  const wildcard = entries.find((entry) => entry.name === "*")
  const candidates = SUPPORTED_ENCODINGS.flatMap((name) => {
    const explicit = entries.find((entry) => entry.name === name)
    const entry = explicit ?? wildcard
    if (!entry || entry.q <= 0) return []
    return [{ name, q: entry.q, index: entry.index }]
  })
  candidates.sort((a, b) => b.q - a.q || a.index - b.index)
  return candidates[0]?.name
}

function withVaryAcceptEncoding(response: HttpServerResponse.HttpServerResponse) {
  const vary = response.headers["vary"]
  if (!vary) return HttpServerResponse.setHeader(response, "vary", "Accept-Encoding")
  const tokens = vary.split(",").map((token) => token.trim().toLowerCase())
  if (tokens.includes("accept-encoding") || tokens.includes("*")) return response
  return HttpServerResponse.setHeader(response, "vary", `${vary}, Accept-Encoding`)
}

function pathOf(url: string): string {
  const queryIndex = url.indexOf("?")
  return queryIndex === -1 ? url : url.slice(0, queryIndex)
}

export const compressionLayer = HttpRouter.middleware<{ handles: unknown }>()((effect) =>
  Effect.gen(function* () {
    const response = yield* effect
    const request = yield* HttpServerRequest.HttpServerRequest

    if (request.method === "HEAD") return response
    if (response.headers["content-encoding"]) return response
    if (response.headers["transfer-encoding"]) return response

    const body = response.body
    if (body._tag !== "Uint8Array") return response
    if (body.body.byteLength < THRESHOLD_BYTES) return response

    const cacheControl = response.headers["cache-control"]
    if (cacheControl && NO_TRANSFORM_REGEX.test(cacheControl)) return response

    const path = pathOf(request.url)
    if (STREAMING_PATHS.has(path)) return response
    if (request.method === "POST" && STREAMING_POST_REGEX.test(path)) return response

    const contentType = body.contentType
    if (!COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType)) return response

    const encoding = pickEncoding(request.headers["accept-encoding"])
    if (!encoding) return response

    const compressed = yield* Effect.promise(() =>
      encoding === "gzip" ? gzipAsync(body.body) : deflateAsync(body.body),
    )
    return withVaryAcceptEncoding(
      HttpServerResponse.setHeader(
        HttpServerResponse.setBody(response, HttpBody.uint8Array(compressed, contentType)),
        "content-encoding",
        encoding,
      ),
    )
  }),
).layer
