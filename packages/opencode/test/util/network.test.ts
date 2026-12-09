import { describe, expect, test } from "bun:test"
import dns from "node:dns"
import { Effect, Stream } from "effect"
import {
  guardedFetch,
  guardedFetchLike,
  isLoopbackHostname,
  isPrivateIP,
  safeFetchJson,
  validateFetchTarget,
} from "@/util/network"

describe("network safety", () => {
  describe("isLoopbackHostname", () => {
    test("detects loopback hostnames", () => {
      expect(isLoopbackHostname("localhost")).toBe(true)
      expect(isLoopbackHostname("127.0.0.1")).toBe(true)
      expect(isLoopbackHostname("127.0.0.2")).toBe(true)
      expect(isLoopbackHostname("dev.localhost")).toBe(true)
      expect(isLoopbackHostname("::1")).toBe(true)
      expect(isLoopbackHostname("[::1]")).toBe(true)
      expect(isLoopbackHostname("LOCALHOST")).toBe(true)
    })

    test("non-loopback hostnames return false", () => {
      expect(isLoopbackHostname("example.com")).toBe(false)
      expect(isLoopbackHostname("192.168.1.1")).toBe(false)
      expect(isLoopbackHostname("10.0.0.1")).toBe(false)
    })
  })

  describe("validateFetchTarget", () => {
    test("rejects invalid URLs", async () => {
      await expect(validateFetchTarget("not-a-url", "test")).rejects.toThrow("invalid test")
    })

    test("rejects non-https URLs when localhost is not allowed", async () => {
      await expect(validateFetchTarget("http://example.com", "test")).rejects.toThrow("must use https://")
      await expect(validateFetchTarget("http://localhost", "test")).rejects.toThrow("must use https://")
    })

    test("allows localhost with http when allowLocalhost is true", async () => {
      const target = await validateFetchTarget("http://localhost:3000/config", "test", { allowLocalhost: true })
      expect(target.url.protocol).toBe("http:")
      expect(target.host).toBe("localhost:3000")

      const targetIp = await validateFetchTarget("http://127.0.0.1:8080/config", "test", { allowLocalhost: true })
      expect(targetIp.url.hostname).toBe("127.0.0.1")
      expect(targetIp.host).toBe("127.0.0.1:8080")
    })

    test("rejects private IPv4 addresses even with https", async () => {
      await expect(validateFetchTarget("https://10.0.0.1/config", "test")).rejects.toThrow(
        "private/internal network target",
      )
      await expect(validateFetchTarget("https://192.168.1.1/config", "test")).rejects.toThrow(
        "private/internal network target",
      )
      await expect(validateFetchTarget("https://172.16.0.1/config", "test")).rejects.toThrow(
        "private/internal network target",
      )
      await expect(validateFetchTarget("https://169.254.169.254/latest", "test")).rejects.toThrow(
        "private/internal network target",
      )
    })

    test("rejects loopback when allowLocalhost is false", async () => {
      await expect(validateFetchTarget("https://127.0.0.1/config", "test")).rejects.toThrow(
        "private/internal network target",
      )
      await expect(validateFetchTarget("https://localhost/config", "test")).rejects.toThrow(
        "private/internal network target",
      )
    })

    test("fails closed on ambiguous octal or malformed IPv4", () => {
      expect(isPrivateIP("0177.0.0.1")).toBe(true)
      expect(isPrivateIP("127.0..1")).toBe(true)
      expect(isPrivateIP("010.0.0.1")).toBe(true)
    })

    test("resolves non-IP hostnames via DNS instead of treating them as IPs", async () => {
      const originalLookup = dns.promises.lookup
      dns.promises.lookup = (async () => [
        { address: "93.184.216.34", family: 4 },
      ]) as unknown as typeof dns.promises.lookup
      try {
        const target = await validateFetchTarget("https://example.com/config", "test")
        expect(target.url.hostname).toBe("example.com")
      } finally {
        dns.promises.lookup = originalLookup
      }
    })

    test("rejects hostnames that resolve to private IPs", async () => {
      const originalLookup = dns.promises.lookup
      dns.promises.lookup = (async () => [{ address: "10.0.0.5", family: 4 }]) as unknown as typeof dns.promises.lookup
      try {
        await expect(validateFetchTarget("https://example.com/config", "test")).rejects.toThrow(
          "private/internal network target",
        )
      } finally {
        dns.promises.lookup = originalLookup
      }
    })
  })

  describe("safeFetchJson", () => {
    test("enforces response body size cap on streaming responses without content-length", async () => {
      const originalFetch = globalThis.fetch
      let streamCancelled = false
      try {
        globalThis.fetch = (async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"chunks": "'))
              controller.enqueue(new TextEncoder().encode("x".repeat(200)))
              controller.enqueue(new TextEncoder().encode('"}'))
              controller.close()
            },
            cancel() {
              streamCancelled = true
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as any

        await expect(
          safeFetchJson("http://localhost:1234/data", "test", {
            allowLocalhost: true,
            maxBytes: 50,
          }),
        ).rejects.toThrow("exceeds maximum allowed size")
        expect(streamCancelled).toBe(true)
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test("rejects oversized content-length before reading the body", async () => {
      const originalFetch = globalThis.fetch
      try {
        globalThis.fetch = (async () =>
          new Response(null, {
            status: 200,
            headers: { "content-type": "application/json", "content-length": "200" },
          })) as any

        await expect(
          safeFetchJson("http://localhost:1234/data", "test", {
            allowLocalhost: true,
            maxBytes: 50,
          }),
        ).rejects.toThrow(
          "Response size for test from http://localhost:1234/data (200 bytes) exceeds maximum allowed size of 50 bytes",
        )
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test("parses JSON within size limit", async () => {
      const originalFetch = globalThis.fetch
      try {
        globalThis.fetch = (async () => {
          return new Response(JSON.stringify({ ok: true, version: 1 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as any

        const result = await safeFetchJson<{ ok: boolean; version: number }>("http://localhost:1234/data", "test", {
          allowLocalhost: true,
          maxBytes: 1000,
        })
        expect(result).toEqual({ ok: true, version: 1 })
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  })

  describe("guardedFetch", () => {
    test("rejects a redirect to a private IP target", async () => {
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/redirect") {
            return new Response(null, { status: 302, headers: { location: "https://10.0.0.1/secret" } })
          }
          return new Response("ok")
        },
      })
      try {
        await expect(
          guardedFetch(`http://localhost:${server.port}/redirect`, "test", { allowLocalhost: true }),
        ).rejects.toThrow("private/internal network target")
      } finally {
        server.stop(true)
      }
    })

    test("pins http targets to the resolved IP and keeps the original Host header", async () => {
      let seenHost: string | undefined
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          seenHost = req.headers.get("host") ?? undefined
          return new Response("ok")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/pin`, "test", { allowLocalhost: true })
        expect(response.status).toBe(200)
        expect(seenHost).toBe(`localhost:${server.port}`)
      } finally {
        server.stop(true)
      }
    })

    test("follows a bounded redirect chain that stays valid", async () => {
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 302, headers: { location: "/hop2" } })
          }
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", { allowLocalhost: true })
        expect(await response.text()).toBe("landed")
      } finally {
        server.stop(true)
      }
    })

    test("returns the last 3xx response once the redirect budget is exhausted", async () => {
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          return new Response(null, { status: 302, headers: { location: "/loop" } })
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/loop`, "test", {
          allowLocalhost: true,
          maxRedirects: 2,
        })
        expect(response.status).toBe(302)
      } finally {
        server.stop(true)
      }
    })

    test("rejects plain http for non-loopback targets without allowHttp", async () => {
      await expect(guardedFetch("http://example.com/x", "test")).rejects.toThrow("must use https://")
    })

    test("guardedFetchLike allows loopback and forwards request init", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          seen = { method: req.method, body: await req.text() }
          return new Response("ok")
        },
      })
      try {
        const response = await guardedFetchLike("test")(`http://localhost:${server.port}/like`, {
          method: "POST",
          body: "hello",
        })
        expect(response.status).toBe(200)
        expect(seen).toEqual({ method: "POST", body: "hello" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetchLike forwards Headers-instance headers (MCP SDK shape)", async () => {
      let seen: Record<string, string> = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          req.headers.forEach((value, key) => (seen[key] = value))
          await req.text()
          return new Response("ok")
        },
      })
      try {
        const headers = new Headers({
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-token",
          "mcp-session-id": "sess-1",
        })
        const response = await guardedFetchLike("test")(`http://localhost:${server.port}/mcp`, {
          method: "POST",
          headers,
          body: "{}",
        })
        expect(response.status).toBe(200)
        expect(seen["content-type"]).toBe("application/json")
        expect(seen["accept"]).toBe("application/json, text/event-stream")
        expect(seen["authorization"]).toBe("Bearer test-token")
        expect(seen["mcp-session-id"]).toBe("sess-1")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetchLike forwards array-tuple headers", async () => {
      let seenAccept: string | undefined
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          seenAccept = req.headers.get("accept") ?? undefined
          return new Response("ok")
        },
      })
      try {
        const response = await guardedFetchLike("test")(`http://localhost:${server.port}/sse`, {
          headers: [["accept", "text/event-stream"]],
        })
        expect(response.status).toBe(200)
        expect(seenAccept).toBe("text/event-stream")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch preserves Headers-instance headers across redirect hops", async () => {
      let seenAtHop2: string | undefined
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 307, headers: { location: "/hop2" } })
          }
          seenAtHop2 = req.headers.get("authorization") ?? undefined
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: new Headers({ authorization: "Bearer hop-token" }),
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seenAtHop2).toBe("Bearer hop-token")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch converts POST to GET with no body on a 302 redirect", async () => {
      let seen: { method?: string; body?: string; contentType?: string | null; contentLength?: string | null } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 302, headers: { location: "/landed" } })
          }
          seen = {
            method: req.method,
            body: await req.text(),
            contentType: req.headers.get("content-type"),
            contentLength: req.headers.get("content-length"),
          }
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seen.method).toBe("GET")
        expect(seen.body).toBe("")
        expect(seen.contentType).toBeNull()
        expect(seen.contentLength).toBeNull()
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch converts PUT to GET with no body on a 303 redirect", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 303, headers: { location: "/landed" } })
          }
          seen = { method: req.method, body: await req.text() }
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "PUT",
          body: "payload",
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual({ method: "GET", body: "" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch leaves GET unchanged on a 301 redirect", async () => {
      let seenMethod: string | undefined
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 301, headers: { location: "/landed" } })
          }
          seenMethod = req.method
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
        })
        expect(await response.text()).toBe("landed")
        expect(seenMethod).toBe("GET")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch replays method and string body faithfully on a 307 redirect", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 307, headers: { location: "/landed" } })
          }
          seen = { method: req.method, body: await req.text() }
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual({ method: "POST", body: "{}" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch buffers a streamed body so a 307 redirect can replay it", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 307, headers: { location: "/landed" } })
          }
          seen = { method: req.method, body: await req.text() }
          return new Response("landed")
        },
      })
      try {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("streamed"))
            controller.close()
          },
        })
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          body: stream,
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual({ method: "POST", body: "streamed" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch rejects an oversized streamed body up front instead of mid-redirect", async () => {
      let hits = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++
          return new Response("ok")
        },
      })
      try {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1))
            controller.close()
          },
        })
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "POST",
            body: stream,
          }),
        ).rejects.toThrow("streamed request body exceeds maximum replayable size")
        expect(hits).toBe(0)
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch strips Authorization on a cross-origin redirect hop", async () => {
      let seenAtHop2: string | undefined | null
      let port = 0
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, {
              status: 307,
              headers: { location: `http://127.0.0.1:${port}/landed` },
            })
          }
          seenAtHop2 = req.headers.get("authorization")
          return new Response("landed")
        },
      })
      port = server.port ?? 0
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: { authorization: "Bearer secret" },
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seenAtHop2).toBeNull()
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch replays method and string body faithfully on a 308 redirect", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 308, headers: { location: "/landed" } })
          }
          seen = { method: req.method, body: await req.text() }
          return new Response("landed")
        },
      })
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "PUT",
          body: "payload",
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual({ method: "PUT", body: "payload" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch buffers string and ArrayBuffer stream chunks without corruption", async () => {
      let seen: { method?: string; body?: string } = {}
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 307, headers: { location: "/landed" } })
          }
          seen = { method: req.method, body: await req.text() }
          return new Response("landed")
        },
      })
      try {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue("hel" as unknown as Uint8Array)
            controller.enqueue(new TextEncoder().encode("lo").buffer as ArrayBuffer)
            controller.close()
          },
        })
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          body: stream,
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual({ method: "POST", body: "hello" })
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch aborts promptly while buffering a hanging streamed body", async () => {
      let hits = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++
          return new Response("ok")
        },
      })
      try {
        const controller = new AbortController()
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("partial"))
            // Never closes: buffering must stop on abort, not hang.
          },
        })
        const pending = guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          body: stream,
          signal: controller.signal,
        })
        setTimeout(() => controller.abort(), 50)
        let error: unknown
        try {
          await pending
        } catch (e) {
          error = e
        }
        expect(error).toBeDefined()
        expect(hits).toBe(0)
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch strips Cookie and Proxy-Authorization on a cross-origin redirect hop", async () => {
      let seen: { cookie?: string | null; proxyAuth?: string | null; custom?: string | null } = {}
      let port = 0
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, {
              status: 307,
              headers: { location: `http://127.0.0.1:${port}/landed` },
            })
          }
          seen = {
            cookie: req.headers.get("cookie"),
            proxyAuth: req.headers.get("proxy-authorization"),
            custom: req.headers.get("x-custom"),
          }
          return new Response("landed")
        },
      })
      port = server.port ?? 0
      try {
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: { cookie: "session=abc", "proxy-authorization": "Basic p", "x-custom": "kept" },
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seen.cookie).toBeNull()
        expect(seen.proxyAuth).toBeNull()
        // Non-credential custom headers are forwarded by design.
        expect(seen.custom).toBe("kept")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch throws a clear error on an invalid redirect Location", async () => {
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 302, headers: { location: "http://[invalid" } })
          }
          return new Response("landed")
        },
      })
      try {
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", { allowLocalhost: true }),
        ).rejects.toThrow("invalid redirect location for test")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetchLike still rejects private non-loopback targets", async () => {
      await expect(guardedFetchLike("test")("https://10.0.0.1/x")).rejects.toThrow("private/internal network target")
    })
  })

  describe("readBoundedResponseBytes", () => {
    const bounded = async (chunks: Uint8Array[], max: number) => {
      const { readBoundedResponseBytes } = await import("@/util/network")
      const response = { stream: Stream.fromIterable(chunks) }
      return Effect.runPromise(
        readBoundedResponseBytes(response, max, (size) => `overflow at ${size ?? "unknown"}`) as Effect.Effect<
          Uint8Array,
          Error
        >,
      )
    }

    test("accumulates under the cap", async () => {
      const bytes = await bounded([new Uint8Array([1, 2]), new Uint8Array([3])], 100)
      expect([...bytes]).toEqual([1, 2, 3])
    })

    test("fails at the cap without buffering the rest", async () => {
      await expect(bounded([new Uint8Array(90), new Uint8Array(90)], 100)).rejects.toThrow("overflow at 180")
    })
  })
})
