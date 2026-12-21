export * as ConfigPaths from "./paths"

import path from "path"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import * as Effect from "effect/Effect"
import { AppFileSystem } from "@opencode-ai/core/filesystem"

export const files = Effect.fn("ConfigPaths.projectFiles")(function* (
  name: string,
  directory: string,
  worktree?: string,
) {
  const afs = yield* AppFileSystem.Service
  return (yield* afs.up({
    targets: [`${name}.jsonc`, `${name}.json`, ...(name === "opencode" ? ["config.json"] : [])],
    start: directory,
    stop: worktree,
  })).toReversed()
})

export const directories = Effect.fn("ConfigPaths.directories")(function* (directory: string, worktree?: string) {
  const afs = yield* AppFileSystem.Service
  // Returned low-to-high precedence: every consumer merges in iteration
  // order with later sources winning, so project .opencode directories
  // (far to near) must come after the home-level tiers, and the explicit
  // OPENCODE_CONFIG_DIR override stays last (highest).
  const home = yield* afs.up({
    targets: [".opencode"],
    start: Global.Path.home,
    stop: Global.Path.home,
  })
  const project = !Flag.OPENCODE_DISABLE_PROJECT_CONFIG
    ? yield* afs.up({
        targets: [".opencode"],
        start: directory,
        stop: worktree,
      })
    : []
  const tiers = [
    Global.Path.config,
    ...home,
    ...project.toReversed(),
    ...(Flag.OPENCODE_CONFIG_DIR ? [Flag.OPENCODE_CONFIG_DIR] : []),
  ]
  // Dedupe keeping the LAST occurrence so a tier repeated later (e.g.
  // OPENCODE_CONFIG_DIR pointing at an already-listed directory) keeps its
  // higher-precedence slot instead of collapsing into the earlier one.
  return tiers.filter((dir, index) => tiers.lastIndexOf(dir) === index)
})

export function fileInDirectory(dir: string, name: string) {
  return [path.join(dir, `${name}.json`), path.join(dir, `${name}.jsonc`)]
}
