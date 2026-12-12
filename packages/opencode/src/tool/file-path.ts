// Symlink-safe path resolution and project-boundary checks shared by the
// file-mutating tools (write, edit, apply_patch). The containment predicate is
// realpath-aware: a symlink inside the project pointing outside (e.g.
// `project/link -> /etc`) must not pass the boundary, and a symlinked project
// root must not reject its own files.
//
// Boundary policy: a path that is lexically inside the project but resolves
// outside escaped through a symlink — deceptive, so it is hard-rejected. A
// path lexically outside the project is honestly external (e.g.
// `/tmp/opencode/commit-msg.txt` scratch files): it defers to the
// `external_directory` permission, so interactive approval or a config rule
// like `{ "permission": { "external_directory": { "/tmp/opencode/**": "allow" } } }`
// governs it instead of an unconditional failure. This matches read/grep/glob,
// which already route external paths through that permission.

import path from "path"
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
 * The containment error when `resolvedPath` escaped `directory` through a
 * symlink: `lexicalPath` (pre-resolution) is inside `directory`, but the
 * resolved path is not. Returns undefined for paths that are inside after
 * resolution and for paths already lexically outside — the latter are
 * honestly external and governed by the `external_directory` permission.
 */
export function symlinkEscapeError(lexicalPath: string, resolvedPath: string, directory: string): string | undefined {
  if (!AppFileSystem.contains(path.resolve(directory), path.resolve(lexicalPath))) return undefined
  return projectContainmentError(resolvedPath, directory)
}

/**
 * The shared validation trio of the file-mutating tools: resolve, hard-reject
 * symlink escapes, and ask for external-directory permission. Fails with the
 * containment error instead of returning it, so callers can `yield*`. Paths
 * lexically outside the project are not failed here — the external-directory
 * ask decides (config `allow`/`deny` or the interactive prompt).
 */
export const assertMutablePath = Effect.fn("Tool.assertMutablePath")(function* (
  ctx: Tool.Context,
  filePath: string,
  directory: string,
) {
  const resolved = resolvePath(filePath)
  const escapeError = symlinkEscapeError(filePath, resolved, directory)
  if (escapeError) {
    return yield* Effect.fail(new Error(escapeError))
  }
  yield* assertExternalDirectoryEffect(ctx, resolved)
  return resolved
})
