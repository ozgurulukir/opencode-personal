import { NodeFileSystem } from "@effect/platform-node"
import { basename, dirname, join, resolve as pathResolve } from "path"
import { realpathSync } from "fs"
import * as NFS from "fs/promises"
import { randomUUID } from "crypto"
import { lookup } from "mime-types"
import { Effect, FileSystem, Layer, Option, Schema, Context } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { Glob } from "./util/glob"
import * as UtilPathNode from "./util/path-node"

export namespace AppFileSystem {
  export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {}

  export type Error = PlatformError | FileSystemError

  export type DirEntry = FileSystem.DirectoryEntry

  export interface Interface extends Omit<FileSystem.FileSystem, "glob" | "readDirectoryEntries"> {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly isFile: (path: string) => Effect.Effect<boolean>
    readonly existsSafe: (path: string) => Effect.Effect<boolean>
    readonly readFileStringSafe: (path: string) => Effect.Effect<string | undefined, Error>
    readonly readJson: (path: string) => Effect.Effect<unknown, Error>
    readonly writeJson: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly writeJsonAtomic: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly writeFileStringAtomic: (path: string, content: string, mode?: number) => Effect.Effect<void, Error>
    readonly ensureDir: (path: string) => Effect.Effect<void, Error>
    readonly writeWithDirs: (path: string, content: string | Uint8Array, mode?: number) => Effect.Effect<void, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
    readonly findUp: (target: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly up: (options: { targets: string[]; start: string; stop?: string }) => Effect.Effect<string[], Error>
    readonly globUp: (pattern: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly glob: (pattern: string, options?: Glob.Options) => Effect.Effect<string[], Error>
    readonly globMatch: (pattern: string, filepath: string) => boolean
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/FileSystem") {}

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const existsSafe = Effect.fn("FileSystem.existsSafe")(function* (path: string) {
        return yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
      })

      const readFileStringSafe = Effect.fn("FileSystem.readFileStringSafe")(function* (path: string) {
        return yield* fs
          .readFileString(path)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
      })

      const isDir = Effect.fn("FileSystem.isDir")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "Directory"
      })

