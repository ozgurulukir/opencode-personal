// Symlink-safe path resolution and project-boundary checks shared by the
// file-mutating tools (write, edit, apply_patch). The containment predicate is
// realpath-aware: a symlink inside the project pointing outside (e.g.
// `project/link -> /etc`) must not pass the boundary, and a symlinked project
// root must not reject its own files.

import { AppFileSystem } from "@opencode-ai/core/filesystem"

/** Canonical real path, resolving the nearest existing ancestor for missing tails. */
export function resolvePath(filePath: string): string {
  return AppFileSystem.resolveNearestExisting(filePath)
}

export function projectContainmentError(filepath: string, directory: string): string | undefined {
  if (AppFileSystem.containsResolved(directory, filepath)) return undefined
  return `Path escapes project directory: ${filepath}`
}
