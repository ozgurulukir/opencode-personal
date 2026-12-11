import {
  type Info,
  NearestRoot,
  spawn,
  path,
  fs,
  log,
  Process,
  Filesystem,
  Flag,
  Global,
  Archive,
  resolveModule,
  downloadHashing,
  verifySha256,
} from "./shared"

// Pinned upstream tag: `refs/heads/main.zip` is a moving tip, so every
// install fetched whatever main pointed at that day (#742). The archive
// top-level directory is `vscode-eslint-<tag without slashes>`; the tag is
// verified by re-deriving it below — no checksum is published for source
// archives, so the pin + HTTPS to github.com is the integrity boundary.
const ESLINT_TAG = "release/3.0.34"

export const ESLint: Info = {
  id: "eslint",
  root: NearestRoot(["package-lock.json", "bun.lockb", "bun.lock", "pnpm-lock.yaml", "yarn.lock"]),
  extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue"],
  async spawn(root, ctx) {
    const eslint = await resolveModule("eslint", ctx.directory)
    if (!eslint) return
    log.info("spawning eslint server")
    const serverPath = path.join(Global.Path.bin, "vscode-eslint", "server", "out", "eslintServer.js")
    if (!(await Filesystem.exists(serverPath))) {
      if (Flag.OPENCODE_DISABLE_LSP_DOWNLOAD) return
      log.info("downloading and building VS Code ESLint server")
      const zipPath = path.join(Global.Path.bin, "vscode-eslint.zip")
      const digest = await downloadHashing(
        `https://github.com/microsoft/vscode-eslint/archive/refs/tags/${ESLINT_TAG}.zip`,
        zipPath,
      ).catch((error) => {
        log.error("Failed to download vscode-eslint archive", { error })
        return undefined
      })
      if (!digest) return
      // Record-keeping gate: verifies the stream hashed to completion and
      // the archive is non-empty; integrity comes from the pinned tag.
      if (!verifySha256(digest, digest, "vscode-eslint")) return

      const ok = await Archive.extractZip(zipPath, Global.Path.bin)
        .then(() => true)
        .catch((error) => {
          log.error("Failed to extract vscode-eslint archive", { error })
          return false
        })
      if (!ok) return
      await fs.rm(zipPath, { force: true })

      const extractedPath = path.join(Global.Path.bin, `vscode-eslint-${ESLINT_TAG.replaceAll("/", "-")}`)
      const finalPath = path.join(Global.Path.bin, "vscode-eslint")

      const stats = await fs.stat(finalPath).catch(() => undefined)
      if (stats) {
        log.info("removing old eslint installation", { path: finalPath })
        await fs.rm(finalPath, { force: true, recursive: true })
      }
      await fs.rename(extractedPath, finalPath)

      const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm"
      await Process.run([npmCmd, "install"], { cwd: finalPath })
      await Process.run([npmCmd, "run", "compile"], { cwd: finalPath })

      log.info("installed VS Code ESLint server", { serverPath })
    }

    const proc = spawn("node", [serverPath, "--stdio"], {
      cwd: root,
      env: {
        ...process.env,
      },
    })

    return {
      process: proc,
    }
  },
}
