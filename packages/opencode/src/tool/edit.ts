import * as path from "path"
import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { LSP } from "@/lsp/lsp"
import DESCRIPTION from "./edit.txt"
import { File } from "../file"
import { FileWatcher } from "../file/watcher"
import { Bus } from "../bus"
import { Format } from "../format"
import { InstanceState } from "@/effect/instance-state"
import { Snapshot } from "@/snapshot"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import * as Bom from "@/util/bom"
import { replace } from "./edit.replacer"
import { Todo } from "../session/todo"
import { assertMutablePath } from "./file-path"
import { countDiffLines, safeTwoFilesPatch } from "./file-diff"
import { fileLocks } from "./lock"

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n")
}

function detectLineEnding(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

function convertToLineEnding(text: string, ending: "\n" | "\r\n"): string {
  if (ending === "\n") return text
  return text.replaceAll("\n", "\r\n")
}

export const Parameters = Schema.Struct({
  filePath: Schema.String.annotate({ description: "The absolute path or project-relative path to the file to modify" }),
  oldString: Schema.String.annotate({ description: "The text to replace" }),
  newString: Schema.String.annotate({
    description: "The text to replace it with (must be different from oldString)",
  }),
  replaceAll: Schema.optional(Schema.Boolean).annotate({
    description: "Replace all occurrences of oldString (default false)",
  }),
})

export const EditTool = Tool.define<
  typeof Parameters,
  { diagnostics: Record<string, any>; diff: string; filediff: Snapshot.FileDiff },
  LSP.Service | AppFileSystem.Service | Format.Service | Bus.Service | Todo.Service
>(
  "edit",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const afs = yield* AppFileSystem.Service
    const format = yield* Format.Service
    const bus = yield* Bus.Service
    const todo = yield* Todo.Service
    const editLocks = fileLocks // Shared registry: cross-tool serialization on the same path.
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          // Validation failures are typed (Effect.fail) rather than bare throws
          // so the error intent is explicit; Tool.wrap's orDie boundary still
          // funnels them into the tool-error stream part the model sees.
          if (!params.filePath) {
            return yield* Effect.fail(new Error("filePath is required"))
          }

          if (params.oldString === params.newString) {
            return yield* Effect.fail(new Error("No changes to apply: oldString and newString are identical."))
          }

          const instance = yield* InstanceState.context
          const filePath = path.isAbsolute(params.filePath)
            ? params.filePath
            : path.join(instance.directory, params.filePath)
          const resolvedFilePath = yield* assertMutablePath(ctx, filePath, instance.directory)

          let diff = ""
          let contentOld = ""
          let contentNew = ""
          yield* editLocks.withLock(
            resolvedFilePath,
            Effect.gen(function* () {
              if (params.oldString === "") {
                const existed = yield* afs.existsSafe(resolvedFilePath)
                const source = existed ? yield* Bom.readFile(afs, resolvedFilePath) : { bom: false, text: "" }
                const next = Bom.split(params.newString)
                const desiredBom = source.bom || next.bom
                contentOld = source.text
                contentNew = next.text
                diff = yield* safeTwoFilesPatch(resolvedFilePath, contentOld, contentNew)
                const relPath = path.relative(instance.worktree, resolvedFilePath)
                yield* ctx.ask({
                  permission: "edit",
                  patterns: [relPath],
                  always: [relPath],
                  metadata: {
                    filepath: resolvedFilePath,
                    diff,
                  },
                })
                yield* afs.writeWithDirs(resolvedFilePath, Bom.join(contentNew, desiredBom))
                if (yield* format.file(resolvedFilePath)) {
                  contentNew = yield* Bom.syncFile(afs, resolvedFilePath, desiredBom)
                }
                yield* bus.publish(File.Event.Edited, { file: resolvedFilePath })
                yield* bus.publish(FileWatcher.Event.Updated, {
                  file: resolvedFilePath,
                  event: existed ? "change" : "add",
                })
                yield* todo.autoclose(ctx.sessionID, [{ filePath: resolvedFilePath, diff }])
                return
              }

              const info = yield* afs.stat(resolvedFilePath).pipe(Effect.catch(() => Effect.succeed(undefined)))
              if (!info) return yield* Effect.fail(new Error(`File ${resolvedFilePath} not found`))
              if (info.type === "Directory")
                return yield* Effect.fail(new Error(`Path is a directory, not a file: ${resolvedFilePath}`))
              const source = yield* Bom.readFile(afs, resolvedFilePath)
              contentOld = source.text

              const ending = detectLineEnding(contentOld)
              const old = convertToLineEnding(normalizeLineEndings(params.oldString), ending)
              const replacement = convertToLineEnding(normalizeLineEndings(params.newString), ending)

              // replace() throws for "oldString not found" / "found multiple
              // matches" / "identical strings" — wrap so an LLM typo in
              // oldString surfaces as a clean failure (mirrors apply_patch.ts)
              // instead of relying on the throw.
              const replaced = yield* Effect.try({
                try: () => replace(contentOld, old, replacement, params.replaceAll),
                catch: (error) => (error instanceof Error ? error : new Error(String(error))),
              })
              const next = Bom.split(replaced)
              const desiredBom = source.bom || next.bom
              contentNew = next.text

              diff = yield* safeTwoFilesPatch(
                resolvedFilePath,
                normalizeLineEndings(contentOld),
                normalizeLineEndings(contentNew),
              )
              const relPath = path.relative(instance.worktree, resolvedFilePath)
              yield* ctx.ask({
                permission: "edit",
                patterns: [relPath],
                always: [relPath],
                metadata: {
                  filepath: resolvedFilePath,
                  diff,
                },
              })

              yield* afs.writeWithDirs(resolvedFilePath, Bom.join(contentNew, desiredBom))
              if (yield* format.file(resolvedFilePath)) {
                contentNew = yield* Bom.syncFile(afs, resolvedFilePath, desiredBom)
              }
              yield* bus.publish(File.Event.Edited, { file: resolvedFilePath })
              yield* bus.publish(FileWatcher.Event.Updated, {
                file: resolvedFilePath,
                event: "change",
              })
            }).pipe(Effect.orDie),
          )

          const { additions, deletions } = yield* countDiffLines(resolvedFilePath, contentOld, contentNew)
          const filediff: Snapshot.FileDiff = {
            file: resolvedFilePath,
            patch: diff,
            additions,
            deletions,
          }

          yield* ctx.metadata({
            metadata: {
              diff,
              filediff,
              diagnostics: {},
            },
          })

          yield* todo.autoclose(ctx.sessionID, [{ filePath: resolvedFilePath, diff }])

          let output = "Edit applied successfully."
          yield* lsp.touchFile(resolvedFilePath, "document")
          const diagnostics = yield* lsp.diagnostics()
          const normalizedFilePath = AppFileSystem.normalizePath(resolvedFilePath)
          const block = LSP.Diagnostic.report(resolvedFilePath, diagnostics[normalizedFilePath] ?? [])
          if (block) output += `\n\nLSP errors detected in this file, please fix:\n${block}`

          return {
            metadata: {
              diagnostics: LSP.Diagnostic.forFiles(diagnostics, [normalizedFilePath]),
              diff,
              filediff,
            },
            title: `${path.relative(instance.worktree, resolvedFilePath)}`,
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
