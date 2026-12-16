import * as path from "path"
import { Cause, Effect, Exit, Schema } from "effect"
import * as Tool from "./tool"
import { Bus } from "../bus"
import { FileWatcher } from "../file/watcher"
import { InstanceState } from "@/effect/instance-state"
import { Patch } from "../patch"
import { assertExternalDirectoryEffect } from "./external-directory"
import { countDiffLines, safeTwoFilesPatch } from "./file-diff"
import { LSP } from "@/lsp/lsp"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import DESCRIPTION from "./apply_patch.txt"
import { File } from "../file"
import { Format } from "../format"
import * as Bom from "@/util/bom"
import { Todo } from "../session/todo"
import { resolvePath, symlinkEscapeError } from "./file-path"
import { fileLocks } from "./lock"

export const Parameters = Schema.Struct({
  patchText: Schema.String.annotate({ description: "The full patch text that describes all changes to be made" }),
})

export type Metadata = {
  diff: string
  files: Array<{
    filePath: string
    relativePath: string
    type: "add" | "delete" | "move" | "update"
    patch: string
    additions: number
    deletions: number
    movePath?: string
  }>
  diagnostics: Record<string, any>
  failedHunks: Array<{ path: string; error: string }>
}

export const ApplyPatchTool = Tool.define<
  typeof Parameters,
  Metadata,
  LSP.Service | AppFileSystem.Service | Format.Service | Bus.Service | Todo.Service
