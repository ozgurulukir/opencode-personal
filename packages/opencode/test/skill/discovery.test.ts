import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "path"
import fs from "fs/promises"
import dns from "node:dns"
import { Global } from "@opencode-ai/core/global"
import { Discovery, MAX_SKILL_BYTES } from "../../src/skill/discovery"
import { testEffect } from "../lib/effect"

const it = testEffect(Discovery.defaultLayer)

const SKILL_MD = [
  "---",
  "name: test-skill",
  "description: A test skill served by the test server.",
  "---",
  "",
  "# Test Skill",
  "",
  "Skill body content.",
  "",
].join("\n")

/**
 * Starts a local HTTP server that serves a skill index and files.
 * Returns the server — caller must stop() it.
 */
function serveSkills(skills: Array<{ name: string; files: string[] }>, options?: { body?: string }) {
  return Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/index.json") return Response.json({ skills })
      if (url.pathname.endsWith("/SKILL.md")) {
        return new Response(options?.body ?? SKILL_MD, { headers: { "content-type": "text/markdown" } })
      }
      return new Response("file content", { headers: { "content-type": "application/octet-stream" } })
    },
  })
}

const cacheRoot = path.join(Global.Path.cache, "skills")
const SKILL_BASE = "https://skills.example.com/"
const PUBLIC_IP = "93.184.216.34"

const cleanup = (p: string) => Effect.promise(() => fs.rm(p, { recursive: true, force: true }).catch(() => {}))

/**
 * The SSRF guard requires a public https target. Route a public-looking host to
 * the local test server by stubbing DNS and fetch for the duration of a test.
 */
function installNetworkMock(port: number) {
  const originalFetch = globalThis.fetch
  const originalLookup = dns.promises.lookup
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
    const url = new URL(raw)
    url.protocol = "http:"
    url.hostname = "127.0.0.1"
    url.port = String(port)
    return originalFetch(url, init)
  }) as typeof fetch
  dns.promises.lookup = (async () => [{ address: PUBLIC_IP, family: 4 }]) as unknown as typeof dns.promises.lookup
  return () => {
    globalThis.fetch = originalFetch
    dns.promises.lookup = originalLookup
  }
}

/**
 * Stubs fetch to return crafted responses directly (no local server), for
 * exercising response-body handling that real HTTP transport would normalize
 * away — string/ArrayBuffer stream chunks and rejecting stream cancels.
 */
function installFetchStub(handler: (url: URL) => Response) {
  const originalFetch = globalThis.fetch
  const originalLookup = dns.promises.lookup
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input)
    return handler(new URL(raw))
  }) as unknown as typeof fetch
  dns.promises.lookup = (async () => [{ address: PUBLIC_IP, family: 4 }]) as unknown as typeof dns.promises.lookup
  return () => {
    globalThis.fetch = originalFetch
    dns.promises.lookup = originalLookup
  }
}

function oversizedStream() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_SKILL_BYTES + 1))
    },
    cancel() {
      return Promise.reject(new Error("cancel error should not mask overflow"))
    },
  })
}

