// Characterization tests for the shared symlink-safe path helpers extracted
// from `write.ts`/`edit.ts` into `tool/file-path.ts`.

import { describe, expect, test } from "bun:test"
import * as fs from "fs/promises"
import os from "os"
import path from "path"
import { Cause, Effect, Exit } from "effect"
import { assertMutablePath, resolvePath, projectContainmentError, symlinkEscapeError } from "../../src/tool/file-path"
import { WithInstance } from "../../src/project/with-instance"
import { Filesystem } from "@/util/filesystem"
import type { Tool } from "../../src/tool/tool"
import type { Permission } from "../../src/permission"
import { SessionID, MessageID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"

describe("file-path.resolvePath", () => {
  test("returns the canonical real path for an existing file", async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "file.txt")
    await fs.writeFile(file, "x")
    expect(resolvePath(file)).toBe(await fs.realpath(file))
  })

  test("resolves symlinks inside the project pointing outside", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.writeFile(path.join(outside.path, "secret.txt"), "s")
    await fs.symlink(outside.path, path.join(fixture.path, "evil"), process.platform === "win32" ? "junction" : "dir")
    expect(resolvePath(path.join(fixture.path, "evil", "secret.txt"))).toBe(
      await fs.realpath(path.join(outside.path, "secret.txt")),
    )
  })

  test("falls back to resolving the parent dir for not-yet-created files", async () => {
    await using tmp = await tmpdir()
    const target = path.join(tmp.path, "new", "file.txt")
    const resolved = resolvePath(target)
    expect(path.dirname(resolved)).toBe(path.dirname(path.resolve(target)))
  })

  test("handles nonexistent files under a symlinked parent", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const resolved = resolvePath(path.join(fixture.path, "link", "future.ts"))
    expect(resolved).toContain(await fs.realpath(outside.path))
  })

  test("handles nested nonexistent subdirectories under a symlinked ancestor", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const target = path.join(fixture.path, "link", "nested", "deep", "future.ts")
    const resolved = resolvePath(target)
    expect(resolved).toBe(path.join(await fs.realpath(outside.path), "nested", "deep", "future.ts"))
    expect(projectContainmentError(resolved, await fs.realpath(fixture.path))).toContain(
      "Path escapes project directory",
    )
  })
})

describe("file-path.projectContainmentError", () => {
  test("returns undefined for files inside the directory", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    expect(projectContainmentError(path.join(dir, "file.ts"), dir)).toBeUndefined()
  })

  test("returns undefined for the directory itself", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    expect(projectContainmentError(dir, dir)).toBeUndefined()
  })

  test("reports a sibling-directory escape", () => {
    const dir = path.join(os.tmpdir(), "app")
    const sibling = path.join(os.tmpdir(), "app2", "file.ts")
    expect(projectContainmentError(sibling, dir)).toBe(`Path escapes project directory: ${sibling}`)
  })

  test("reports an up-and-out escape", () => {
    const dir = path.join(os.tmpdir(), "app")
    const outside = path.join(dir, "..", "secret")
    expect(projectContainmentError(outside, dir)).toContain("Path escapes project directory")
  })

  test("accepts ..-prefixed names that stay inside the directory", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    expect(projectContainmentError(path.join(dir, "..foo"), dir)).toBeUndefined()
    expect(projectContainmentError(path.join(dir, "a", "..foo"), dir)).toBeUndefined()
  })

  test("accepts a real file under a symlinked project root", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.writeFile(path.join(outside.path, "file.ts"), "x")
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const realDir = await fs.realpath(outside.path)
    expect(projectContainmentError(path.join(realDir, "file.ts"), path.join(fixture.path, "link"))).toBeUndefined()
  })
})

describe("file-path.symlinkEscapeError", () => {
  test("reports a lexical-inside path that resolves outside", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const lexical = path.join(fixture.path, "link", "secret.txt")
    const resolved = resolvePath(lexical)
    expect(symlinkEscapeError(lexical, resolved, fixture.path)).toBe(`Path escapes project directory: ${resolved}`)
  })

  test("allows a lexically external path (permission decides)", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    const external = path.join(os.tmpdir(), "opencode", "commit-msg.txt")
    expect(symlinkEscapeError(external, external, dir)).toBeUndefined()
  })

  test("allows a .. path that is lexically outside", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    const lexical = path.resolve(dir, "..", "secret.txt")
    expect(symlinkEscapeError(lexical, lexical, dir)).toBeUndefined()
  })

  test("returns undefined for paths inside after resolution", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    const inside = path.join(dir, "file.ts")
    expect(symlinkEscapeError(inside, inside, dir)).toBeUndefined()
  })

  test("returns undefined for a real file under a symlinked project root", async () => {
    await using outside = await tmpdir()
    await using fixture = await tmpdir()
    await fs.writeFile(path.join(outside.path, "file.ts"), "x")
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const lexical = path.join(fixture.path, "link", "file.ts")
    expect(symlinkEscapeError(lexical, resolvePath(lexical), path.join(fixture.path, "link"))).toBeUndefined()
  })

  test("allows a symlink escape that resolves inside the worktree", () => {
    const worktree = path.join(os.tmpdir(), "opencode-worktree")
    const dir = path.join(worktree, "pkg")
    const lexical = path.join(dir, "link", "file.txt")
    const resolved = path.join(worktree, "other", "file.txt")
    expect(symlinkEscapeError(lexical, resolved, dir, worktree)).toBeUndefined()
  })

  test("reports a symlink escape that resolves outside both directory and worktree", () => {
    const worktree = path.join(os.tmpdir(), "opencode-worktree")
    const dir = path.join(worktree, "pkg")
    const lexical = path.join(dir, "link", "secret.txt")
    const resolved = path.join(os.tmpdir(), "opencode-outside", "secret.txt")
    expect(symlinkEscapeError(lexical, resolved, dir, worktree)).toBe(
      `Path escapes project directory: ${resolved}`,
    )
  })

  test("reports a lexical-inside-worktree escape that resolves outside both", () => {
    const worktree = path.join(os.tmpdir(), "opencode-worktree")
    const dir = path.join(worktree, "pkg")
    const lexical = path.join(worktree, "link", "secret.txt")
    const resolved = path.join(os.tmpdir(), "opencode-outside", "secret.txt")
    expect(symlinkEscapeError(lexical, resolved, dir, worktree)).toBe(
      `Path escapes project directory: ${resolved}`,
    )
  })

  test("resolves a relative lexical path against directory", () => {
    const dir = path.join(os.tmpdir(), "opencode-project")
    const resolved = path.join(os.tmpdir(), "opencode-outside", "secret.txt")
    expect(symlinkEscapeError(path.join("link", "secret.txt"), resolved, dir)).toBe(
      `Path escapes project directory: ${resolved}`,
    )
  })
})

