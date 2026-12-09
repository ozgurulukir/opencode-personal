import { test, expect, describe, afterEach, beforeEach } from "bun:test"
import { createServer as createTcpServer } from "net"
import * as Log from "@opencode-ai/core/util/log"
import { McpOAuthCallback } from "../../src/mcp/oauth-callback"
import { escapeHtml } from "../../src/util/escape-html"
import { parseRedirectUri } from "../../src/mcp/oauth-provider"

describe("escapeHtml", () => {
  test("escapes HTML special characters to prevent reflected XSS", () => {
    expect(escapeHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(escapeHtml("foo \"bar\" & 'baz'")).toBe("foo &quot;bar&quot; &amp; &#39;baz&#39;")
  })
})

describe("parseRedirectUri", () => {
  test("returns defaults when no URI provided", () => {
    const result = parseRedirectUri()
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })

  test("parses port and path from URI", () => {
    const result = parseRedirectUri("http://127.0.0.1:8080/oauth/callback")
    expect(result.port).toBe(8080)
    expect(result.path).toBe("/oauth/callback")
  })

  test("returns defaults for invalid URI", () => {
    const result = parseRedirectUri("not-a-valid-url")
    expect(result.port).toBe(19876)
    expect(result.path).toBe("/mcp/oauth/callback")
  })
})

describe("McpOAuthCallback.ensureRunning", () => {
  afterEach(async () => {
    await McpOAuthCallback.stop()
  })

  test("starts server with custom redirectUri port and path", async () => {
    await McpOAuthCallback.ensureRunning("http://127.0.0.1:18000/custom/callback")
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("reuses one in-flight listen across concurrent calls and releases the port on stop", async () => {
    await Promise.all([
      McpOAuthCallback.ensureRunning("http://127.0.0.1:18002/a/callback"),
      McpOAuthCallback.ensureRunning("http://127.0.0.1:18002/a/callback"),
    ])
    expect(McpOAuthCallback.isRunning()).toBe(true)
    await McpOAuthCallback.stop()
    expect(McpOAuthCallback.isRunning()).toBe(false)
    // Port must be free again after stop().
    const free = await new Promise<boolean>((resolve) => {
      const probe = createTcpServer().listen(18002, "127.0.0.1", () => {
        probe.close(() => resolve(true))
      })
      probe.on("error", () => resolve(false))
    })
    expect(free).toBe(true)
  })

  test("treats an occupied port as handled by another instance, then retries the listen", async () => {
    const occupant = createTcpServer()
    await new Promise<void>((resolve) => occupant.listen(18004, "127.0.0.1", resolve))
    try {
      await McpOAuthCallback.ensureRunning("http://127.0.0.1:18004/a/callback")
      expect(McpOAuthCallback.isRunning()).toBe(false)
    } finally {
      await new Promise<void>((resolve) => occupant.close(() => resolve()))
    }
    // After the no-server resolve, a later call must retry the listen
    // instead of reusing the settled start promise.
    await McpOAuthCallback.ensureRunning("http://127.0.0.1:18005/a/callback")
    expect(McpOAuthCallback.isRunning()).toBe(true)
  })

  test("stop() while start is in flight closes the server instead of leaking it", async () => {
    const start = McpOAuthCallback.ensureRunning("http://127.0.0.1:18006/a/callback")
    await McpOAuthCallback.stop()
    await start
    expect(McpOAuthCallback.isRunning()).toBe(false)
    const free = await new Promise<boolean>((resolve) => {
      const probe = createTcpServer().listen(18006, "127.0.0.1", () => {
        probe.close(() => resolve(true))
      })
      probe.on("error", () => resolve(false))
    })
    expect(free).toBe(true)
  })

  test("concurrent ensureRunning with a different port/path reconfigures after the first settles", async () => {
    const first = McpOAuthCallback.ensureRunning("http://127.0.0.1:18007/a/callback")
    const second = McpOAuthCallback.ensureRunning("http://127.0.0.1:18008/b/callback")
    await Promise.all([first, second])
    expect(McpOAuthCallback.isRunning()).toBe(true)
    const res = await fetch("http://127.0.0.1:18008/b/callback")
    expect(res.status).toBe(400)
  })
})

describe("McpOAuthCallback invalid-state logging", () => {
  const port = 18001
  const path = "/custom/callback"
  const errors: { message?: unknown; data?: Record<string, unknown> }[] = []
  let originalError: Log.Logger["error"] | undefined

  beforeEach(async () => {
    await McpOAuthCallback.stop()
    errors.length = 0
    const logger = Log._internal.loggers.get("mcp.oauth-callback")
    if (!logger) throw new Error("mcp.oauth-callback logger not found")
    originalError = logger.error
    logger.error = (message, data) => {
      errors.push({ message, data })
    }
    await McpOAuthCallback.ensureRunning(`http://127.0.0.1:${port}${path}`)
    // Keep one real pending state so the old log would have leaked it.
    McpOAuthCallback.waitForCallback("valid-pending-state-sentinel", "test-mcp").catch(() => {})
  })

  afterEach(async () => {
    const logger = Log._internal.loggers.get("mcp.oauth-callback")
    if (logger && originalError) logger.error = originalError
    originalError = undefined
    await McpOAuthCallback.stop()
  })

  test("does not log the supplied state or pending state values", async () => {
    const res = await fetch(`http://127.0.0.1:${port}${path}?code=abc&state=invalid-state-sentinel`)
    expect(res.status).toBe(400)

    const serialized = JSON.stringify(errors)
    expect(errors.length).toBeGreaterThan(0)
    expect(serialized).not.toContain("invalid-state-sentinel")
    expect(serialized).not.toContain("valid-pending-state-sentinel")
    expect(serialized).toContain("pendingCount")
  })
})
