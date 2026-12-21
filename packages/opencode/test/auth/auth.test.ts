import { beforeEach, describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import * as Log from "@opencode-ai/core/util/log"
import { Auth } from "../../src/auth"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const node = CrossSpawnSpawner.defaultLayer

const it = testEffect(Layer.mergeAll(Auth.defaultLayer, node))
const file = path.join(Global.Path.data, "auth.json")

beforeEach(async () => {
  await fs.rm(file, { recursive: true, force: true })
  await fs.rm(`${file}.tmp`, { recursive: true, force: true })
})

describe("Auth", () => {
  it.live("set normalizes trailing slashes in keys", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("https://example.com/", {
          type: "wellknown",
          key: "TOKEN",
          token: "abc",
        })
        const data = yield* auth.all()
        expect(data["https://example.com"]).toBeDefined()
        expect(data["https://example.com/"]).toBeUndefined()
      }),
    ),
  )

  it.live("set cleans up pre-existing trailing-slash entry", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("https://example.com/", {
          type: "wellknown",
          key: "TOKEN",
          token: "old",
        })
        yield* auth.set("https://example.com", {
          type: "wellknown",
          key: "TOKEN",
          token: "new",
        })
        const data = yield* auth.all()
        const keys = Object.keys(data).filter((key) => {
          try {
            return new URL(key).hostname === "example.com"
          } catch {
            return false
          }
        })
        expect(keys).toEqual(["https://example.com"])
        const entry = data["https://example.com"]!
        expect(entry.type).toBe("wellknown")
        if (entry.type === "wellknown") expect(entry.token).toBe("new")
      }),
    ),
  )

  it.live("remove deletes both trailing-slash and normalized keys", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("https://example.com", {
          type: "wellknown",
          key: "TOKEN",
          token: "abc",
        })
        yield* auth.remove("https://example.com/")
        const data = yield* auth.all()
        expect(data["https://example.com"]).toBeUndefined()
        expect(data["https://example.com/"]).toBeUndefined()
      }),
    ),
  )

  it.live("set and remove are no-ops on keys without trailing slashes", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("anthropic", {
          type: "api",
          key: "sk-test",
        })
        const data = yield* auth.all()
        expect(data["anthropic"]).toBeDefined()
        yield* auth.remove("anthropic")
        const after = yield* auth.all()
        expect(after["anthropic"]).toBeUndefined()
      }),
    ),
  )

  it.live(
    "parallel set() for different keys does not lose entries",
    () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const auth = yield* Auth.Service
          const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"]

          // Unbounded concurrent whole-file read-modify-write: without the
          // per-file flock, the last writer wins and silently drops the other
          // writers' entries.
          yield* Effect.forEach(keys, (key) => auth.set(key, { type: "api", key: `sk-${key}` }), {
            concurrency: "unbounded",
          })

          const data = yield* auth.all()
          for (const key of keys) {
            const entry = data[key]
            expect(entry?.type).toBe("api")
            if (entry?.type === "api") expect(entry.key).toBe(`sk-${key}`)
          }
        }),
      ),
    15_000,
  )

  it.live(
    "parallel remove() and set() interleave without losing entries",
    () =>
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const auth = yield* Auth.Service
          const keep = ["keep-a", "keep-b", "keep-c", "keep-d"]

          // Seed all entries first, then race removals of half the keys against
          // sets of the others; the flock must serialize each read-modify-write.
          for (const key of [...keep, "gone-a", "gone-b"]) {
            yield* auth.set(key, { type: "api", key: `sk-${key}` })
          }

          yield* Effect.all(
            [
              ...["gone-a", "gone-b"].map((key) => auth.remove(key)),
              ...keep.map((key) => auth.set(key, { type: "api", key: `sk-${key}-updated` })),
            ],
            { concurrency: "unbounded", discard: true },
          )

          const data = yield* auth.all()
          for (const key of keep) {
            const entry = data[key]
            expect(entry?.type).toBe("api")
            if (entry?.type === "api") expect(entry.key.endsWith("-updated")).toBe(true)
          }
          expect(data["gone-a"]).toBeUndefined()
          expect(data["gone-b"]).toBeUndefined()
        }),
      ),
    15_000,
  )

  it.live("set fails on a corrupt auth.json without overwriting it", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        const corrupt = "{not json"
        yield* Effect.promise(() => Bun.write(file, corrupt))

        const error = yield* Effect.flip(auth.set("new", { type: "api", key: "sk-new" }))
        expect(error._tag).toBe("AuthError")
        expect(error.message).toContain("Failed to write auth data")
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(corrupt)
      }),
    ),
  )

  it.live("set fails when auth.json is not a readable file", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* Effect.promise(() => fs.mkdir(file))

        const error = yield* Effect.flip(auth.set("new", { type: "api", key: "sk-new" }))
        expect(error._tag).toBe("AuthError")
        expect(error.message).toContain("Failed to write auth data")
        expect(yield* Effect.promise(() => fs.stat(file).then((info) => info.isDirectory()))).toBe(true)
      }),
    ),
  )

  it.live("set fails on a non-object auth.json without overwriting it", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        const corrupt = "[]"
        yield* Effect.promise(() => Bun.write(file, corrupt))

        const error = yield* Effect.flip(auth.set("new", { type: "api", key: "sk-new" }))
        expect(error._tag).toBe("AuthError")
        expect(error.message).toContain("does not contain a JSON object")
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(corrupt)
      }),
    ),
  )

  it.live("set preserves entries rejected by the Info schema", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        const unknown = { type: "future-provider", key: "sk-preserve" }
        yield* Effect.promise(() =>
          Bun.write(file, JSON.stringify({ known: { type: "api", key: "sk-known" }, unknown })),
        )

        yield* auth.set("added", { type: "api", key: "sk-added" })

        const raw = (yield* Effect.promise(() => Bun.file(file).json())) as Record<string, unknown>
        expect(raw["unknown"]).toEqual(unknown)
        expect(raw["known"]).toBeDefined()
        expect(raw["added"]).toBeDefined()
      }),
    ),
  )

  it.live("malformed OPENCODE_AUTH_CONTENT does not leak its content into logs", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* Effect.promise(() => Log.init({ print: false, dev: true }))
        const secret = "ghp_secretToken12345"
        const previous = process.env.OPENCODE_AUTH_CONTENT
        process.env.OPENCODE_AUTH_CONTENT = secret
        try {
          yield* auth.all()
        } finally {
          if (previous === undefined) delete process.env.OPENCODE_AUTH_CONTENT
          else process.env.OPENCODE_AUTH_CONTENT = previous
        }
        const content = yield* Effect.promise(async () => {
          let text = ""
          for (let attempt = 0; attempt < 50; attempt++) {
            text = await fs.readFile(Log.file(), "utf8").catch(() => "")
            if (text.includes("failed to parse OPENCODE_AUTH_CONTENT")) break
            await Bun.sleep(100)
          }
          return text
        })
        expect(content).toContain("failed to parse OPENCODE_AUTH_CONTENT")
        expect(content).not.toContain(secret)
      }),
    ),
  )

  it.live("set and remove never persist OPENCODE_AUTH_CONTENT entries", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        yield* auth.set("disk-keep", { type: "api", key: "sk-keep" })
        yield* auth.set("disk-drop", { type: "api", key: "sk-drop" })

        const previous = process.env.OPENCODE_AUTH_CONTENT
        process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
          "env-secret": { type: "api", key: "sk-env" },
        })
        try {
          yield* auth.set("disk-new", { type: "api", key: "sk-new" })
          yield* auth.remove("disk-drop")
        } finally {
          if (previous === undefined) delete process.env.OPENCODE_AUTH_CONTENT
          else process.env.OPENCODE_AUTH_CONTENT = previous
        }

        const raw = (yield* Effect.promise(() => Bun.file(file).json())) as Record<string, unknown>
        expect(raw["env-secret"]).toBeUndefined()
        expect(raw["disk-keep"]).toBeDefined()
        expect(raw["disk-new"]).toBeDefined()

        // all() with an env override returns only env entries, so clear it to
        // assert the disk store that set/remove wrote is intact.
        delete process.env.OPENCODE_AUTH_CONTENT
        try {
          const data = yield* auth.all()
          expect(data["env-secret"]).toBeUndefined()
          expect(data["disk-keep"]).toBeDefined()
          expect(data["disk-new"]).toBeDefined()
          expect(data["disk-drop"]).toBeUndefined()
        } finally {
          if (previous !== undefined) process.env.OPENCODE_AUTH_CONTENT = previous
        }
      }),
    ),
  )
})