>(
  "apply_patch",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* AppFileSystem.Service
    const format = yield* Format.Service
    const bus = yield* Bus.Service
    const todo = yield* Todo.Service
    const editLocks = fileLocks // Shared registry: cross-tool serialization on the same path.

    // Acquire every per-path lock in a stable (sorted) order so multi-file patches
    // and moves never deadlock against each other. A move locks both endpoints.
    const withLocks = <A, E, R>(keys: string[], effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      [...new Set(keys)].sort().reduceRight((acc, key) => editLocks.withLock(key, acc), effect)

    const run = Effect.fn("ApplyPatchTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context<Metadata>,
    ) {
      if (!params.patchText) {
        return yield* Effect.fail(new Error("patchText is required"))
      }

      // Parse the patch to get hunks
      let hunks: Patch.Hunk[]
      try {
        const parseResult = Patch.parsePatch(params.patchText)
        hunks = parseResult.hunks
      } catch (error) {
        return yield* Effect.fail(
          new Error(`apply_patch verification failed: ${error instanceof Error ? error.message : String(error)}`),
        )
      }

      if (hunks.length === 0) {
        const normalized = params.patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim()
        if (normalized === "*** Begin Patch\n*** End Patch") {
          return yield* Effect.fail(new Error("patch rejected: empty patch"))
        }
        return yield* Effect.fail(new Error("apply_patch verification failed: no hunks found"))
      }

      const instance = yield* InstanceState.context

      // External-directory denial (config deny, user rejection, timeout)
      // becomes a per-hunk failure like every other hunk error, so sibling
      // hunks still apply. A plain try/catch cannot do this: Effect
      // failures and the orDie defect from ctx.ask short-circuit past it.
      // Interruption is re-raised so aborts still cancel the whole patch.
      const externalDirectoryError = Effect.fnUntraced(function* (target: string) {
        const exit = yield* assertExternalDirectoryEffect(ctx, target).pipe(Effect.exit)
        if (Exit.isSuccess(exit)) return undefined
        if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause)
        const squashed = Cause.squash(exit.cause)
        return squashed instanceof Error ? squashed.message : Cause.pretty(exit.cause)
      })

      // Cross-hunk same-path validation: hunks are validated and applied
      // independently, and every hunk derives its content from the same disk
      // snapshot at validation time, so contradictory combinations
      // (add+delete, delete+add) or repeated same-path hunks silently clobber
      // each other. Fail any path touched by more than one hunk — a move
      // hunk legitimately touches both endpoints, so a single hunk's own
      // source→dest pair is exempt.
      const conflicts = new Map<number, string>()
      {
        const touchpoints = new Map<string, number[]>()
        for (const [index, hunk] of hunks.entries()) {
          const targets = new Set([path.resolve(instance.directory, hunk.path)])
          // Moves are update hunks with move_path — the hunk legitimately
          // touches both endpoints (and a self-move collapses to one target).
          if (hunk.type === "update" && hunk.move_path) targets.add(path.resolve(instance.directory, hunk.move_path))
          for (const target of targets) {
            const list = touchpoints.get(target) ?? []
            list.push(index)
            touchpoints.set(target, list)
          }
        }
        for (const [target, indices] of touchpoints) {
          if (indices.length <= 1) continue
          const error = `Patch touches ${path.relative(
            instance.directory,
            target,
          )} in ${indices.length} hunks (${indices
            .map((index) => hunks[index].type)
            .join(", ")}); contradictory or repeated same-path hunks clobber each other — split them into separate patches`
          for (const index of indices) conflicts.set(index, error)
        }
      }

      // Validate file paths and check permissions
      const fileChanges: Array<{
        filePath: string
        oldContent: string
        newContent: string
        type: "add" | "update" | "delete" | "move"
        movePath?: string
        diff: string
        additions: number
        deletions: number
        bom: boolean
        chunks?: Patch.UpdateFileChunk[]
      }> = []

      let totalDiff = ""

      const failedHunks: Array<{ path: string; error: string }> = []

      for (const [hunkIndex, hunk] of hunks.entries()) {
        const conflict = conflicts.get(hunkIndex)
        if (conflict) {
          failedHunks.push({
            path: hunk.path,
            error: conflict,
          })
          continue
        }
        const lexicalPath = path.resolve(instance.directory, hunk.path)
        const filePath = resolvePath(lexicalPath)
        // Only symlink escapes hard-fail; lexically external paths defer to
        // the external_directory ask inside the try below.
        const escapeError = symlinkEscapeError(lexicalPath, filePath, instance.directory, instance.worktree)
        if (escapeError) {
          failedHunks.push({
            path: hunk.path,
            error: escapeError,
          })
          continue
        }
        try {
          const mainAskError = yield* externalDirectoryError(filePath)
          if (mainAskError) {
            failedHunks.push({
              path: hunk.path,
              error: mainAskError,
            })
            continue
          }

          switch (hunk.type) {
            case "add": {
              const oldContent = ""
              const newContent =
                hunk.contents.length === 0 || hunk.contents.endsWith("\n") ? hunk.contents : `${hunk.contents}\n`
              const next = Bom.split(newContent)
              const diff = yield* safeTwoFilesPatch(filePath, oldContent, next.text)

              const { additions, deletions } = yield* countDiffLines(filePath, oldContent, next.text)

              fileChanges.push({
                filePath,
                oldContent,
                newContent: next.text,
                type: "add",
                diff,
                additions,
                deletions,
                bom: next.bom,
              })

              totalDiff += diff + "\n"
              break
            }

            case "update": {
              // Check if file exists for update
              const stats = yield* afs.stat(filePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
              if (!stats || stats.type === "Directory") {
                failedHunks.push({
                  path: hunk.path,
                  error: `Failed to read file to update: ${filePath} (not found or directory)`,
                })
                break
              }

              const source = yield* Bom.readFile(afs, filePath).pipe(
                Effect.catch((error) => {
                  failedHunks.push({
                    path: hunk.path,
                    error: `Failed to read file to update: ${error instanceof Error ? error.message : String(error)}`,
                  })
                  return Effect.succeed(undefined)
                }),
              )
              if (!source) break
              const oldContent = source.text
              let newContent = oldContent
              let bom = source.bom

              // Apply the update chunks to get new content
              try {
                const fileUpdate = Patch.deriveNewContentsFromChunks(filePath, hunk.chunks, source)
                newContent = fileUpdate.content
                bom = fileUpdate.bom
              } catch (error) {
                failedHunks.push({
                  path: hunk.path,
                  error: `Failed to derive contents from chunks: ${error instanceof Error ? error.message : String(error)}`,
                })
                break
              }

              const diff = yield* safeTwoFilesPatch(filePath, oldContent, newContent)

              const { additions, deletions } = yield* countDiffLines(filePath, oldContent, newContent)

              const lexicalMovePath = hunk.move_path ? path.resolve(instance.directory, hunk.move_path) : undefined
              const movePath = lexicalMovePath ? resolvePath(lexicalMovePath) : undefined
              if (movePath && lexicalMovePath) {
                // A move whose destination resolves to the source path would write the
                // new content and then delete that same file, destroying it entirely.
                if (movePath === filePath) {
                  failedHunks.push({
                    path: hunk.path,
                    error: `Move destination is the same as the source file: ${filePath}`,
                  })
                  break
                }
                const moveError = symlinkEscapeError(
                  lexicalMovePath,
                  movePath,
                  instance.directory,
                  instance.worktree,
                )
                if (moveError) {
                  failedHunks.push({
                    path: hunk.path,
                    error: moveError,
                  })
                  break
                }
                const moveAskError = yield* externalDirectoryError(movePath)
                if (moveAskError) {
                  failedHunks.push({
                    path: hunk.path,
                    error: moveAskError,
                  })
                  break
                }
                // Refuse to silently overwrite an existing destination unless the
                // patch explicitly uses *** Force Move to:. Without this gate, an
                // LLM hallucinating a move target can destroy user data.
                const destStats = yield* afs.stat(movePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
                if (destStats && !hunk.force) {
                  failedHunks.push({
                    path: hunk.path,
                    error: `Move destination exists: ${movePath}. Use *** Force Move to: to overwrite.`,
                  })
                  break
                }
              }

              fileChanges.push({
                filePath,
                oldContent,
                newContent,
                type: hunk.move_path ? "move" : "update",
                movePath,
                diff,
                additions,
                deletions,
                bom,
                chunks: hunk.chunks,
              })

              totalDiff += diff + "\n"
              break
            }

            case "delete": {
              const source = yield* Bom.readFile(afs, filePath).pipe(
                Effect.catch((error) => {
                  failedHunks.push({
                    path: hunk.path,
                    error: `Failed to read file to delete: ${error instanceof Error ? error.message : String(error)}`,
                  })
                  return Effect.succeed(undefined)
                }),
              )
              if (!source) break
              const contentToDelete = source.text
              const deleteDiff = yield* safeTwoFilesPatch(filePath, contentToDelete, "")

              const deletions = contentToDelete.split("\n").length

              fileChanges.push({
                filePath,
                oldContent: contentToDelete,
                newContent: "",
                type: "delete",
                diff: deleteDiff,
                additions: 0,
                deletions,
                bom: source.bom,
              })

              totalDiff += deleteDiff + "\n"
              break
            }
          }
        } catch (error) {
          failedHunks.push({
            path: hunk.path,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // Build per-file metadata for UI rendering (used for both permission and result)
      const files = fileChanges.map((change) => ({
        filePath: change.filePath,
        relativePath: path.relative(instance.worktree, change.movePath ?? change.filePath).replaceAll("\\", "/"),
        type: change.type,
        patch: change.diff,
        additions: change.additions,
        deletions: change.deletions,
        movePath: change.movePath,
      }))

      if (fileChanges.length === 0) {
        const reason = failedHunks.map((h) => `- ${h.path}: ${h.error}`).join("\n")
        return {
          title: "Patch failed",
          metadata: {
            diff: "",
            files: [],
            diagnostics: {},
            failedHunks,
          },
          output: reason ? `Failed to apply patch:\n${reason}` : "Failed to apply patch: no changes applied.",
        }
      }

      // Check permissions if needed. Evaluate BOTH endpoints of a move: the
      // destination is the path actually written, so edit deny rules must
      // cover it too — a rule like `secrets/*: deny` is otherwise bypassed by
      // moving a permitted source file into secrets/. `always` now carries the
      // actual paths so an "always allow" reply does not persist a blanket `*`
      // edit rule.
      const relativePaths = Array.from(
        new Set(
          fileChanges.flatMap((change) =>
            [change.filePath, ...(change.movePath ? [change.movePath] : [])].map((endpoint) =>
              path.relative(instance.worktree, endpoint).replaceAll("\\", "/"),
            ),
          ),
        ),
      )
      yield* ctx.ask({
        permission: "edit",
        patterns: relativePaths,
        always: relativePaths,
        metadata: {
          filepath: relativePaths.join(", "),
          diff: totalDiff,
          files,
        },
      })

      // Apply the changes. Read + derive + write all happen inside the lock so
      // two concurrent calls cannot both read stale content and clobber each
      // other. Moves serialize both endpoints (ordered by withLocks).
      const updates: Array<{ file: string; event: "add" | "change" | "unlink" }> = []

      for (const change of fileChanges) {
        const edited = change.type === "delete" ? undefined : (change.movePath ?? change.filePath)
        const lockKeys = change.movePath ? [change.filePath, change.movePath] : [change.filePath]
        yield* withLocks(
          lockKeys,
          Effect.gen(function* () {
            // Re-read under the lock: content read while building the patch may
            // be stale by write time. Re-derive from the original chunks against
            // the freshest content so a concurrent edit is not silently lost.
            let content = change.newContent
            let bom = change.bom
            if (change.type === "update" || change.type === "move") {
              const fresh = yield* Bom.readFile(afs, change.filePath).pipe(
                Effect.catch(() => Effect.succeed(undefined)),
              )
              if (!fresh) {
                failedHunks.push({
                  path: change.filePath,
                  error: `Failed to re-read file before writing: ${change.filePath}`,
                })
                return
              }
              if (change.chunks) {
                try {
                  const derived = Patch.deriveNewContentsFromChunks(change.filePath, change.chunks, fresh)
                  content = derived.content
                  bom = derived.bom
                } catch (error) {
                  failedHunks.push({
                    path: change.filePath,
                    error: `Failed to re-apply patch under lock: ${error instanceof Error ? error.message : String(error)}`,
                  })
                  return
                }
              }
            }

            switch (change.type) {
              case "add":
                // Create parent directories (recursive: true is safe on existing/root dirs)

                yield* afs.writeWithDirs(change.filePath, Bom.join(content, bom))
                updates.push({ file: change.filePath, event: "add" })
                break

              case "update":
                yield* afs.writeWithDirs(change.filePath, Bom.join(content, bom))
                updates.push({ file: change.filePath, event: "change" })
                break

              case "move":
                if (change.movePath) {
                  // Create parent directories (recursive: true is safe on existing/root dirs)

                  yield* afs.writeWithDirs(change.movePath, Bom.join(content, bom))
                  yield* afs.remove(change.filePath)
                  updates.push({ file: change.filePath, event: "unlink" })
                  updates.push({ file: change.movePath, event: "add" })
                }
                break

              case "delete":
                yield* afs.remove(change.filePath)
                updates.push({ file: change.filePath, event: "unlink" })
                break
            }

            if (edited) {
              if (yield* format.file(edited)) {
                yield* Bom.syncFile(afs, edited, bom)
              }
              yield* bus.publish(File.Event.Edited, { file: edited })
            }
          }),
        )
      }

      // Publish file change events
      for (const update of updates) {
        yield* bus.publish(FileWatcher.Event.Updated, update)
      }

      // Notify LSP of file changes and collect diagnostics
      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        yield* lsp.touchFile(target, "document")
      }
      const diagnostics = yield* lsp.diagnostics()

      // Autoclose completed todos based on applied diff hunks
      yield* todo.autoclose(ctx.sessionID, fileChanges)

      // Generate output summary
      const summaryLines = fileChanges.map((change) => {
        if (change.type === "add") {
          return `A ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        if (change.type === "delete") {
          return `D ${path.relative(instance.worktree, change.filePath).replaceAll("\\", "/")}`
        }
        const target = change.movePath ?? change.filePath
        return `M ${path.relative(instance.worktree, target).replaceAll("\\", "/")}`
      })
      let output = `Success. Updated the following files:\n${summaryLines.join("\n")}`

      if (failedHunks.length > 0) {
        output +=
          `\n\nWarning: The following hunks failed to apply and were skipped:\n` +
          failedHunks.map((h) => `- ${h.path}: ${h.error}`).join("\n")
      }

      for (const change of fileChanges) {
        if (change.type === "delete") continue
        const target = change.movePath ?? change.filePath
        const block = LSP.Diagnostic.report(target, diagnostics[AppFileSystem.normalizePath(target)] ?? [])
        if (!block) continue
        const rel = path.relative(instance.worktree, target).replaceAll("\\", "/")
        output += `\n\nLSP errors detected in ${rel}, please fix:\n${block}`
      }

      const touchedFiles = fileChanges
        .filter((change) => change.type !== "delete")
        .map((change) => AppFileSystem.normalizePath(change.movePath ?? change.filePath))

      return {
        title: output,
        metadata: {
          diff: totalDiff,
          files,
          diagnostics: LSP.Diagnostic.forFiles(diagnostics, touchedFiles),
          failedHunks,
        },
        output,
      }
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
