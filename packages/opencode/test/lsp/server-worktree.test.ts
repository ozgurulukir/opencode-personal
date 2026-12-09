// oxlint-disable typescript/no-unsafe-type-assertion
import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Npm } from "@opencode-ai/core/npm"
import { Typescript } from "../../src/lsp/server"
import { mainWorktree, resolveModule } from "../../src/lsp/servers/shared"
import * as Launch from "../../src/lsp/launch"
import type { InstanceContext } from "../../src/project/instance-context"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-worktree-test-"))
  dirs.push(dir)
  return dir
}

function mockInstanceContext(dir: string): InstanceContext {
  return {
    directory: dir,
    worktree: dir,
  } as unknown as InstanceContext
}

function makeWorktree() {
  const main = makeTempDir()
  const run = (...args: string[]) => execFileSync("git", args, { cwd: main, stdio: "pipe" })
  run("init", "-q")
  run("config", "user.email", "test@test.com")
  run("config", "user.name", "Test")
  writeFileSync(path.join(main, "package.json"), "{}")
  run("add", ".")
  run("commit", "-qm", "init")
  const worktree = path.join(makeTempDir(), "wt")
  run("worktree", "add", "-q", worktree, "HEAD")
  return { main, worktree }
}

function installFakeTypescript(main: string) {
  const tsserver = path.join(main, "node_modules", "typescript", "lib", "tsserver.js")
  mkdirSync(path.dirname(tsserver), { recursive: true })
  writeFileSync(tsserver, "")
  return tsserver
}

describe("mainWorktree", () => {
  test("resolves the main checkout from a linked worktree subdirectory", async () => {
    const { main, worktree } = makeWorktree()
    const sub = path.join(worktree, "src", "deep")
    mkdirSync(sub, { recursive: true })
    expect(await mainWorktree(sub)).toBe(main)
  })

  test("returns undefined inside the main checkout itself", async () => {
    const { main } = makeWorktree()
    const sub = path.join(main, "src")
    mkdirSync(sub, { recursive: true })
    expect(await mainWorktree(sub)).toBeUndefined()
  })

  test("returns undefined outside any git repository", async () => {
    expect(await mainWorktree(makeTempDir())).toBeUndefined()
  })
})

describe("resolveModule", () => {
  test("falls back to the main checkout from a linked worktree", async () => {
    const { main, worktree } = makeWorktree()
    const tsserver = installFakeTypescript(main)
    const sub = path.join(worktree, "packages", "opencode", "src")
    mkdirSync(sub, { recursive: true })
    expect(await resolveModule("typescript/lib/tsserver.js", sub)).toBe(tsserver)
  })

  test("returns undefined when the module is installed nowhere", async () => {
    const { worktree } = makeWorktree()
    expect(await resolveModule("typescript/lib/tsserver.js", worktree)).toBeUndefined()
  })
})

describe("Typescript LSP in a linked worktree", () => {
  test("spawns with the main checkout tsserver when the worktree has no node_modules", async () => {
    const { main, worktree } = makeWorktree()
    const tsserver = installFakeTypescript(main)
    const sub = path.join(worktree, "src")
    mkdirSync(sub, { recursive: true })

    const whichSpy = spyOn(Npm, "which").mockResolvedValue("/fake/typescript-language-server")
    const mockProc = { id: "mock-process", exited: Promise.resolve(0) } as unknown as ReturnType<typeof Launch.spawn>
    const spawnSpy = spyOn(Launch, "spawn").mockReturnValue(mockProc)

    try {
      const ctx = mockInstanceContext(sub)
      const handle = await Typescript.spawn(worktree, ctx)
      expect(handle).toBeDefined()
      expect(handle?.process).toBe(mockProc)
      expect(handle?.initialization).toEqual({ tsserver: { path: tsserver } })
    } finally {
      whichSpy.mockRestore()
      spawnSpy.mockRestore()
    }
  })

  test("returns undefined when typescript is installed in neither worktree nor main checkout", async () => {
    const plain = makeTempDir()
    const ctx = mockInstanceContext(plain)
    expect(await Typescript.spawn(plain, ctx)).toBeUndefined()
  })
})
