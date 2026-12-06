// Byte-identical diff plumbing shared by the file-mutating tools (edit, write,
// apply_patch): the wasm patch wrapper with its canonical error template, and
// the additions/deletions count loop. The tools' pipelines (lock span, ask
// placement, event batching, diagnostics strategy) deliberately stay per-tool —
// they are behavior pinned by each tool's test suite.

import { createTwoFilesPatch, diffLines } from "@opencode-ai/diff-wasm"
import { Effect } from "effect"
import { trimDiff } from "./edit.replacer"

/** createTwoFilesPatch + canonical failure + trimDiff. */
export const safeTwoFilesPatch = (
  filePath: string,
  oldText: string,
  newText: string,
): Effect.Effect<string, Error> =>
  Effect.map(
    Effect.tryPromise({
      try: async () => await createTwoFilesPatch(filePath, filePath, oldText, newText),
      catch: (error) =>
        new Error(
          `createTwoFilesPatch failed for ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        ),
    }),
    (patch) => trimDiff(patch),
  )

/** diffLines additions/deletions count. */
export const countDiffLines = (
  filePath: string,
  oldText: string,
  newText: string,
): Effect.Effect<{ additions: number; deletions: number }, Error> =>
  Effect.map(
    Effect.tryPromise({
      try: async () => await diffLines(oldText, newText),
      catch: (error) =>
        new Error(`diffLines failed for ${filePath}: ${error instanceof Error ? error.message : String(error)}`),
    }),
    (changes) => {
      let additions = 0
      let deletions = 0
      for (const change of changes) {
        if (change.added) additions += change.count || 0
        if (change.removed) deletions += change.count || 0
      }
      return { additions, deletions }
    },
  )
