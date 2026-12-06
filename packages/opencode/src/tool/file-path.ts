// Symlink-safe path resolution and project-boundary checks shared by the
// file-mutating tools (write, edit, apply_patch). The containment predicate is
// realpath-aware: a symlink inside the project pointing outside (e.g.
// `project/link -> /etc`) must not pass the boundary, and a symlinked project
// root must not reject its own files.

import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Effect } from "effect"
import type * as Tool from "./tool"
import { assertExternalDirectoryEffect } from "./external-directory"

/** Canonical real path, resolving the nearest existing ancestor for missing tails. */
export function resolvePath(filePath: string): string {
  return AppFileSystem.resolveNearestExisting(filePath)
}

export function projectContainmentError(filepath: string, directory: string): string | undefined {
  if (AppFileSystem.containsResolved(directory, filepath)) return undefined
  return `Path escapes project directory: ${filepath}`
}

/**
 * The shared validation trio of the file-mutating tools: resolve, reject paths
 * escaping the project, and ask for external-directory permission. Fails with
 * the containment error instead of returning it, so callers can `yield*`.
 */
export const assertMutablePath = Effect.fn("Tool.assertMutablePath")(function* (
  ctx: Tool.Context,
  filePath: string,
  directory: string,
) {
  const resolved = resolvePath(filePath)
  const containmentError = projectContainmentError(resolved, directory)
  if (containmentError) {
    return yield* Effect.fail(new Error(containmentError))
  }
  yield* assertExternalDirectoryEffect(ctx, resolved)
  return resolved
})