describe("skill.discovery.pull security", () => {
  it.live("blocks path traversal in skill name", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "../../escape-name", files: ["SKILL.md"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.resolve(cacheRoot, "../../escape-name")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("blocks path traversal in file path", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "normal", files: ["SKILL.md", "../../escape-file.txt"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.resolve(cacheRoot, "escape-file.txt")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("blocks deep traversal in skill name", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "../../../../../escape-deep", files: ["SKILL.md"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.resolve(cacheRoot, "../../../../../escape-deep")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("fails closed on non-public targets without fetching", () =>
    Effect.gen(function* () {
      let hits = 0
      const server = Bun.serve({
        port: 0,
        fetch() {
          hits++
          return Response.json({ skills: [] })
        },
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(`https://127.0.0.1:${server.port}/`)

      expect(dirs).toEqual([])
      expect(hits).toBe(0)
    }),
  )

  it.live("caps downloaded skill file size", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "huge-capped", files: ["SKILL.md"] }], {
        body: "x".repeat(MAX_SKILL_BYTES + 1),
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "huge-capped")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("normalizes non-Uint8Array stream chunks in downloaded skill files", () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "chunky")))
      const restore = installFetchStub((url) => {
        if (url.pathname === "/index.json") return Response.json({ skills: [{ name: "chunky", files: ["SKILL.md"] }] })
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue("chunk1-" as unknown as Uint8Array)
            controller.enqueue(new TextEncoder().encode("chunk2").buffer as ArrayBuffer)
            controller.enqueue(new Uint8Array(new TextEncoder().encode("xxchunk3xx").buffer, 2, 6))
            controller.close()
          },
        })
        return new Response(stream)
      })
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([path.join(cacheRoot, "chunky")])
      const content = yield* Effect.promise(() => fs.readFile(path.join(cacheRoot, "chunky", "SKILL.md"), "utf8"))
      expect(content).toBe("chunk1-chunk2chunk3")
    }),
  )

  it.live("does not retry an oversized skill file when the stream cancel rejects", () =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "huge-stream")))
      let fileHits = 0
      const restore = installFetchStub((url) => {
        if (url.pathname === "/index.json")
          return Response.json({ skills: [{ name: "huge-stream", files: ["SKILL.md"] }] })
        fileHits++
        return new Response(oversizedStream())
      })
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
      // Overflow is permanent: exactly one attempt, no retries masked by the
      // rejecting cancel.
      expect(fileHits).toBe(1)
    }),
  )

  it.live("does not retry an oversized index when the stream cancel rejects", () =>
    Effect.gen(function* () {
      let indexHits = 0
      const restore = installFetchStub(() => {
        indexHits++
        return new Response(oversizedStream())
      })
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
      expect(indexHits).toBe(1)
    }),
  )

  it.live("retries transient index stream failures", () =>
    Effect.gen(function* () {
      let indexHits = 0
      const restore = installFetchStub(() => {
        indexHits++
        const stream = new ReadableStream({
          pull(controller) {
            controller.error(new Error("mid-stream boom"))
          },
        })
        return new Response(stream)
      })
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
      // Transient failures retry: initial attempt plus the 2 configured retries.
      expect(indexHits).toBe(3)
    }),
  )

  it.live("retries fetch-stage transport failures", () =>
    Effect.gen(function* () {
      let hits = 0
      const originalFetch = globalThis.fetch
      const originalLookup = dns.promises.lookup
      globalThis.fetch = (async () => {
        hits++
        throw new TypeError("fetch failed")
      }) as unknown as typeof fetch
      dns.promises.lookup = (async () => [{ address: PUBLIC_IP, family: 4 }]) as unknown as typeof dns.promises.lookup
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.fetch = originalFetch
          dns.promises.lookup = originalLookup
        }),
      )

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
      // A transport failure from fetch() itself is transient: only guard
      // policy rejections (FetchTargetError) are permanent, so this retries
      // (initial attempt + 2 retries), like mid-stream failures above.
      expect(hits).toBe(3)
    }),
  )

  it.live("does not retry guard policy rejections", () =>
    Effect.gen(function* () {
      let hits = 0
      const originalFetch = globalThis.fetch
      globalThis.fetch = (async () => {
        hits++
        throw new TypeError("fetch must not be called")
      }) as unknown as typeof fetch
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          globalThis.fetch = originalFetch
        }),
      )

      const discovery = yield* Discovery.Service
      // Literal private IP: validateFetchTarget rejects before any fetch,
      // and the rejection is permanent, so pull returns without fetching.
      const dirs = yield* discovery.pull("https://10.0.0.1/skills")

      expect(dirs).toEqual([])
      expect(hits).toBe(0)
    }),
  )
})

describe("skill.discovery.pull normal operation", () => {
  it.live("downloads a skill whose name starts with ..", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "..foo", files: ["SKILL.md"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "..foo")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs.length).toBe(1)
      expect(dirs[0]).toContain("..foo")
    }),
  )

  it.live("rejects a skill name that resolves to the cache root", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: ".", files: ["SKILL.md"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("downloads valid skills without traversal", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "valid-skill", files: ["SKILL.md"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "valid-skill")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs.length).toBe(1)
      expect(dirs[0]).toContain("valid-skill")
    }),
  )

  it.live("returns empty when index has no skills", () =>
    Effect.gen(function* () {
      const server = serveSkills([])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )

  it.live("skips skill missing SKILL.md", () =>
    Effect.gen(function* () {
      const server = serveSkills([{ name: "no-md", files: ["readme.txt"] }])
      yield* Effect.addFinalizer(() => Effect.sync(() => server.stop()))
      yield* Effect.addFinalizer(() => cleanup(path.join(cacheRoot, "no-md")))
      const restore = installNetworkMock(server.port!)
      yield* Effect.addFinalizer(() => Effect.sync(restore))

      const discovery = yield* Discovery.Service
      const dirs = yield* discovery.pull(SKILL_BASE)

      expect(dirs).toEqual([])
    }),
  )
})
