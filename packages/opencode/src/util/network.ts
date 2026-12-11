import dns from "node:dns"
import { Effect, Stream } from "effect"

export function online() {
  const nav = globalThis.navigator
  if (!nav || typeof nav.onLine !== "boolean") return true
  return nav.onLine
}

export function proxied() {
  return !!(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy)
}

function ipv4ToInt(ip: string): number {
  const rawParts = ip.split(".")
  if (rawParts.length !== 4) return -1
  for (const part of rawParts) {
    if (!/^\d+$/.test(part)) return -1
    // Reject leading zeros (octal or ambiguous notation in C/POSIX) to fail closed
    if (part.length > 1 && part.startsWith("0")) return -1
    const n = Number(part)
    if (n < 0 || n > 255) return -1
  }
  const parts = rawParts.map(Number)
  return parts[0] * 16777216 + parts[1] * 65536 + parts[2] * 256 + parts[3]
}

export function isPrivateIPv4(ip: string): boolean {
  // Returns true for any non-global-public IPv4 range so the SSRF guard fails
  // closed on malformed input (ipv4ToInt returns -1) as well as private/reserved ranges.
  const num = ipv4ToInt(ip)
  if (num === -1) return true
  return (
    (num >= 0x00000000 && num <= 0x00ffffff) || // 0.0.0.0/8 "this network"
    (num >= 0x0a000000 && num <= 0x0affffff) || // 10.0.0.0/8
    (num >= 0x64400000 && num <= 0x647fffff) || // 100.64.0.0/10 CGNAT
    (num >= 0x7f000000 && num <= 0x7fffffff) || // 127.0.0.0/8 loopback
    (num >= 0xa9fe0000 && num <= 0xa9feffff) || // 169.254.0.0/16 link-local (incl. 169.254.169.254 IMDS)
    (num >= 0xac100000 && num <= 0xac1fffff) || // 172.16.0.0/12
    (num >= 0xc0000000 && num <= 0xc00000ff) || // 192.0.0.0/24 IETF protocol assignments
    (num >= 0xc0000200 && num <= 0xc00002ff) || // 192.0.2.0/24 TEST-NET-1
    (num >= 0xc0586300 && num <= 0xc05863ff) || // 192.88.99.0/24 deprecated 6to4 relay anycast
    (num >= 0xc0a80000 && num <= 0xc0a8ffff) || // 192.168.0.0/16
    (num >= 0xc6120000 && num <= 0xc613ffff) || // 198.18.0.0/15 benchmarking
    (num >= 0xc6336400 && num <= 0xc63364ff) || // 198.51.100.0/24 TEST-NET-2
    (num >= 0xcb007100 && num <= 0xcb0071ff) || // 203.0.113.0/24 TEST-NET-3
    (num >= 0xe0000000 && num <= 0xefffffff) || // 224.0.0.0/4 multicast
    (num >= 0xf0000000 && num <= 0xffffffff) // 240.0.0.0/4 reserved
  )
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower === "::" || /^::0*[01]$/.test(lower)) return true // unspecified + loopback
  // Expanded or zero-padded unspecified (0:0:0:0:0:0:0:0) and loopback (0:0:0:0:0:0:0:1)
  if (/^(?:0{1,4}:){7}0{0,3}[01]$/.test(lower)) return true
  if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb"))
    return true // fe80::/10 link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true // fc00::/7 unique local
  if (lower.startsWith("ff")) return true // ff00::/8 multicast
  if (lower.startsWith("::ffff:0:")) return true // ::ffff:0:0/96 (IPv4-mapped with leading zero)
  if (lower.startsWith("100::")) return true // 100::/64 discard-only
  if (lower.startsWith("2001:db8:")) return true // 2001:db8::/32 documentation
  if (lower.startsWith("64:ff9b::")) return true // 64:ff9b::/96 NAT64 well-known prefix
  if (lower.startsWith("2001::")) return true // 2001::/32 Teredo
  if (lower.startsWith("2002:")) return true // 2002::/16 6to4 (embeds IPv4)
  if (lower.startsWith("2001:10:") || lower.startsWith("2001:20:")) return true // ORCHID prefixes
  return false
}