describe("file-path.assertMutablePath", () => {
  const glob = (p: string) =>
    process.platform === "win32" ? Filesystem.normalizePathPattern(p) : p.replaceAll("\\", "/")

  function makeCtx() {
    const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
    const ctx: Tool.Context = {
      sessionID: SessionID.make("ses_test"),
      messageID: MessageID.make("msg_test"),
      callID: "",
      agent: "build",
      abort: AbortSignal.any([]),
      messages: [],
      metadata: () => Effect.void,
      ask: (req) =>
        Effect.sync(() => {
          requests.push(req)
        }),
    }
    return { requests, ctx }
  }

  test("defers a lexically external path to external_directory permission", async () => {
    await using fixture = await tmpdir()
    await using outside = await tmpdir()
    const { requests, ctx } = makeCtx()
    const target = path.join(outside.path, "commit-msg.txt")

    const exit = await WithInstance.provide({
      directory: fixture.path,
      fn: async () => Effect.runPromiseExit(assertMutablePath(ctx, target, fixture.path)),
    })

    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) return
    expect(exit.value).toBe(resolvePath(target))
    const req = requests.find((r) => r.permission === "external_directory")
    expect(req).toBeDefined()
    expect(req!.patterns).toEqual([glob(path.join(outside.path, "*"))])
  })

  test("hard-rejects a symlink escape without asking", async () => {
    await using fixture = await tmpdir()
    await using outside = await tmpdir()
    await fs.symlink(outside.path, path.join(fixture.path, "link"), process.platform === "win32" ? "junction" : "dir")
    const { requests, ctx } = makeCtx()
    const target = path.join(fixture.path, "link", "secret.txt")

    const exit = await WithInstance.provide({
      directory: fixture.path,
      fn: async () => Effect.runPromiseExit(assertMutablePath(ctx, target, fixture.path)),
    })

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) return
    expect(Cause.pretty(exit.cause)).toContain("Path escapes project directory")
    expect(requests.length).toBe(0)
  })

  test("does not ask for a path inside the project", async () => {
    await using fixture = await tmpdir()
    const { requests, ctx } = makeCtx()
    const target = path.join(fixture.path, "file.txt")

    const exit = await WithInstance.provide({
      directory: fixture.path,
      fn: async () => Effect.runPromiseExit(assertMutablePath(ctx, target, fixture.path)),
    })

    expect(Exit.isSuccess(exit)).toBe(true)
    expect(requests.length).toBe(0)
  })

  test("allows a symlink escape that resolves inside the worktree without asking", async () => {
    await using fixture = await tmpdir({ git: true })
    const pkg = path.join(fixture.path, "pkg")
    const sibling = path.join(fixture.path, "other")
    await fs.mkdir(pkg, { recursive: true })
    await fs.mkdir(sibling, { recursive: true })
    await fs.symlink(sibling, path.join(pkg, "link"), process.platform === "win32" ? "junction" : "dir")
    const { requests, ctx } = makeCtx()
    const target = path.join(pkg, "link", "file.txt")

    const exit = await WithInstance.provide({
      directory: pkg,
      fn: async () => Effect.runPromiseExit(assertMutablePath(ctx, target, pkg)),
    })

    expect(Exit.isSuccess(exit)).toBe(true)
    expect(requests.length).toBe(0)
  })

  test("propagates an external_directory denial", async () => {
    await using fixture = await tmpdir()
    await using outside = await tmpdir()
    const ctx: Tool.Context = {
      ...makeCtx().ctx,
      ask: () => Effect.die(new Error("external denied")),
    }
    const target = path.join(outside.path, "commit-msg.txt")

    const exit = await WithInstance.provide({
      directory: fixture.path,
      fn: async () => Effect.runPromiseExit(assertMutablePath(ctx, target, fixture.path)),
    })

    expect(Exit.isFailure(exit)).toBe(true)
    if (!Exit.isFailure(exit)) return
    expect(Cause.pretty(exit.cause)).toContain("external denied")
  })
})
