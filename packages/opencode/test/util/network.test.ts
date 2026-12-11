import { describe, expect, test } from "bun:test"
import dns from "node:dns"
import { Effect, Stream } from "effect"
import {
  BoundedStreamOverflowError,
  guardedFetch,
  guardedFetchLike,
  isLoopbackHostname,
  isPrivateIP,
  readBoundedBytes,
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

    test("guardedFetch preserves HEAD across 301, 302, and 303 redirects", async () => {
      for (const status of [301, 302, 303] as const) {
        let seenMethod: string | undefined
        const server = Bun.serve({
          port: 0,
          fetch(req) {
            const url = new URL(req.url)
            if (url.pathname === "/hop1") {
              return new Response(null, { status, headers: { location: "/landed" } })
            }
            seenMethod = req.method
            return new Response(null, { status: 200 })
          },
        })
        try {
          const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "HEAD",
          })
          expect(response.status).toBe(200)
          expect(seenMethod).toBe("HEAD")
        } finally {
          server.stop(true)
        }
      }
    })

    test("guardedFetch keeps cross-origin credential stripping sticky across A -> B -> A chains", async () => {
      const seen: Array<{
        host: string
        auth: string | null
        proxyAuth: string | null
        cookie: string | null
        custom: string | null
      }> = []
      let port = 0
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url)
          seen.push({
            host: url.hostname,
            auth: req.headers.get("authorization"),
            proxyAuth: req.headers.get("proxy-authorization"),
            cookie: req.headers.get("cookie"),
            custom: req.headers.get("x-custom"),
          })
          if (url.pathname === "/hop1") {
            return new Response(null, {
              status: 307,
              headers: { location: `http://127.0.0.1:${port}/hop2` },
            })
          }
          if (url.pathname === "/hop2") {
            return new Response(null, {
              status: 307,
              headers: { location: `http://localhost:${port}/landed` },
            })
          }
          return new Response("landed")
        },
      })
      port = server.port ?? 0
      try {
        const response = await guardedFetch(`http://localhost:${port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: {
            authorization: "Bearer secret",
            "proxy-authorization": "Basic p",
            cookie: "session=abc",
            "x-custom": "kept",
          },
          body: "payload",
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual([
          { host: "localhost", auth: "Bearer secret", proxyAuth: "Basic p", cookie: "session=abc", custom: "kept" },
          { host: "127.0.0.1", auth: null, proxyAuth: null, cookie: null, custom: "kept" },
          { host: "localhost", auth: null, proxyAuth: null, cookie: null, custom: "kept" },
        ])
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch strips credentials from a Headers instance cross-origin without mutating caller headers", async () => {
      let seenAtHop2:
        { auth: string | null; proxyAuth: string | null; cookie: string | null; custom: string | null } | undefined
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
          seenAtHop2 = {
            auth: req.headers.get("authorization"),
            proxyAuth: req.headers.get("proxy-authorization"),
            cookie: req.headers.get("cookie"),
            custom: req.headers.get("x-custom"),
          }
          return new Response("landed")
        },
      })
      port = server.port ?? 0
      const callerHeaders = new Headers({
        Authorization: "Bearer instance-secret",
        "Proxy-Authorization": "Basic instance-proxy",
        Cookie: "sid=instance",
        "X-Custom": "kept",
      })
      try {
        const response = await guardedFetch(`http://localhost:${port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: callerHeaders,
          body: "{}",
        })
        expect(await response.text()).toBe("landed")
        expect(seenAtHop2).toEqual({ auth: null, proxyAuth: null, cookie: null, custom: "kept" })
        expect(callerHeaders.get("authorization")).toBe("Bearer instance-secret")
        expect(callerHeaders.get("proxy-authorization")).toBe("Basic instance-proxy")
        expect(callerHeaders.get("cookie")).toBe("sid=instance")
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch handles https -> http downgrade (rejects without allowHttp, strips credentials with it)", async () => {
      const originalLookup = dns.promises.lookup
      const originalFetch = globalThis.fetch
      dns.promises.lookup = (async () => [
        { address: "93.184.216.34", family: 4 },
      ]) as unknown as typeof dns.promises.lookup

      try {
        let fetchCalls = 0
        globalThis.fetch = Object.assign(
          async () => {
            fetchCalls++
            return new Response(null, { status: 302, headers: { location: "http://example.com/downgrade" } })
          },
          { preconnect: originalFetch.preconnect },
        )

        await expect(guardedFetch("https://example.com/start", "test")).rejects.toThrow("must use https://")
        expect(fetchCalls).toBe(1)

        const hops: Array<{
          url: string
          host: string | null
          auth: string | null
          proxyAuth: string | null
          cookie: string | null
        }> = []
        globalThis.fetch = Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers)
            hops.push({
              url: input.toString(),
              host: headers.get("host"),
              auth: headers.get("authorization"),
              proxyAuth: headers.get("proxy-authorization"),
              cookie: headers.get("cookie"),
            })
            if (hops.length === 1) {
              return new Response(null, { status: 307, headers: { location: "http://example.com/downgrade" } })
            }
            return new Response("downgraded")
          },
          { preconnect: originalFetch.preconnect },
        )

        const response = await guardedFetch("https://example.com/start", "test", {
          allowHttp: true,
          method: "POST",
          headers: {
            authorization: "Bearer top-secret",
            "proxy-authorization": "Basic proxy-secret",
            cookie: "session=secret",
          },
          body: "hello",
        })
        expect(await response.text()).toBe("downgraded")
        expect(hops).toEqual([
          {
            url: "https://example.com/start",
            host: null,
            auth: "Bearer top-secret",
            proxyAuth: "Basic proxy-secret",
            cookie: "session=secret",
          },
          {
            url: "http://93.184.216.34/downgrade",
            host: "example.com",
            auth: null,
            proxyAuth: null,
            cookie: null,
          },
        ])
      } finally {
        dns.promises.lookup = originalLookup
        globalThis.fetch = originalFetch
      }
    })

    test("guardedFetch propagates streamed-body read errors mid-buffer without sending any HTTP request", async () => {
      let hits = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++
          return new Response("ok")
        },
      })
      try {
        let pulls = 0
        const stream = new ReadableStream({
          pull(controller) {
            pulls++
            if (pulls === 1) {
              controller.enqueue(new TextEncoder().encode("first-chunk"))
              return
            }
            controller.error(new Error("mid-stream boom"))
          },
        })
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "POST",
            body: stream,
          }),
        ).rejects.toThrow("mid-stream boom")
        expect(hits).toBe(0)
        expect(stream.locked).toBe(false)
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch allows an exact 10 MiB streamed body and rejects multi-chunk cumulative overflow", async () => {
      let seen: { method?: string; length?: number } = {}
      let hits = 0
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          hits++
          const url = new URL(req.url)
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 307, headers: { location: "/landed" } })
          }
          const buf = await req.arrayBuffer()
          seen = { method: req.method, length: buf.byteLength }
          return new Response("landed")
        },
      })
      try {
        const sixMiB = 6 * 1024 * 1024
        const fourMiB = 4 * 1024 * 1024
        const exactStream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(sixMiB).fill(65))
            controller.enqueue(new Uint8Array(fourMiB).fill(66))
            controller.close()
          },
        })
        const ok = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          body: exactStream,
        })
        expect(await ok.text()).toBe("landed")
        expect(seen).toEqual({ method: "POST", length: 10 * 1024 * 1024 })

        hits = 0
        let cancelled = false
        let chunkIndex = 0
        const overflowStream = new ReadableStream({
          pull(controller) {
            chunkIndex++
            if (chunkIndex === 1) controller.enqueue(new Uint8Array(sixMiB))
            else if (chunkIndex === 2) controller.enqueue(new Uint8Array(fourMiB))
            else controller.enqueue(new Uint8Array(1))
          },
          cancel() {
            cancelled = true
          },
        })
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "POST",
            body: overflowStream,
          }),
        ).rejects.toThrow("streamed request body exceeds maximum replayable size")
        expect(hits).toBe(0)
        expect(cancelled).toBe(true)
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch replays FormData, Blob, URLSearchParams, and ArrayBuffer bodies on 307 and 308 redirects", async () => {
      for (const status of [307, 308] as const) {
        const seen: Array<{ kind: string; method: string; value: string }> = []
        const server = Bun.serve({
          port: 0,
          async fetch(req) {
            const url = new URL(req.url)
            if (url.pathname === "/hop1") {
              return new Response(null, { status, headers: { location: `/landed${url.search}` } })
            }
            const kind = url.searchParams.get("kind") ?? ""
            if (kind === "formdata") {
              const form = await req.formData()
              const file = form.get("file")
              const fileText = file instanceof File ? `${file.name}:${await file.text()}` : String(file)
              seen.push({ kind, method: req.method, value: `${form.get("field")}|${fileText}` })
            } else if (kind === "arraybuffer") {
              seen.push({ kind, method: req.method, value: new TextDecoder().decode(await req.arrayBuffer()) })
            } else {
              seen.push({ kind, method: req.method, value: await req.text() })
            }
            return new Response("landed")
          },
        })
        try {
          const form = new FormData()
          form.set("field", "alpha")
          form.set("file", new File(["file-bytes"], "note.txt", { type: "text/plain" }))

          const cases: Array<{ kind: string; method: string; body: BodyInit }> = [
            { kind: "formdata", method: "POST", body: form },
            { kind: "blob", method: "PUT", body: new Blob(["blob-body"], { type: "text/plain" }) },
            { kind: "params", method: "POST", body: new URLSearchParams({ a: "1", b: "two" }) },
            { kind: "arraybuffer", method: "PATCH", body: new TextEncoder().encode("ab-bytes").slice().buffer },
          ]

          for (const item of cases) {
            const response = await guardedFetch(`http://localhost:${server.port}/hop1?kind=${item.kind}`, "test", {
              allowLocalhost: true,
              method: item.method,
              body: item.body,
            })
            expect(await response.text()).toBe("landed")
          }

          expect(seen).toEqual([
            { kind: "formdata", method: "POST", value: "alpha|note.txt:file-bytes" },
            { kind: "blob", method: "PUT", value: "blob-body" },
            { kind: "params", method: "POST", value: "a=1&b=two" },
            { kind: "arraybuffer", method: "PATCH", value: "ab-bytes" },
          ])
        } finally {
          server.stop(true)
        }
      }
    })

    test("guardedFetch sends buffered streamed body on hop 1 and downgrades to bodyless GET on 302", async () => {
      const seen: Array<{
        path: string
        method: string
        body: string
        contentType: string | null
        contentLength: string | null
        contentEncoding: string | null
        contentLanguage: string | null
        contentLocation: string | null
      }> = []
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          seen.push({
            path: url.pathname,
            method: req.method,
            body: await req.text(),
            contentType: req.headers.get("content-type"),
            contentLength: req.headers.get("content-length"),
            contentEncoding: req.headers.get("content-encoding"),
            contentLanguage: req.headers.get("content-language"),
            contentLocation: req.headers.get("content-location"),
          })
          if (url.pathname === "/hop1") {
            return new Response(null, { status: 302, headers: { location: "/landed" } })
          }
          return new Response("landed")
        },
      })
      try {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("streamed-"))
            controller.enqueue(new TextEncoder().encode("payload"))
            controller.close()
          },
        })
        const response = await guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
          allowLocalhost: true,
          method: "POST",
          headers: {
            "content-type": "text/plain",
            "content-encoding": "identity",
            "content-language": "en",
            "content-location": "/doc",
          },
          body: stream,
        })
        expect(await response.text()).toBe("landed")
        expect(seen).toEqual([
          {
            path: "/hop1",
            method: "POST",
            body: "streamed-payload",
            contentType: "text/plain",
            contentLength: "16",
            contentEncoding: "identity",
            contentLanguage: "en",
            contentLocation: "/doc",
          },
          {
            path: "/landed",
            method: "GET",
            body: "",
            contentType: null,
            contentLength: null,
            contentEncoding: null,
            contentLanguage: null,
            contentLocation: null,
          },
        ])
      } finally {
        server.stop(true)
      }
    })

    test("guardedFetch rejects GET/HEAD streamed bodies and cancels pre-aborted or invalid streams", async () => {
      let hits = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++
          return new Response("ok")
        },
      })
      try {
        for (const method of ["GET", "HEAD"] as const) {
          let pulls = 0
          const stream = new ReadableStream({
            pull(controller) {
              pulls++
              controller.enqueue(new Uint8Array([1]))
              if (pulls >= 2) controller.close()
            },
          })
          await expect(
            guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
              allowLocalhost: true,
              method,
              body: stream,
            }),
          ).rejects.toThrow(`${method} method cannot have a body`)
          expect(stream.locked).toBe(false)
          expect(pulls).toBe(1)
          const reader = stream.getReader()
          expect((await reader.read()).value).toEqual(new Uint8Array([1]))
          await reader.cancel()
        }

        const preAborted = new AbortController()
        preAborted.abort(new Error("already aborted"))
        let preAbortedCancelled = false
        const abortedStream = new ReadableStream({
          cancel() {
            preAbortedCancelled = true
          },
        })
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "POST",
            body: abortedStream,
            signal: preAborted.signal,
          }),
        ).rejects.toThrow("already aborted")
        expect(preAbortedCancelled).toBe(true)

        let badCancelled = false
        const badStream = new ReadableStream({
          pull(controller) {
            controller.enqueue(123)
          },
          cancel() {
            badCancelled = true
          },
        })
        await expect(
          guardedFetch(`http://localhost:${server.port}/hop1`, "test", {
            allowLocalhost: true,
            method: "POST",
            body: badStream,
          }),
        ).rejects.toThrow("unsupported streamed request body chunk type")
        expect(badCancelled).toBe(true)
        expect(hits).toBe(0)
      } finally {
        server.stop(true)
      }
    })
  })

  describe("readBoundedBytes", () => {
    test("normalizes string, ArrayBuffer, and non-Uint8Array view chunks without corruption and enforces cap", async () => {
      const u16 = new Uint16Array([0x4241])
      const okStream = new ReadableStream({
        start(controller) {
          controller.enqueue("ab")
          controller.enqueue(new TextEncoder().encode("cd").buffer)
          controller.enqueue(u16)
          controller.close()
        },
      })
      const bytes = await readBoundedBytes(new Response(okStream), 10, () => "overflow")
      expect(bytes).toEqual(new Uint8Array([97, 98, 99, 100, ...new Uint8Array(u16.buffer)]))

      let cancelled = false
      let chunk = 0
      const overStream = new ReadableStream({
        pull(controller) {
          chunk++
          if (chunk === 1) controller.enqueue("1234")
          else controller.enqueue("567")
        },
        cancel() {
          cancelled = true
          return Promise.reject(new Error("cancel error should not mask overflow"))
        },
      })
      await expect(readBoundedBytes(new Response(overStream), 5, () => "overflow")).rejects.toThrow("overflow")
      expect(cancelled).toBe(true)
    })

    test("normalizes offset views by byte offset/length and counts only view bytes toward the cap", async () => {
      const buf = new Uint8Array([9, 97, 98, 9, 99, 0xff, 0xff, 0x41, 0x00]).buffer
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(buf, 1, 2))
          controller.enqueue(new DataView(buf, 4, 1))
          controller.enqueue(new Uint16Array(buf, 6, 1))
          controller.enqueue("é")
          controller.close()
        },
      })
      const bytes = await readBoundedBytes(new Response(stream), 100, () => "overflow")
      expect(bytes).toEqual(new Uint8Array([97, 98, 99, 0xff, 0x41, ...new TextEncoder().encode("é")]))

      const viewOnly = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(buf, 1, 2))
          controller.close()
        },
      })
      const viewBytes = await readBoundedBytes(new Response(viewOnly), 2, () => "overflow")
      expect(viewBytes).toEqual(new Uint8Array([97, 98]))
    })

    test("rejects unsupported chunk types and cancels the stream", async () => {
      let cancelled = false
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(123)
        },
        cancel() {
          cancelled = true
        },
      })
      let error: unknown
      try {
        await readBoundedBytes(new Response(stream), 100, () => "overflow")
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(Error)
      if (error instanceof Error) expect(error.message).toBe("Unsupported response body chunk type")
      expect(cancelled).toBe(true)
    })

    test("cancels response body when declared content-length exceeds cap", async () => {
      let cancelled = false
      const stream = new ReadableStream({
        cancel() {
          cancelled = true
        },
      })
      const response = new Response(stream, { headers: { "content-length": "500" } })
      await expect(readBoundedBytes(response, 100, (size) => `declared ${size}`)).rejects.toThrow("declared 500")
      expect(cancelled).toBe(true)
    })

    test("awaits the declared content-length cancel before rejecting", async () => {
      let cancelSettled = false
      const stream = new ReadableStream({
        cancel() {
          return new Promise<void>((resolve) =>
            setTimeout(() => {
              cancelSettled = true
              resolve()
            }, 20),
          )
        },
      })
      const response = new Response(stream, { headers: { "content-length": "500" } })
      await expect(readBoundedBytes(response, 100, (size) => `declared ${size}`)).rejects.toThrow("declared 500")
      expect(cancelSettled).toBe(true)
    })

    test("surfaces declared overflow promptly when cancel never settles", async () => {
      const stream = new ReadableStream({
        cancel() {
          return new Promise<void>(() => {})
        },
      })
      const response = new Response(stream, { headers: { "content-length": "500" } })
      const started = Date.now()
      await expect(readBoundedBytes(response, 100, (size) => `declared ${size}`)).rejects.toThrow("declared 500")
      // Cancel is time-bounded (1000ms); allow generous headroom for slow CI.
      expect(Date.now() - started).toBeLessThan(5000)
    }, 10000)

    test("surfaces streaming overflow promptly when cancel never settles", async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]))
        },
        cancel() {
          return new Promise<void>(() => {})
        },
      })
      const started = Date.now()
      await expect(readBoundedBytes(new Response(stream), 5, () => "overflow")).rejects.toThrow("overflow")
      expect(Date.now() - started).toBeLessThan(5000)
    }, 10000)

    test("throws BoundedStreamOverflowError on overflow so callers can classify retryability", async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]))
          controller.close()
        },
      })
      let error: unknown
      try {
        await readBoundedBytes(new Response(stream), 5, () => "overflow")
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(BoundedStreamOverflowError)
      if (error instanceof Error) expect(error.message).toBe("overflow")

      // The declared content-length path must classify identically: skill
      // discovery maps only BoundedStreamOverflowError to its permanent
      // retry class, so a plain Error here would silently re-enable retries.
      const declared = new Response(new ReadableStream({ start: () => {} }), {
        headers: { "content-length": "500" },
      })
      let declaredError: unknown
      try {
        await readBoundedBytes(declared, 100, (size) => `declared ${size}`)
      } catch (err) {
        declaredError = err
      }
      expect(declaredError).toBeInstanceOf(BoundedStreamOverflowError)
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

    test("throws BoundedStreamOverflowError on overflow for parity with readBoundedBytes", async () => {
      let error: unknown
      try {
        await bounded([new Uint8Array(90), new Uint8Array(90)], 100)
      } catch (err) {
        error = err
      }
      expect(error).toBeInstanceOf(BoundedStreamOverflowError)
      if (error instanceof Error) expect(error.message).toBe("overflow at 180")
    })
  })
})