function embeddedIPv4(ip: string): string | undefined {
  return ip.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)?.[1]
}

export function isPrivateIP(ip: string): boolean {
  const lower = ip.toLowerCase()
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7)
    if (!v4.includes(":")) return isPrivateIPv4(v4)
    const hex = v4.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hex) {
      const hi = parseInt(hex[1], 16)
      const lo = parseInt(hex[2], 16)
      return isPrivateIPv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
    }
  }
  if (lower.includes(":")) {
    const v4 = embeddedIPv4(lower)
    if (v4 && isPrivateIPv4(v4)) return true
    return isPrivateIPv6(lower)
  }
  return isPrivateIPv4(lower)
}

export function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[(.*?)\]$/, "$1")
}

/**
 * True when the host is a literal IP address (IPv4 or IPv6) rather than a DNS
 * name. Only literal IPs may be classified directly by `isPrivateIP`; DNS names
 * must be judged by the addresses they resolve to.
 */
function isLiteralIPHost(host: string): boolean {
  const isIPv4Literal = ipv4ToInt(host) !== -1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  return host.includes(":") || isIPv4Literal
}

export function isLoopbackHostname(hostname: string): boolean {
  const bare = normalizeHostname(hostname).toLowerCase()
  if (bare === "localhost" || bare.endsWith(".localhost") || bare === "::1") return true
  const num = ipv4ToInt(bare)
  return num >= 0x7f000000 && num <= 0x7fffffff // 127.0.0.0/8
}

export const MAX_REMOTE_CONFIG_BYTES = 2 * 1024 * 1024 // 2MB

export interface SafeUrlOptions {
  allowLocalhost?: boolean
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function normalizeStreamChunk(chunk: unknown, unsupportedMessage: string, encoder: TextEncoder): Uint8Array {
  // Streams are typed Uint8Array but may yield other chunk types at runtime
  // (Bun accepts them on fetch hop 1); normalize before counting/copying.
  if (chunk instanceof Uint8Array) return chunk
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (typeof chunk === "string") return encoder.encode(chunk)
  throw new TypeError(unsupportedMessage)
}

/**
 * A response body crossed its byte cap. Carries the caller-supplied overflow
 * message; callers that classify errors (e.g. skill discovery's retry
 * predicate) can distinguish a permanent size rejection from transient
 * stream read failures without matching on message text.
 */
export class BoundedStreamOverflowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BoundedStreamOverflowError"
  }
}

// Awaited stream cancels are time-bounded: undici cancels settle promptly, so
// this only guards against a body whose cancel() never settles hanging the
// caller instead of surfacing the overflow/abort it was cancelling for.
const CANCEL_TIMEOUT_MS = 1000

async function cancelBounded(cancel: () => Promise<unknown> | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      (async () => {
        try {
          await cancel()
        } catch {}
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CANCEL_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function collectBoundedStream(
  reader: ReadableStreamDefaultReader<unknown>,
  maxBytes: number,
  describeOverflow: () => string,
  options?: { signal?: AbortSignal; unsupportedChunkMessage?: string },
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = []
  const encoder = new TextEncoder()
  const signal = options?.signal
  const unsupportedMessage = options?.unsupportedChunkMessage ?? "Unsupported stream chunk type"
  let total = 0
  // Honor the caller's AbortSignal while buffering: fetch() would, so a
  // hanging stream must not block past an abort (or the size cap).
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    if (signal?.aborted) {
      await cancelBounded(() => reader.cancel())
      signal.throwIfAborted()
    }
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      signal?.throwIfAborted()
      let bytes: Uint8Array
      try {
        bytes = normalizeStreamChunk(value, unsupportedMessage, encoder)
      } catch (error) {
        await cancelBounded(() => reader.cancel())
        throw error
      }
      total += bytes.byteLength
      if (total > maxBytes) {
        await cancelBounded(() => reader.cancel())
        throw new BoundedStreamOverflowError(describeOverflow())
      }
      chunks.push(bytes)
    }
    signal?.throwIfAborted()
  } finally {
    signal?.removeEventListener("abort", onAbort)
    reader.releaseLock?.()
  }
  return concatBytes(chunks, total)
}

/**
 * Reads a response body into bytes, cancelling the stream once the cap is
 * crossed. Chunked responses have no content-length, so the header check alone
 * cannot bound memory usage.
 */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  describeOverflow: (size?: number) => string,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length")
  if (contentLength) {
    const declared = parseInt(contentLength, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      // Await the cancel for determinism: this path already fails, so there
      // is no abort-promptness reason to leave it fire-and-forget (unlike the
      // pre-aborted cancel in guardedFetch, which must throw promptly).
      await cancelBounded(() => response.body?.cancel())
      throw new BoundedStreamOverflowError(describeOverflow(declared))
    }
  }

  const reader = response.body && typeof response.body.getReader === "function" ? response.body.getReader() : undefined
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) throw new BoundedStreamOverflowError(describeOverflow())
    return bytes
  }

  return collectBoundedStream(reader, maxBytes, () => describeOverflow(), {
    unsupportedChunkMessage: "Unsupported response body chunk type",
  })
}

