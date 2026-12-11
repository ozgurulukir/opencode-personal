// oxlint-disable typescript/no-unsafe-type-assertion
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import * as http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { downloadHashing, sha256SumsLookup, verifySha256 } from "../../src/lsp/servers/shared"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "opencode-download-verify-"))
  dirs.push(dir)
  return dir
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

describe("downloadHashing", () => {
  test("streams the body to disk and returns the sha256 of the written bytes", async () => {
    const payload = new TextEncoder().encode("lsp-archive-bytes")
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" })
      // Two chunks, so the rolling hash cannot be a single-buffer shortcut.
      res.end(Buffer.concat([payload.subarray(0, 5), payload.subarray(5)]))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as { port: number }).port
      const dest = path.join(makeTempDir(), "archive.bin")
      const digest = await downloadHashing(`http://127.0.0.1:${port}/archive.bin`, dest)
      expect(digest).toBe(sha256(payload))
      expect(readFileSync(dest)).toEqual(Buffer.from(payload))
    } finally {
      server.close()
    }
  })

  test("rejects on a non-ok response", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(404)
      res.end("nope")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as { port: number }).port
      const dest = path.join(makeTempDir(), "archive.bin")
      await expect(downloadHashing(`http://127.0.0.1:${port}/missing`, dest)).rejects.toThrow(/404/)
    } finally {
      server.close()
    }
  })
})

describe("verifySha256", () => {
  const good = sha256("bytes")

  test("accepts an exact match, with or without the sha256: prefix, any case", () => {
    expect(verifySha256(good, good, "srv")).toBe(true)
    expect(verifySha256(good, `sha256:${good}`, "srv")).toBe(true)
    expect(verifySha256(good, good.toUpperCase(), "srv")).toBe(true)
  })

  test("rejects a mismatch", () => {
    expect(verifySha256(good, sha256("other"), "srv")).toBe(false)
  })

  test("fails closed on missing or malformed digests", () => {
    expect(verifySha256(good, undefined, "srv")).toBe(false)
    expect(verifySha256(good, "", "srv")).toBe(false)
    expect(verifySha256(good, "not-a-digest", "srv")).toBe(false)
    expect(verifySha256(good, "abcd1234", "srv")).toBe(false)
  })
})

describe("sha256SumsLookup", () => {
  const sums = [
    `${sha256("a")}  terraform-ls_0.39.1_linux_amd64.zip`,
    `${sha256("b")} *terraform-ls_0.39.1_darwin_arm64.zip`,
    "",
  ].join("\n")

  test("finds entries with two-space and binary-marker separators", () => {
    expect(sha256SumsLookup(sums, "terraform-ls_0.39.1_linux_amd64.zip")).toBe(sha256("a"))
    expect(sha256SumsLookup(sums, "terraform-ls_0.39.1_darwin_arm64.zip")).toBe(sha256("b"))
  })

  test("returns undefined for unknown files", () => {
    expect(sha256SumsLookup(sums, "terraform-ls_0.39.1_windows_amd64.zip")).toBeUndefined()
    expect(sha256SumsLookup("", "anything.zip")).toBeUndefined()
  })
})