      const isFile = Effect.fn("FileSystem.isFile")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "File"
      })

      const readDirectoryEntries = Effect.fn("FileSystem.readDirectoryEntries")(function* (dirPath: string) {
        return yield* Effect.tryPromise({
          try: async () => {
            const entries = await NFS.readdir(dirPath, { withFileTypes: true })
            return entries.map((e): DirEntry => ({
              name: e.name,
              type: e.isDirectory()
                ? "Directory"
                : e.isSymbolicLink()
                  ? "SymbolicLink"
                  : e.isFile()
                    ? "File"
                    : "Unknown",
            }))
          },
          catch: (cause) => new FileSystemError({ method: "readDirectoryEntries", cause }),
        })
      })

      const readJson = Effect.fn("FileSystem.readJson")(function* (path: string) {
        const text = yield* fs.readFileString(path)
        return yield* Effect.try({
          try: () => JSON.parse(text),
          catch: (cause) => new FileSystemError({ method: "readJson", cause }),
        })
      })

      const writeJson = Effect.fn("FileSystem.writeJson")(function* (path: string, data: unknown, mode?: number) {
        const content = JSON.stringify(data, null, 2)
        // Pass the mode at creation so a new secrets file is never briefly
        // world-readable. `chmod` still runs for pre-existing files, where the
        // create-time mode has no effect.
        yield* fs.writeFileString(path, content, mode ? { mode } : undefined)
        if (mode) yield* fs.chmod(path, mode)
      })

      // Write JSON through a unique sibling temp file then rename. This keeps
      // readers on the old or new file (never a truncated one) and, because the
      // temp is created with O_EXCL and its final mode, a pre-planted temp
      // symlink cannot redirect the write and the secret is never group/world
      // readable. The temp file is removed if any step fails.
      const staleTempMs = 60 * 60 * 1000

      // A hard crash (SIGKILL/power loss) can leave `.<basename>.<uuid>.tmp`
      // behind, possibly holding secrets. Opportunistically drop stale ones.
      const sweepStaleTemps = Effect.fn("FileSystem.sweepStaleTemps")(function* (path: string) {
        const dir = dirname(path)
        const prefix = `.${basename(path)}.`
        const names = yield* fs.readDirectory(dir)
        yield* Effect.forEach(
          names.filter((name) => name.startsWith(prefix) && name.endsWith(".tmp")),
          (name) =>
            Effect.gen(function* () {
              const full = join(dir, name)
              const info = yield* fs.stat(full)
              const mtime = Option.getOrUndefined(info.mtime)
              if (mtime && Date.now() - mtime.getTime() > staleTempMs) yield* fs.remove(full)
            }).pipe(Effect.ignoreCause),
          { discard: true },
        )
      })

      const writeFileStringAtomic = Effect.fn("FileSystem.writeFileStringAtomic")(function* (
        path: string,
        content: string,
        mode?: number,
      ) {
        const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
        yield* sweepStaleTemps(path).pipe(Effect.ignoreCause)
        yield* fs
          .writeFileString(tmp, content, { flag: "wx", mode })
          .pipe(
            // `mode` above is masked by umask; chmod restores the exact mode
            // (e.g. 0600) before the rename publishes the file.
            Effect.andThen(mode ? fs.chmod(tmp, mode) : Effect.void),
            Effect.andThen(fs.rename(tmp, path)),
            // ignoreCause keeps a cleanup defect from masking the original
            // write/rename failure.
            Effect.onError(() => fs.remove(tmp).pipe(Effect.ignoreCause)),
          )
      })

      const writeJsonAtomic = Effect.fn("FileSystem.writeJsonAtomic")(function* (
        path: string,
        data: unknown,
        mode?: number,
      ) {
        yield* writeFileStringAtomic(path, JSON.stringify(data, null, 2), mode)
      })

      const ensureDir = Effect.fn("FileSystem.ensureDir")(function* (path: string) {
        yield* fs.makeDirectory(path, { recursive: true })
      })

      const writeWithDirs = Effect.fn("FileSystem.writeWithDirs")(function* (
        path: string,
        content: string | Uint8Array,
        mode?: number,
      ) {
        const write = typeof content === "string" ? fs.writeFileString(path, content) : fs.writeFile(path, content)

        yield* write.pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () =>
              Effect.gen(function* () {
                yield* fs.makeDirectory(dirname(path), { recursive: true })
                yield* write
              }),
          ),
        )
        if (mode) yield* fs.chmod(path, mode)
      })

      const glob = Effect.fn("FileSystem.glob")(function* (pattern: string, options?: Glob.Options) {
        return yield* Effect.tryPromise({
          try: () => Glob.scan(pattern, options),
          catch: (cause) => new FileSystemError({ method: "glob", cause }),
        })
      })

      const findUp = Effect.fn("FileSystem.findUp")(function* (target: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const search = join(current, target)
          if (yield* existsSafe(search)) result.push(search)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const up = Effect.fn("FileSystem.up")(function* (options: { targets: string[]; start: string; stop?: string }) {
        const result: string[] = []
        let current = options.start
        while (true) {
          for (const target of options.targets) {
            const search = join(current, target)
            if (yield* fs.exists(search)) result.push(search)
          }
          if (options.stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const globUp = Effect.fn("FileSystem.globUp")(function* (pattern: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const matches = yield* glob(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
            Effect.catch(() => Effect.succeed([] as string[])),
          )
          result.push(...matches)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      return Service.of({
        ...fs,
        existsSafe,
        readFileStringSafe,
        isDir,
        isFile,
        readDirectoryEntries,
        readJson,
        writeJson,
        writeJsonAtomic,
        writeFileStringAtomic,
        ensureDir,
        writeWithDirs,
        findUp,
        up,
        globUp,
        glob,
        globMatch: Glob.match,
      })
    }),
  )

  export const defaultLayer = layer.pipe(Layer.provide(NodeFileSystem.layer))

  // Pure helpers that don't need Effect (path manipulation, sync operations)
  export function mimeType(p: string): string {
    return lookup(p) || "application/octet-stream"
  }

  export function normalizePath(p: string): string {
    if (process.platform !== "win32") return p
    const resolved = pathResolve(windowsPath(p))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function normalizePathPattern(p: string): string {
    if (process.platform !== "win32") return p
    if (p === "*") return p
    const match = p.match(/^(.*)[\\/]\*$/)
    if (!match) return normalizePath(p)
    const dir = /^[A-Za-z]:$/.test(match[1]) ? match[1] + "\\" : match[1]
    return join(normalizePath(dir), "*")
  }

  export function resolve(p: string): string {
    const resolved = pathResolve(windowsPath(p))
    try {
      return normalizePath(realpathSync(resolved))
    } catch (e: any) {
      if (e?.code === "ENOENT") return normalizePath(resolved)
      throw e
    }
  }

  /**
   * Resolve `p` to a canonical real path even when it does not exist yet: the
   * nearest existing ancestor is resolved and the missing tail is re-appended.
   * This lets symlinked roots compare correctly against not-yet-created files.
   */
  export function resolveNearestExisting(p: string): string {
    // Start from a purely lexical path. `resolve()` rethrows non-ENOENT
    // realpath failures (EACCES, ENOTDIR, ELOOP); a boolean containment
    // predicate must not throw, so the walk below treats every failure as
    // "not resolvable here" and climbs to the parent.
    const resolved = pathResolve(windowsPath(p))
    const tail: string[] = []
    let current = resolved
    while (true) {
      try {
        const real = realpathSync(current)
        return tail.length ? join(real, ...tail.reverse()) : real
      } catch {
        const parent = dirname(current)
        if (parent === current) return resolved
        tail.push(basename(current))
        current = parent
      }
    }
  }

  export function windowsPath(p: string): string {
    if (process.platform !== "win32") return p
    return p
      .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
      .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
  }

  export const overlaps = UtilPathNode.overlaps
  export const contains = UtilPathNode.contains
  export const strictlyContains = UtilPathNode.strictlyContains

  /**
   * Symlink-aware `contains`: resolve both paths (including the nearest
   * existing ancestor of a missing tail) before the lexical check.
   */
  export function containsResolved(parent: string, child: string): boolean {
    if (!parent || !child) return false
    return UtilPathNode.contains(resolveNearestExisting(parent), resolveNearestExisting(child))
  }

  /** Like `containsResolved`, but excludes `parent` itself. */
  export function strictlyContainsResolved(parent: string, child: string): boolean {
    if (!parent || !child) return false
    return UtilPathNode.strictlyContains(resolveNearestExisting(parent), resolveNearestExisting(child))
  }
}
