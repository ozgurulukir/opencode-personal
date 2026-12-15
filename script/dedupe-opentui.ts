#!/usr/bin/env bun
import { mkdir, readdir, readlink, symlink, unlink, stat } from "node:fs/promises"
import path from "node:path"

// Bun may resolve duplicate @opentui instances for workspace packages. Redirect
// package-local @opentui symlinks back through the root hoisted copies so
// TypeScript sees one instance.
const root = path.resolve(import.meta.dirname, "..")
const rootDir = path.join(root, "node_modules", "@opentui")

const packages = ["core", "keymap", "solid"]

async function relink(target: string, linkPath: string) {
  try {
    const current = await readlink(linkPath)
    const resolvedCurrent = path.resolve(path.dirname(linkPath), current)
    if (resolvedCurrent === path.resolve(target)) return
    await unlink(linkPath)
  } catch (error) {
    // Leave real directories/files untouched. Only a missing link may be
    // replaced; this script must never remove an installed package tree.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return
  }

  await mkdir(path.dirname(linkPath), { recursive: true })
  await symlink(path.relative(path.dirname(linkPath), target), linkPath)
}

// Find all package subdirectories under packages/ that contain node_modules/@opentui
const packagesBase = path.join(root, "packages")
const targetDirs: string[] = []
try {
  const dirs = await readdir(packagesBase)
  for (const dir of dirs) {
    const p = path.join(packagesBase, dir, "node_modules", "@opentui")
    try {
      const s = await stat(p)
      if (s.isDirectory()) {
        targetDirs.push(p)
      }
    } catch {}
  }
} catch {}

for (const targetDir of targetDirs) {
  for (const pkg of packages) {
    const rootLink = path.join(rootDir, pkg)
    const packageLink = path.join(targetDir, pkg)
    await relink(rootLink, packageLink).catch((error) => {
      console.warn(`[dedupe-opentui] could not dedupe ${pkg} in ${targetDir}:`, error)
    })
  }
}

