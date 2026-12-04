// oxlint-disable typescript/no-unsafe-type-assertion
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { RustAnalyzer } from "../../src/lsp/server"
import type { InstanceContext } from "../../src/project/instance-context"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-rust-test-"))
  dirs.push(dir)
  return dir
}

function mockInstanceContext(directory: string, worktree: string): InstanceContext {
  return { directory, worktree } as unknown as InstanceContext
}

describe("Rust LSP root resolution", () => {
  test("returns the crate root for a standalone crate", async () => {
    const crate = makeTempDir()
    writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "demo"\n')

    const result = await RustAnalyzer.root(path.join(crate, "main.rs"), mockInstanceContext(crate, crate))
    expect(result).toBe(crate)
  })

  test("does not walk into a prefix-sharing sibling outside the worktree", async () => {
    const base = makeTempDir()
    const worktree = path.join(base, "repo")
    mkdirSync(worktree, { recursive: true })
    const sibling = path.join(base, "repo-other")
    const pkg = path.join(sibling, "pkg")
    mkdirSync(pkg, { recursive: true })
    writeFileSync(path.join(pkg, "Cargo.toml"), '[package]\nname = "pkg"\n')
    writeFileSync(path.join(sibling, "Cargo.toml"), '[workspace]\nmembers = ["pkg"]\n')

    // The sibling path starts with the worktree string but is not inside it.
    const result = await RustAnalyzer.root(path.join(pkg, "main.rs"), mockInstanceContext(pkg, worktree))
    expect(result).toBe(pkg)
  })

  test("returns a workspace root that is inside the worktree", async () => {
    const root = makeTempDir()
    const member = path.join(root, "member")
    mkdirSync(member, { recursive: true })
    writeFileSync(path.join(root, "Cargo.toml"), '[workspace]\nmembers = ["member"]\n')
    writeFileSync(path.join(member, "Cargo.toml"), '[package]\nname = "member"\n')

    const result = await RustAnalyzer.root(path.join(member, "main.rs"), mockInstanceContext(member, root))
    expect(result).toBe(root)
  })
})