export async function safeFetchJson<T = unknown>(
  url: string,
  what: string,
  options?: RequestInit & { maxBytes?: number; allowLocalhost?: boolean },
): Promise<T> {
  const response = await guardedFetch(url, what, { allowLocalhost: options?.allowLocalhost, ...options })
  if (!response.ok) {
    throw new Error(`failed to fetch ${what} from ${url}: ${response.status}`)
  }

  const maxBytes = options?.maxBytes ?? MAX_REMOTE_CONFIG_BYTES
  const bytes = await readBoundedBytes(response, maxBytes, (size) =>
    size === undefined
      ? `Response size for ${what} from ${url} exceeds maximum allowed size of ${maxBytes} bytes`
      : `Response size for ${what} from ${url} (${size} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
  )
  return JSON.parse(new TextDecoder().decode(bytes)) as T
}

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
// Streamed request bodies are consumed by the first fetch, so they cannot be
// replayed on a redirect hop. Buffer them (bounded) before hop 1 so 307/308
// can replay them faithfully instead of throwing mid-loop.
const MAX_STREAMED_BODY_BYTES = 10 * 1024 * 1024

function isStreamBody(body: RequestInit["body"]): body is ReadableStream<Uint8Array> {
  return !!body && typeof (body as ReadableStream<Uint8Array>).getReader === "function"
}

function bufferStreamBody(
  body: ReadableStream<Uint8Array>,
  what: string,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  return collectBoundedStream(
    body.getReader(),
    MAX_STREAMED_BODY_BYTES,
    () =>
      `Cannot fetch ${what}: streamed request body exceeds maximum replayable size of ${MAX_STREAMED_BODY_BYTES} bytes`,
    {
      signal,
      unsupportedChunkMessage: `Cannot fetch ${what}: unsupported streamed request body chunk type`,
    },
  )
}

export interface FetchTarget {
  /** URL to actually fetch (the validated IP is pinned in for http:// targets). */
  url: URL
  /** Host header to send when the URL is IP-pinned; undefined otherwise. */
  host?: string
}

/**
 * A target rejected by fetch policy (bad scheme, private/internal address).
 * Callers that classify retryability can treat this as permanent while
 * leaving transport and DNS-resolution failures retryable. DNS lookup
 * failures deliberately stay plain Errors: a resolver hiccup may succeed
 * on retry, unlike a policy rejection which never will.
 */
export class FetchTargetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FetchTargetError"
  }
}

/**
 * Validates one fetch target and returns what to fetch:
 * - scheme must be http/https (https-only unless `allowHttp`, which also
 *   requires loopback + allowLocalhost semantics to stay strict elsewhere)
 * - literal and DNS-resolved IPs must be public unless the target is loopback
 *   and `allowLocalhost` is set
 * - http:// targets are pinned to the validated IP with the original host
 *   returned for the Host header, defeating DNS rebinding. https:// targets
 *   are NOT pinned: TLS certificate validation checks the URL host, so an
 *   IP-pinned https request fails certificate verification; instead the DNS
 *   validation runs on every hop, narrowing any rebinding window to the one
 *   lookup performed inside fetch().
 */
export async function validateFetchTarget(
  rawUrl: string,
  what: string,
  options?: SafeUrlOptions & { allowHttp?: boolean },
): Promise<FetchTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new FetchTargetError(`invalid ${what}: ${rawUrl}`)
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new FetchTargetError(`${what} must use http:// or https://: ${rawUrl}`)
  }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (parsed.protocol === "http:" && !(options?.allowHttp || (options?.allowLocalhost && loopback))) {
    throw new FetchTargetError(`${what} must use https://: ${rawUrl}`)
  }

  const bareHost = normalizeHostname(parsed.hostname)
  const allowPrivate = options?.allowLocalhost && loopback

  // Only classify the hostname itself when it is a literal IP — non-IP
  // hostnames (including "localhost") are judged by what DNS resolves them to.
  const isLiteralIP = isLiteralIPHost(bareHost)
  if (isLiteralIP && !allowPrivate && isPrivateIP(bareHost)) {
    throw new FetchTargetError(`Refusing to fetch ${what} from private/internal network target (${bareHost}): ${rawUrl}`)
  }

  let address: string | undefined
  if (!isLiteralIP) {
    let addresses: dns.LookupAddress[]
    try {
      addresses = await dns.promises.lookup(bareHost, { all: true })
    } catch (error) {
      throw new Error(
        `DNS lookup failed for ${what} host (${parsed.hostname}): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (addresses.length === 0) {
      throw new Error(`DNS lookup returned no addresses for ${what} host (${parsed.hostname}): ${rawUrl}`)
    }
    for (const record of addresses) {
      if (!allowPrivate && isPrivateIP(record.address)) {
        throw new FetchTargetError(`Refusing to fetch ${what} from private/internal network target (${record.address}): ${rawUrl}`)
      }
    }
    address = addresses[0]?.address
  } else {
    address = bareHost
  }

  if (parsed.protocol === "http:") {
    const pin = address!.includes(":") ? `[${address!}]` : address!
    const pinned = new URL(parsed.toString())
    pinned.hostname = pin
    return { url: pinned, host: parsed.host }
  }
  return { url: parsed }
}

/**
 * Fetch with SSRF guards: the initial target and every redirect hop are
 * validated (`redirect: "manual"` + bounded loop), and http:// targets are
 * pinned to their validated IP. Use this for any fetch whose URL can be
 * influenced by untrusted input.
 *
 * Redirect policy follows the Fetch spec's HTTP-redirect fetch:
 * - 301/302/303 downgrade any non-GET/HEAD method to GET with no body and no
 *   body headers (Content-Type/Content-Length/Content-Encoding/
 *   Content-Language/Content-Location); GET/HEAD pass through unchanged.
 *   This is broader than the spec for 301/302 (which only converts POST),
 *   per #767: replaying PUT/DELETE bodies after a 301/302 breaks MCP-style
 *   POST endpoints that redirect e.g. `/mcp` -> `/mcp/`.
 * - 307/308 replay the method and body faithfully. Replayable bodies (string,
 *   URLSearchParams, FormData, Blob, ArrayBuffer/views) are re-sent as-is;
 *   streamed bodies are buffered (bounded by MAX_STREAMED_BODY_BYTES) before
 *   the first hop so they survive replay instead of throwing mid-loop.
 * - Cross-origin hops strip Authorization, Proxy-Authorization, and Cookie
 *   (matching browser fetch for Authorization); the strip is sticky for the
 *   rest of the chain. There is no cookie jar, so manually-set headers are
 *   the only credential surface; other custom headers are forwarded
 *   cross-origin by design.
 */
export async function guardedFetch(
  url: string,
  what: string,
  options?: RequestInit & SafeUrlOptions & { allowHttp?: boolean; maxRedirects?: number },
): Promise<Response> {
  const maxRedirects = options?.maxRedirects ?? MAX_REDIRECTS
  if (options?.signal?.aborted) {
    if (isStreamBody(options.body)) void options.body.cancel().catch(() => {})
    options.signal.throwIfAborted()
  }
  let target = await validateFetchTarget(url, what, options)
  // Logical (pre-pin) URL of the current hop: redirect resolution and origin
  // comparison must use the host the caller/server see, not the pinned IP.
  let current = new URL(url)
  let method = (options?.method ?? "GET").toUpperCase()
  let body: BodyInit | undefined = options?.body ?? undefined
  if (isStreamBody(body)) {
    // Mirror fetch(): GET/HEAD cannot carry a body. Reject before draining
    // the caller's stream into the replay buffer.
    if (method === "GET" || method === "HEAD")
      throw new TypeError(`Cannot fetch ${what}: ${method} method cannot have a body`)
    body = await bufferStreamBody(body, what, options?.signal ?? undefined)
  }
  // Persistent header state across hops: redirects may drop credential
  // headers (cross-origin) or body headers (downgraded to GET).
  // Normalize via Headers: spreading a Headers instance (what the MCP SDK
  // sends) into a plain object would silently drop every header.
  const headersState = new Headers(options?.headers)
  for (let hop = 0; ; hop++) {
    const headers = new Headers(headersState)
    if (target.host) headers.set("Host", target.host)
    const response = await fetch(target.url, {
      ...options,
      method,
      body,
      redirect: "manual",
      headers,
    })
    const location = response.headers.get("location")
    if (!REDIRECT_STATUSES.has(response.status) || !location || hop >= maxRedirects) return response
    let next: URL
    try {
      next = new URL(location, current)
    } catch {
      throw new Error(`invalid redirect location for ${what}: ${location}`)
    }
    if (next.origin !== current.origin) {
      headersState.delete("authorization")
      headersState.delete("proxy-authorization")
      headersState.delete("cookie")
    }
    if (
      (response.status === 301 || response.status === 302 || response.status === 303) &&
      method !== "GET" &&
      method !== "HEAD"
    ) {
      method = "GET"
      body = undefined
      headersState.delete("content-type")
      headersState.delete("content-length")
      headersState.delete("content-encoding")
      headersState.delete("content-language")
      headersState.delete("content-location")
    }
    // Release the redirect response before following it; the caller never
    // sees this body.
    void response.body?.cancel().catch(() => {})
    current = next
    target = await validateFetchTarget(next.toString(), what, options)
  }
}

/**
 * Adapts `guardedFetch` to the `fetch(url, init)` shape SDK clients accept as
 * a custom fetch (e.g. MCP transports). Every request and redirect hop is
 * validated like any other guarded fetch; loopback stays allowed by default
 * because local MCP servers are a legitimate target.
 */
export function guardedFetchLike(
  what: string,
  options?: SafeUrlOptions,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return (url, init) => guardedFetch(url.toString(), what, { allowLocalhost: true, ...options, ...init })
}

// Effect-HttpClient counterpart of readBoundedBytes: accumulate the response
// stream until the cap, failing as soon as it is crossed. Chunked responses
// have no reliable content-length, so buffering (arrayBuffer/text) first would
// let a hostile proxy stream unbounded data into memory.
export const readBoundedResponseBytes = (
  response: { readonly stream: Stream.Stream<Uint8Array, unknown> },
  maxBytes: number,
  describeOverflow: (size?: number) => string,
) =>
  Effect.gen(function* () {
    const chunks: Uint8Array[] = []
    let total = 0
    yield* response.stream
      .pipe(
        Stream.mapEffect((chunk: Uint8Array) =>
          Effect.suspend(() => {
            total += chunk.byteLength
            if (total > maxBytes) return Effect.fail(new BoundedStreamOverflowError(describeOverflow(total)))
            chunks.push(chunk)
            return Effect.void
          }),
        ),
        Stream.runDrain,
      )
      .pipe(
        Effect.mapError(
          (error) =>
            error instanceof BoundedStreamOverflowError
              ? error
              : new Error(error instanceof Error ? error.message : String(error)),
        ),
      )
    return concatBytes(chunks, total)
  })
