import type { ChildProcessWithoutNullStreams } from "child_process"
import path from "path"
import os from "os"
import fs from "fs/promises"
import * as Log from "@opencode-ai/core/util/log"
import { Global } from "@opencode-ai/core/global"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Process } from "@/util/process"
import { Filesystem } from "@/util/filesystem"
import { which } from "@/util/which"
import { Archive } from "@/util/archive"
import { Module } from "@opencode-ai/core/util/module"
import { Npm } from "@opencode-ai/core/npm"
import { text } from "node:stream/consumers"
import { spawn } from "../launch"
import type { InstanceContext } from "@/project/instance"
import { venvCandidates, resolveVenvPython } from "../venv"

export {
  path,
  os,
  fs,
  text,
  Log,
  Global,
  Flag,
  Process,
  Filesystem,
  which,
  Archive,
  Module,
  Npm,
  spawn,
  venvCandidates,
  resolveVenvPython,
}
export type { ChildProcessWithoutNullStreams, InstanceContext }

export const log = Log.create({ service: "lsp.server" })

export const pathExists = async (p: string) =>
  fs
    .stat(p)
    .then(() => true)
    .catch(() => false)

export const run = (cmd: string[], opts: Process.RunOptions = {}) => Process.run(cmd, { ...opts, nothrow: true })
export const output = (cmd: string[], opts: Process.RunOptions = {}) => Process.text(cmd, { ...opts, nothrow: true })

// Linked worktrees share .git objects but not node_modules, so project-local
// module resolution fails there even though the main checkout has deps installed.
export const mainWorktree = async (dir: string): Promise<string | undefined> => {
  let current = dir
  while (true) {
    const gitPath = path.join(current, ".git")
    const stat = await fs.stat(gitPath).catch(() => undefined)
    if (stat?.isDirectory()) return undefined
    if (stat?.isFile()) {
      const content = await fs.readFile(gitPath, "utf8").catch(() => "")
      const gitdir = content.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
      if (!gitdir) return undefined
      const base = path.resolve(current, gitdir)
      const common = (await fs.readFile(path.join(base, "commondir"), "utf8").catch(() => "")).trim()
      if (!common) return undefined
      return path.dirname(path.resolve(base, common))
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

export const resolveModule = async (id: string, dir: string): Promise<string | undefined> => {
  const local = Module.resolve(id, dir)
  if (local) return local
  const main = await mainWorktree(dir)
  if (!main || main === dir) return undefined
  return Module.resolve(id, main)
}

export interface Handle {
  process: ChildProcessWithoutNullStreams
  initialization?: Record<string, any>
}

export type RootFunction = (file: string, ctx: InstanceContext) => Promise<string | undefined>

export const NearestRoot = (includePatterns: string[], excludePatterns?: string[]): RootFunction => {
  return async (file, ctx) => {
    if (excludePatterns) {
      const excludedFiles = Filesystem.up({
        targets: excludePatterns,
        start: path.dirname(file),
        stop: ctx.directory,
      })
      const excluded = await excludedFiles.next()
      await excludedFiles.return()
      if (excluded.value) return undefined
    }
    const files = Filesystem.up({
      targets: includePatterns,
      start: path.dirname(file),
      stop: ctx.directory,
    })
    const first = await files.next()
    await files.return()
    if (!first.value) return ctx.directory
    return path.dirname(first.value)
  }
}

import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

// Stream a download to disk while computing its SHA-256, so verification
// never holds the whole archive in memory. Returns the hex digest of the
// bytes actually written.
export const downloadHashing = async (url: string, dest: string): Promise<string> => {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`download failed: ${response.status} ${response.statusText} for ${url}`)
  if (!response.body) throw new Error(`download has no body: ${url}`)
  const hash = createHash("sha256")
  const sink = createWriteStream(dest)
  await pipeline(
    Readable.fromWeb(response.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
    async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        hash.update(chunk)
        yield chunk
      }
    },
    sink,
  )
  return hash.digest("hex")
}

// Fail-closed checksum gate for downloaded LSP archives: a mismatch (or a
// missing/malformed expected digest) refuses installation before extraction.
// `expected` may carry the `sha256:` prefix GitHub's API publishes.
export const verifySha256 = (actual: string, expected: string | undefined, server: string): boolean => {
  const want = expected?.replace(/^sha256:/i, "").trim().toLowerCase()
  if (!want || !/^[0-9a-f]{64}$/.test(want)) {
    log.error(`refusing ${server} download: no usable sha256 digest published`, { expected })
    return false
  }
  if (actual.toLowerCase() !== want) {
    log.error(`refusing ${server} download: sha256 mismatch`, { actual, expected: want })
    return false
  }
  return true
}

// Parse a HashiCorp-style SHA256SUMS file (`<hex>  <filename>` per line) and
// return the digest listed for `filename`, if any.
export const sha256SumsLookup = (sums: string, filename: string): string | undefined => {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim())
    if (match && match[2] === filename) return match[1]
  }
  return undefined
}

export interface Info {
  id: string
  extensions: string[]
  global?: boolean
  root: RootFunction
  spawn(root: string, ctx: InstanceContext): Promise<Handle | undefined>
}
