import { spyOn, describe, expect, test, afterAll } from "bun:test"
import fs from "fs"
import path from "path"
import os from "os"

import { gofmt, mix, prettier, oxfmt, pint } from "../../src/format/formatter"
import * as Which from "../../src/util/which"
import { Flag } from "@opencode-ai/core/flag/flag"
import { tmpdir } from "../fixture/fixture"

let mockedWhich: (cmd: string) => string | null = () => null

// spyOn() patches the module's live binding and is undone by mockRestore(),
// unlike mock.module() which persists across test files in bun (AGENTS.md).
const whichSpy = spyOn(Which, "which").mockImplementation((cmd: string) => mockedWhich(cmd))

afterAll(() => whichSpy.mockRestore())

describe("Formatter Status Checks", () => {
  test("gofmt is enabled when binary exists", async () => {
    mockedWhich = (cmd) => (cmd === "gofmt" ? "/path/to/gofmt" : null)
    const result = await gofmt.enabled({ directory: "/dummy", worktree: "/dummy" })
    expect(result).toEqual(["/path/to/gofmt", "-w", "$FILE"])
  })

  test("gofmt is disabled when binary does not exist", async () => {
    mockedWhich = () => null
    const result = await gofmt.enabled({ directory: "/dummy", worktree: "/dummy" })
    expect(result).toBe(false)
  })

  test("mix is enabled when binary exists", async () => {
    mockedWhich = (cmd) => (cmd === "mix" ? "/path/to/mix" : null)
    const result = await mix.enabled({ directory: "/dummy", worktree: "/dummy" })
    expect(result).toEqual(["/path/to/mix", "format", "$FILE"])
  })

  test("mix is disabled when binary does not exist", async () => {
    mockedWhich = () => null
    const result = await mix.enabled({ directory: "/dummy", worktree: "/dummy" })
    expect(result).toBe(false)
  })
})

describe("Package / Composer Formatters (prettier, oxfmt, pint)", () => {
  test("pint ignores malformed ancestors after the nearest matching manifest", async () => {
    await using tmp = await tmpdir()
    const nested = path.join(tmp.path, "nested")
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(tmp.path, "composer.json"), "invalid json")
    fs.writeFileSync(path.join(nested, "composer.json"), JSON.stringify({ require: { "laravel/pint": "1" } }))
    expect(await pint.enabled({ directory: nested, worktree: tmp.path })).toEqual(["./vendor/bin/pint", "$FILE"])
  })

  test("pint rejects malformed manifests before a matching ancestor", async () => {
    await using tmp = await tmpdir()
    const nested = path.join(tmp.path, "nested")
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(tmp.path, "composer.json"), JSON.stringify({ require: { "laravel/pint": "1" } }))
    fs.writeFileSync(path.join(nested, "composer.json"), "invalid json")
    await expect(pint.enabled({ directory: nested, worktree: tmp.path })).rejects.toThrow()
  })
  test("prettier.enabled finds prettier in ancestor package.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "formatter-test-"))
    try {
      const nestedDir = path.join(tmpDir, "a", "b", "c")
      fs.mkdirSync(nestedDir, { recursive: true })
      fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ devDependencies: { prettier: "^3.0.0" } }))
      fs.writeFileSync(path.join(path.join(tmpDir, "a"), "package.json"), JSON.stringify({ name: "sub-a" }))
      fs.writeFileSync(path.join(path.join(tmpDir, "a", "b"), "package.json"), JSON.stringify({ name: "sub-b" }))
      fs.writeFileSync(path.join(nestedDir, "package.json"), JSON.stringify({ name: "sub-c" }))
      const bin = path.join(tmpDir, "node_modules", ".bin", "prettier")
      fs.mkdirSync(path.dirname(bin), { recursive: true })
      fs.writeFileSync(bin, "")

      const result = await prettier.enabled({ directory: nestedDir, worktree: tmpDir })
      expect(Array.isArray(result)).toBe(true)
      if (Array.isArray(result)) {
        expect(result[0]).toContain("prettier")
        expect(result[1]).toBe("--write")
        expect(result[2]).toBe("$FILE")
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("oxfmt.enabled finds oxfmt in ancestor package.json", async () => {
    const original = Flag.OPENCODE_EXPERIMENTAL_OXFMT
    Flag.OPENCODE_EXPERIMENTAL_OXFMT = true
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "formatter-oxfmt-test-"))
    try {
      const nestedDir = path.join(tmpDir, "dir1", "dir2", "dir3")
      fs.mkdirSync(nestedDir, { recursive: true })
      fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ dependencies: { oxfmt: "^1.0.0" } }))
      fs.writeFileSync(path.join(path.join(tmpDir, "dir1"), "package.json"), JSON.stringify({ name: "d1" }))
      fs.writeFileSync(path.join(path.join(tmpDir, "dir1", "dir2"), "package.json"), JSON.stringify({ name: "d2" }))
      const bin = path.join(tmpDir, "node_modules", ".bin", "oxfmt")
      fs.mkdirSync(path.dirname(bin), { recursive: true })
      fs.writeFileSync(bin, "")

      const result = await oxfmt.enabled({ directory: nestedDir, worktree: tmpDir })
      expect(Array.isArray(result)).toBe(true)
      if (Array.isArray(result)) {
        expect(result[0]).toContain("oxfmt")
        expect(result[1]).toBe("$FILE")
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      Flag.OPENCODE_EXPERIMENTAL_OXFMT = original
    }
  })

  test("pint.enabled finds laravel/pint in ancestor composer.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "formatter-pint-test-"))
    try {
      const nestedDir = path.join(tmpDir, "sub1", "sub2")
      fs.mkdirSync(nestedDir, { recursive: true })
      fs.writeFileSync(
        path.join(tmpDir, "composer.json"),
        JSON.stringify({ "require-dev": { "laravel/pint": "^1.0" } }),
      )
      fs.writeFileSync(path.join(path.join(tmpDir, "sub1"), "composer.json"), JSON.stringify({ name: "s1" }))

      const result = await pint.enabled({ directory: nestedDir, worktree: tmpDir })
      expect(result).toEqual(["./vendor/bin/pint", "$FILE"])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
