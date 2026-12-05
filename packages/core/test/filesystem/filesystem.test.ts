import { describe, test, expect } from "bun:test"
import { Effect, Layer, FileSystem } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { testEffect } from "../lib/effect"
import * as fs from "fs/promises"
import os from "os"
import path from "path"

const live = AppFileSystem.layer.pipe(Layer.provideMerge(NodeFileSystem.layer))
const { effect: it } = testEffect(live)

describe("AppFileSystem", () => {
  describe("isDir", () => {
    it(
      "returns true for directories",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        expect(yield* fs.isDir(tmp)).toBe(true)
      }),
    )

    it(
      "returns false for files",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "test.txt")
        yield* filesys.writeFileString(file, "hello")
        expect(yield* fs.isDir(file)).toBe(false)
      }),
    )

    it(
      "returns false for non-existent paths",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        expect(yield* fs.isDir("/tmp/nonexistent-" + Math.random())).toBe(false)
      }),
    )
  })

  describe("isFile", () => {
    it(
      "returns true for files",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "test.txt")
        yield* filesys.writeFileString(file, "hello")
        expect(yield* fs.isFile(file)).toBe(true)
      }),
    )

    it(
      "returns false for directories",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        expect(yield* fs.isFile(tmp)).toBe(false)
      }),
    )
  })

  describe("readFileStringSafe", () => {
    it(
      "returns file contents when file exists",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "exists.txt")
        yield* filesys.writeFileString(file, "hello")

        const result = yield* fs.readFileStringSafe(file)
        expect(result).toBe("hello")
      }),
    )

    it(
      "returns undefined for missing file (NotFound)",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()

        const result = yield* fs.readFileStringSafe(path.join(tmp, "does-not-exist.txt"))
        expect(result).toBeUndefined()
      }),
    )
  })

  describe("readJson / writeJson", () => {
    it(
      "round-trips JSON data",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "data.json")
        const data = { name: "test", count: 42, nested: { ok: true } }

        yield* fs.writeJson(file, data)
        const result = yield* fs.readJson(file)

        expect(result).toEqual(data)
      }),
    )

    it(
      "returns a typed FileSystemError for malformed JSON recoverable by callers",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "bad.json")
        yield* filesys.writeFileString(file, "{ not valid json")

        const failureTag = yield* fs.readJson(file).pipe(
          Effect.match({
            onFailure: (error) => error._tag,
            onSuccess: () => "ok",
          }),
        )
        expect(failureTag).toBe("FileSystemError")

        const recovered = yield* fs.readJson(file).pipe(Effect.orElseSucceed(() => "fallback"))
        expect(recovered).toBe("fallback")
      }),
    )

    it(
      "creates a new file with the requested mode at creation time",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "secret.json")

        yield* fs.writeJson(file, { secret: "value" }, 0o600)

        if (process.platform !== "win32") {
          const stat = yield* filesys.stat(file)
          expect(stat.mode & 0o777).toBe(0o600)
        }
      }),
    )

    it(
      "applies the requested mode to an existing file",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "existing.json")
        yield* filesys.writeFileString(file, "{}")
        yield* filesys.chmod(file, 0o644)

        yield* fs.writeJson(file, { secret: "value" }, 0o600)

        if (process.platform !== "win32") {
          const stat = yield* filesys.stat(file)
          expect(stat.mode & 0o777).toBe(0o600)
        }
      }),
    )
  })

  describe("writeFileStringAtomic", () => {
    it(
      "writes raw string content and sweeps only stale matching temp files",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const dir = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(dir, "config.jsonc")
        const stale = path.join(dir, ".config.jsonc.old.tmp")
        const fresh = path.join(dir, ".config.jsonc.new.tmp")
        const other = path.join(dir, ".other.jsonc.old.tmp")
        for (const f of [stale, fresh, other]) yield* filesys.writeFileString(f, "x")
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
        yield* filesys.utimes(stale, old, old)
        yield* filesys.utimes(other, old, old)

        yield* fs.writeFileStringAtomic(file, "// jsonc\n{}", 0o600)

        expect(yield* filesys.readFileString(file)).toBe("// jsonc\n{}")
        const entries = (yield* filesys.readDirectory(dir)).sort()
        expect(entries).toEqual([".config.jsonc.new.tmp", ".other.jsonc.old.tmp", "config.jsonc"])
      }),
    )
  })

  describe("writeJsonAtomic", () => {
    it(
      "writes the file and leaves no temp file behind",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "data.json")
        const data = { name: "test", count: 42 }

        yield* fs.writeJsonAtomic(file, data, 0o600)

        expect(yield* fs.readJson(file)).toEqual(data)
        const entries = yield* filesys.readDirectory(tmp)
        expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([])
        if (process.platform !== "win32") {
          const stat = yield* filesys.stat(file)
          expect(stat.mode & 0o777).toBe(0o600)
        }
      }),
    )

    it(
      "tightens an existing world-readable file to the requested mode",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "existing.json")
        yield* filesys.writeFileString(file, "{}")
        yield* filesys.chmod(file, 0o644)

        yield* fs.writeJsonAtomic(file, { secret: "value" }, 0o600)

        expect(yield* fs.readJson(file)).toEqual({ secret: "value" })
        if (process.platform !== "win32") {
          const stat = yield* filesys.stat(file)
          expect(stat.mode & 0o777).toBe(0o600)
        }
      }),
    )

    it(
      "removes the temp file when the rename fails",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        // Renaming a file over an existing directory fails after the temp file
        // has been written.
        const target = path.join(tmp, "target.json")
        yield* filesys.makeDirectory(target)

        const failure = yield* fs.writeJsonAtomic(target, { secret: "value" }, 0o600).pipe(Effect.flip)
        expect(failure).toBeDefined()

        const entries = yield* filesys.readDirectory(tmp)
        expect(entries).toEqual(["target.json"])
      }),
    )

    it(
      "ignores a pre-planted legacy temp symlink",
      Effect.gen(function* () {
        // Creating file symlinks on Windows requires elevated privileges.
        if (process.platform === "win32") return
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "data.json")
        const victim = path.join(tmp, "victim.json")
        yield* filesys.writeFileString(victim, "untouched")
        yield* filesys.symlink(victim, `${file}.tmp`)

        yield* fs.writeJsonAtomic(file, { name: "test" })

        expect(yield* fs.readJson(file)).toEqual({ name: "test" })
        expect(yield* filesys.readFileString(victim)).toBe("untouched")
      }),
    )
  })

  describe("ensureDir", () => {
    it(
      "creates nested directories",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const nested = path.join(tmp, "a", "b", "c")

        yield* fs.ensureDir(nested)

        const info = yield* filesys.stat(nested)
        expect(info.type).toBe("Directory")
      }),
    )

    it(
      "is idempotent",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const dir = path.join(tmp, "existing")
        yield* filesys.makeDirectory(dir)

        yield* fs.ensureDir(dir)

        const info = yield* filesys.stat(dir)
        expect(info.type).toBe("Directory")
      }),
    )
  })

  describe("writeWithDirs", () => {
    it(
      "creates parent directories if missing",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "deep", "nested", "file.txt")

        yield* fs.writeWithDirs(file, "hello")

        expect(yield* filesys.readFileString(file)).toBe("hello")
      }),
    )

    it(
      "writes directly when parent exists",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "direct.txt")

        yield* fs.writeWithDirs(file, "world")

        expect(yield* filesys.readFileString(file)).toBe("world")
      }),
    )

    it(
      "writes Uint8Array content",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "binary.bin")
        const content = new Uint8Array([0x00, 0x01, 0x02, 0x03])

        yield* fs.writeWithDirs(file, content)

        const result = yield* filesys.readFile(file)
        expect(new Uint8Array(result)).toEqual(content)
      }),
    )
  })

  describe("findUp", () => {
    it(
      "finds target in start directory",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "target.txt"), "found")

        const result = yield* fs.findUp("target.txt", tmp)
        expect(result).toEqual([path.join(tmp, "target.txt")])
      }),
    )

    it(
      "finds target in parent directories",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "marker"), "root")
        const child = path.join(tmp, "a", "b")
        yield* filesys.makeDirectory(child, { recursive: true })

        const result = yield* fs.findUp("marker", child, tmp)
        expect(result).toEqual([path.join(tmp, "marker")])
      }),
    )

    it(
      "returns empty array when not found",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const result = yield* fs.findUp("nonexistent", tmp, tmp)
        expect(result).toEqual([])
      }),
    )
  })

  describe("up", () => {
    it(
      "finds multiple targets walking up",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "a.txt"), "a")
        yield* filesys.writeFileString(path.join(tmp, "b.txt"), "b")
        const child = path.join(tmp, "sub")
        yield* filesys.makeDirectory(child)
        yield* filesys.writeFileString(path.join(child, "a.txt"), "a-child")

        const result = yield* fs.up({ targets: ["a.txt", "b.txt"], start: child, stop: tmp })

        expect(result).toContain(path.join(child, "a.txt"))
        expect(result).toContain(path.join(tmp, "a.txt"))
        expect(result).toContain(path.join(tmp, "b.txt"))
      }),
    )
  })

  describe("glob", () => {
    it(
      "finds files matching pattern",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "a.ts"), "a")
        yield* filesys.writeFileString(path.join(tmp, "b.ts"), "b")
        yield* filesys.writeFileString(path.join(tmp, "c.json"), "c")

        const result = yield* fs.glob("*.ts", { cwd: tmp })
        expect(result.sort()).toEqual(["a.ts", "b.ts"])
      }),
    )

    it(
      "supports absolute paths",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "file.txt"), "hello")

        const result = yield* fs.glob("*.txt", { cwd: tmp, absolute: true })
        expect(result).toEqual([path.join(tmp, "file.txt")])
      }),
    )
  })

  describe("globMatch", () => {
    it(
      "matches patterns",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        expect(fs.globMatch("*.ts", "foo.ts")).toBe(true)
        expect(fs.globMatch("*.ts", "foo.json")).toBe(false)
        expect(fs.globMatch("src/**", "src/a/b.ts")).toBe(true)
      }),
    )
  })

  describe("globUp", () => {
    it(
      "finds files walking up directories",
      Effect.gen(function* () {
        const fs = yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        yield* filesys.writeFileString(path.join(tmp, "root.md"), "root")
        const child = path.join(tmp, "a", "b")
        yield* filesys.makeDirectory(child, { recursive: true })
        yield* filesys.writeFileString(path.join(child, "leaf.md"), "leaf")

        const result = yield* fs.globUp("*.md", child, tmp)
        expect(result).toContain(path.join(child, "leaf.md"))
        expect(result).toContain(path.join(tmp, "root.md"))
      }),
    )
  })

  describe("built-in passthrough", () => {
    it(
      "exists works",
      Effect.gen(function* () {
        yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "exists.txt")
        yield* filesys.writeFileString(file, "yes")

        expect(yield* filesys.exists(file)).toBe(true)
        expect(yield* filesys.exists(file + ".nope")).toBe(false)
      }),
    )

    it(
      "remove works",
      Effect.gen(function* () {
        yield* AppFileSystem.Service
        const filesys = yield* FileSystem.FileSystem
        const tmp = yield* filesys.makeTempDirectoryScoped()
        const file = path.join(tmp, "delete-me.txt")
        yield* filesys.writeFileString(file, "bye")

        yield* filesys.remove(file)

        expect(yield* filesys.exists(file)).toBe(false)
      }),
    )
  })

  describe("pure helpers", () => {
    test("mimeType returns correct types", () => {
      expect(AppFileSystem.mimeType("file.json")).toBe("application/json")
      expect(AppFileSystem.mimeType("image.png")).toBe("image/png")
      expect(AppFileSystem.mimeType("unknown.qzx")).toBe("application/octet-stream")
    })

    test("contains checks path containment", () => {
      expect(AppFileSystem.contains("/a/b", "/a/b/c")).toBe(true)
      expect(AppFileSystem.contains("/a/b", "/a/c")).toBe(false)

      // Simulate Windows cross-drive path behavior
      if (process.platform === "win32") {
        expect(AppFileSystem.contains("C:\\a\\b", "D:\\a\\b\\c")).toBe(false)
        expect(AppFileSystem.contains("C:\\a\\b", "C:\\a\\b\\c")).toBe(true)
      }
    })

    test("overlaps detects overlapping paths", () => {
      expect(AppFileSystem.overlaps("/a/b", "/a/b/c")).toBe(true)
      expect(AppFileSystem.overlaps("/a/b/c", "/a/b")).toBe(true)
      expect(AppFileSystem.overlaps("/a", "/b")).toBe(false)

      // Simulate Windows cross-drive path behavior
      if (process.platform === "win32") {
        expect(AppFileSystem.overlaps("C:\\a\\b", "D:\\a\\b\\c")).toBe(false)
        expect(AppFileSystem.overlaps("D:\\a\\b\\c", "C:\\a\\b")).toBe(false)
      }
    })
  })

  describe("symlink-aware containment", () => {
    async function withTmp(fn: (dir: string) => Promise<void>) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-paths-"))
      try {
        return await fn(dir)
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }

    test("containsResolved accepts files under a symlinked root", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "project")
        const link = path.join(dir, "project-link")
        await fs.mkdir(root)
        await fs.writeFile(path.join(root, "file.ts"), "x")
        await fs.symlink(root, link, process.platform === "win32" ? "junction" : "dir")

        expect(AppFileSystem.containsResolved(link, path.join(root, "file.ts"))).toBe(true)
        expect(AppFileSystem.containsResolved(link, path.join(link, "file.ts"))).toBe(true)
        expect(AppFileSystem.containsResolved(root, path.join(link, "file.ts"))).toBe(true)
      }))

    test("containsResolved resolves the nearest existing ancestor for missing tails", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "project")
        const link = path.join(dir, "project-link")
        await fs.mkdir(root)
        await fs.symlink(root, link, process.platform === "win32" ? "junction" : "dir")

        const future = path.join(link, "nested", "deep", "file.ts")
        expect(AppFileSystem.containsResolved(link, future)).toBe(true)
        expect(AppFileSystem.resolveNearestExisting(future)).toBe(
          path.join(await fs.realpath(root), "nested", "deep", "file.ts"),
        )
      }))

    test("containsResolved rejects a symlink that escapes the project", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "project")
        const outside = path.join(dir, "outside")
        await fs.mkdir(root)
        await fs.mkdir(outside)
        await fs.writeFile(path.join(outside, "secret.txt"), "s")
        await fs.symlink(outside, path.join(root, "evil"), process.platform === "win32" ? "junction" : "dir")

        expect(AppFileSystem.containsResolved(root, path.join(root, "evil", "secret.txt"))).toBe(false)
      }))

    test("containsResolved keeps ..-prefixed names inside and rejects sibling prefixes", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "app")
        const sibling = path.join(dir, "app2")
        await fs.mkdir(root)
        await fs.mkdir(sibling)

        expect(AppFileSystem.containsResolved(root, path.join(root, "..foo"))).toBe(true)
        expect(AppFileSystem.containsResolved(root, path.join(sibling, "file.ts"))).toBe(false)
        expect(AppFileSystem.containsResolved(root, path.join(root, "..", "app2", "file.ts"))).toBe(false)
      }))

    test("containsResolved does not throw on non-ENOENT realpath failures", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "project")
        await fs.mkdir(root)
        // Treat a regular file as a directory: realpath raises ENOTDIR.
        const file = path.join(root, "file.ts")
        await fs.writeFile(file, "x")
        expect(() => AppFileSystem.containsResolved(root, path.join(file, "child"))).not.toThrow()
        expect(AppFileSystem.containsResolved(root, path.join(file, "child"))).toBe(true)

        if (process.platform !== "win32") {
          // A self-referential symlink raises ELOOP.
          const loop = path.join(root, "loop")
          await fs.symlink(loop, loop)
          expect(() => AppFileSystem.containsResolved(root, path.join(loop, "child"))).not.toThrow()
        }
      }))

    test("strictlyContainsResolved excludes the parent itself", () =>
      withTmp(async (dir) => {
        const root = path.join(dir, "project")
        await fs.mkdir(root)
        expect(AppFileSystem.strictlyContainsResolved(root, root)).toBe(false)
        expect(AppFileSystem.strictlyContainsResolved(root, path.join(root, "file.ts"))).toBe(true)
      }))
  })
})
