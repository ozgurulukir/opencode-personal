import { afterEach, describe, expect, jest, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import {
  parseJwtClaims,
  extractAccountIdFromClaims,
  extractAccountId,
  waitForOAuthCallback,
  startOAuthServer,
  stopOAuthServer,
  CodexAuthPlugin,
  OAUTH_PORT,
  OAUTH_FALLBACK_PORT,
  type IdTokenClaims,
} from "../../src/plugin/codex"

function createTestJwt(payload: object): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  return `${header}.${body}.sig`
}

describe("plugin.codex", () => {
  describe("parseJwtClaims", () => {
    test("parses valid JWT with claims", () => {
      const payload = { email: "test@example.com", chatgpt_account_id: "acc-123" }
      const jwt = createTestJwt(payload)
      const claims = parseJwtClaims(jwt)
      expect(claims).toEqual(payload)
    })

    test("returns undefined for JWT with less than 3 parts", () => {
      expect(parseJwtClaims("invalid")).toBeUndefined()
      expect(parseJwtClaims("only.two")).toBeUndefined()
    })

    test("returns undefined for invalid base64", () => {
      expect(parseJwtClaims("a.!!!invalid!!!.b")).toBeUndefined()
    })

    test("returns undefined for invalid JSON payload", () => {
      const header = Buffer.from("{}").toString("base64url")
      const invalidJson = Buffer.from("not json").toString("base64url")
      expect(parseJwtClaims(`${header}.${invalidJson}.sig`)).toBeUndefined()
    })
  })

  describe("extractAccountIdFromClaims", () => {
    test("extracts chatgpt_account_id from root", () => {
      const claims: IdTokenClaims = { chatgpt_account_id: "acc-root" }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-root")
    })

    test("extracts chatgpt_account_id from nested https://api.openai.com/auth", () => {
      const claims: IdTokenClaims = {
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-nested" },
      }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-nested")
    })

    test("prefers root over nested", () => {
      const claims: IdTokenClaims = {
        chatgpt_account_id: "acc-root",
        "https://api.openai.com/auth": { chatgpt_account_id: "acc-nested" },
      }
      expect(extractAccountIdFromClaims(claims)).toBe("acc-root")
    })

    test("extracts from organizations array as fallback", () => {
      const claims: IdTokenClaims = {
        organizations: [{ id: "org-123" }, { id: "org-456" }],
      }
      expect(extractAccountIdFromClaims(claims)).toBe("org-123")
    })

    test("returns undefined when no accountId found", () => {
      const claims: IdTokenClaims = { email: "test@example.com" }
      expect(extractAccountIdFromClaims(claims)).toBeUndefined()
    })
  })

  describe("extractAccountId", () => {
    test("extracts from id_token first", () => {
      const idToken = createTestJwt({ chatgpt_account_id: "from-id-token" })
      const accessToken = createTestJwt({ chatgpt_account_id: "from-access-token" })
      expect(
        extractAccountId({
          id_token: idToken,
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("from-id-token")
    })

    test("falls back to access_token when id_token has no accountId", () => {
      const idToken = createTestJwt({ email: "test@example.com" })
      const accessToken = createTestJwt({
        "https://api.openai.com/auth": { chatgpt_account_id: "from-access" },
      })
      expect(
        extractAccountId({
          id_token: idToken,
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("from-access")
    })

    test("returns undefined when no tokens have accountId", () => {
      const token = createTestJwt({ email: "test@example.com" })
      expect(
        extractAccountId({
          id_token: token,
          access_token: token,
          refresh_token: "rt",
        }),
      ).toBeUndefined()
    })

    test("handles missing id_token", () => {
      const accessToken = createTestJwt({ chatgpt_account_id: "acc-123" })
      expect(
        extractAccountId({
          id_token: "",
          access_token: accessToken,
          refresh_token: "rt",
        }),
      ).toBe("acc-123")
    })
  })
})

describe("waitForOAuthCallback", () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  test("times out the current flow when no callback arrives", async () => {
    jest.useFakeTimers()
    const pending = waitForOAuthCallback(
      { verifier: "v", challenge: "c" },
      "state-solo",
      "http://127.0.0.1:1455/auth/callback",
    )
    const outcome = pending.then(
      () => "resolved",
      (error: Error) => error.message,
    )

    jest.advanceTimersByTime(5 * 60 * 1000)

    expect(await outcome).toBe("OAuth callback timeout - authorization took too long")
  })

  test("a stale timeout from a superseded flow does not kill the current flow", async () => {
    jest.useFakeTimers()

    const first = waitForOAuthCallback(
      { verifier: "v1", challenge: "c1" },
      "state-1",
      "http://127.0.0.1:1455/auth/callback",
    )
    // The superseded flow is abandoned by its caller; ignore its outcome.
    first.catch(() => {})

    // A second authorize() two minutes later overwrites the shared pending
    // flow, but the first flow's five-minute timer is still armed.
    jest.advanceTimersByTime(2 * 60 * 1000)
    const second = waitForOAuthCallback(
      { verifier: "v2", challenge: "c2" },
      "state-2",
      "http://127.0.0.1:1455/auth/callback",
    )
    const secondOutcome = second.then(
      () => "resolved",
      (error: Error) => error.message,
    )

    // t=5min: the stale first timer fires. It must be a no-op; the buggy
    // version cleared the second flow's pending state and stopped the server.
    jest.advanceTimersByTime(3 * 60 * 1000)

    // t=7min: the second flow's own timer fires. Because the second flow is
    // still intact it rejects with its genuine timeout instead of hanging.
    jest.advanceTimersByTime(2 * 60 * 1000)
    jest.useRealTimers()

    const hung = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("second OAuth flow hung")), 50))
    expect(await Promise.race([secondOutcome, hung])).toBe("OAuth callback timeout - authorization took too long")
  })
})

describe("startOAuthServer", () => {
  afterEach(() => {
    // A failing assertion mid-test must not leave the listener (or a blocker)
    // bound to the fixed port for the rest of the file.
    stopOAuthServer()
  })

  test("concurrent starts share one callback server and stop remains live", async () => {
    // Defensive: a leftover listener from a crashed prior run would break the
    // fixed-port listen below.
    stopOAuthServer()

    // Two near-simultaneous authorize() calls both reach startOAuthServer.
    // Without the shared in-flight promise, the loser's EADDRINUSE catch
    // cleared the module reference after the winner assigned it, so
    // stopOAuthServer() no-op'd and the listener leaked until restart.
    const [first, second] = await Promise.all([startOAuthServer(), startOAuthServer()])
    expect(second.port).toBe(first.port)
    expect(second.redirectUri).toBe(first.redirectUri)
    // The provider allow-list matches this IP-literal form (the reference
    // client sends it). A regression back to `localhost` would both miss the
    // loopback-only IPv4 bind and risk the allow-list.
    expect(first.redirectUri).toBe(`http://127.0.0.1:${OAUTH_PORT}/auth/callback`)

    // The server is actually listening (loopback-only since the redirect URI
    // pins 127.0.0.1 — probing via localhost would resolve to ::1 and miss).
    const probe = await fetch(`http://127.0.0.1:${first.port}/nonexistent`)
    expect(probe.status).toBe(404)

    // stopOAuthServer must actually stop it (the clobber bug made it a no-op).
    stopOAuthServer()
    await new Promise((resolve) => setTimeout(resolve, 50))
    let stopped = false
    try {
      await fetch(`http://127.0.0.1:${first.port}/nonexistent`)
    } catch {
      stopped = true
    }
    expect(stopped).toBe(true)
  })

  test("a failed listen does not poison the next start", async () => {
    // Occupy both callback ports to force our listen to fail entirely; the
    // next start must recover.
    const { createServer } = await import("node:http")
    const ports = [OAUTH_PORT, OAUTH_FALLBACK_PORT]
    const blockers = ports.map(() => createServer(() => {}))
    const closeBlockers = () =>
      Promise.all(blockers.map((blocker) => new Promise<void>((resolve) => blocker.close(() => resolve()))))
    // Close whichever blockers did bind even if setup fails mid-way (e.g. the
    // fallback port already taken by the environment) — a stray 1455 listener
    // would otherwise break the following tests in this file.
    try {
      await Promise.all(
        blockers.map(
          (blocker, index) =>
            new Promise<void>((resolve, reject) => {
              // Reject on error so a port already taken by the environment fails
              // the test immediately instead of waiting on Bun's timeout.
              blocker.once("error", reject)
              blocker.listen(ports[index], "127.0.0.1", resolve)
            }),
        ),
      )

      await expect(startOAuthServer()).rejects.toThrow()
    } finally {
      await closeBlockers()
    }
    stopOAuthServer()
    await startOAuthServer() // must recover on retry
    stopOAuthServer()
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
  })

  test("falls back to the fallback port when the default port is taken", async () => {
    // Windows winnat reserves port blocks that include 1455 (EACCES os error
    // 10013); codex-rs recovers by binding its registered fallback port. A
    // plain blocker reproduces the same bind failure.
    stopOAuthServer()
    const { createServer } = await import("node:http")
    const blocker = createServer(() => {})
    await new Promise<void>((resolve, reject) => {
      // Reject on error so a port already taken by the environment fails the
      // test immediately instead of waiting on Bun's timeout.
      blocker.once("error", reject)
      blocker.listen(OAUTH_PORT, "127.0.0.1", resolve)
    })

    try {
      const { port, redirectUri } = await startOAuthServer()
      expect(port).toBe(OAUTH_FALLBACK_PORT)
      // The provider allow-list covers the fallback port in the same
      // IP-literal form (codex-rs builds the URI from the actual bound port).
      expect(redirectUri).toBe(`http://127.0.0.1:${OAUTH_FALLBACK_PORT}/auth/callback`)

      // The server is actually listening on the fallback port, loopback-only.
      const probe = await fetch(`http://127.0.0.1:${port}/nonexistent`)
      expect(probe.status).toBe(404)
    } finally {
      stopOAuthServer()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  })

  test("the token exchange echoes the redirect URI of the bound port", async () => {
    // A callback served on the fallback port must exchange the code with the
    // redirect_uri that was authorized (the fallback form), or the provider
    // rejects the exchange with a redirect_uri mismatch.
    stopOAuthServer()
    const { createServer } = await import("node:http")
    const blocker = createServer(() => {})
    await new Promise<void>((resolve, reject) => {
      // Reject on error so a port already taken by the environment fails the
      // test immediately instead of waiting on Bun's timeout.
      blocker.once("error", reject)
      blocker.listen(OAUTH_PORT, "127.0.0.1", resolve)
    })

    const originalFetch = globalThis.fetch
    let exchangedRedirectUri: string | undefined
    const mocked = jest.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input
      if (url.includes("/oauth/token")) {
        const body = new URLSearchParams(String(init?.body))
        exchangedRedirectUri = body.get("redirect_uri") ?? undefined
        return Promise.resolve(
          new Response(JSON.stringify({ id_token: "", access_token: "", refresh_token: "r" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        )
      }
      return originalFetch(input, init)
    })
    // jest.fn's call signature doesn't structurally match fetch's overloaded
    // form; the runtime contract (url + optional init) is what the code uses.
    globalThis.fetch = mocked as unknown as typeof fetch

    try {
      const { port } = await startOAuthServer()
      expect(port).toBe(OAUTH_FALLBACK_PORT)
      const redirectUri = `http://127.0.0.1:${OAUTH_FALLBACK_PORT}/auth/callback`
      const pending = waitForOAuthCallback({ verifier: "v", challenge: "c" }, "state-fallback", redirectUri)
      const outcome = pending.then(
        () => "resolved",
        (error: Error) => error.message,
      )

      // The browser posts the code to the fallback port.
      await fetch(`${redirectUri}?code=the-code&state=state-fallback`)
      expect(await outcome).toBe("resolved")
      expect(exchangedRedirectUri).toBe(redirectUri)
    } finally {
      globalThis.fetch = originalFetch
      stopOAuthServer()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  })
})

describe("headless device flow deadline", () => {
  test("returns failed after the deadline instead of polling forever", async () => {
    const originalFetch = globalThis.fetch
    const originalNow = Date.now
    let tokenPolls = 0
    // The clock advances 400s per call: the first call sets the deadline
    // (now + 5min), the next call (after the 403) is already past it — no
    // real polling sleep ever runs.
    let ticks = 0
    const now = 1_000_000
    const usercode = {
      ok: true,
      status: 200,
      json: async () => ({ device_auth_id: "d1", user_code: "USER-CODE", interval: "5" }),
    }
    const mocked = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/api/accounts/deviceauth/usercode")) return usercode as unknown as Response
      if (url.includes("/api/accounts/deviceauth/token")) {
        tokenPolls++
        return { ok: false, status: 403, json: async () => ({}) } as unknown as Response
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    // jest.fn's call signature doesn't structurally match fetch's overloaded
    // form; the runtime contract (url + optional init) is what the code uses.
    globalThis.fetch = mocked as unknown as typeof fetch
    // Already past the deadline on the second call: the loop must exit after
    // the first 403 instead of sleeping and polling forever.
    Date.now = () => now + ticks++ * 400_000

    try {
      // Stub input: the test only drives the standalone device-auth hook.
      const hooks = await CodexAuthPlugin({} as unknown as PluginInput)
      const headless = hooks.auth?.methods?.find((m) => m.label === "ChatGPT Pro/Plus (headless)")
      expect(headless).toBeDefined()
      // The SDK Hooks type marks authorize/callback optional; the codex
      // plugin always provides both on its oauth methods.
      const flow = (await headless!.authorize!()) as { callback: () => Promise<{ type: string }> }
      const result = await flow.callback()
      expect(result).toEqual({ type: "failed" })
      expect(tokenPolls).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      Date.now = originalNow
    }
  })
})
