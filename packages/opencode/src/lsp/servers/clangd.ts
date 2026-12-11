import {
  type Info,
  NearestRoot,
  run,
  spawn,
  which,
  path,
  fs,
  log,
  Filesystem,
  Flag,
  Global,
  Archive,
  downloadHashing,
  verifySha256,
} from "./shared"

export const Clangd: Info = {
  id: "clangd",
  root: NearestRoot(["compile_commands.json", "compile_flags.txt", ".clangd"]),
  extensions: [".c", ".cpp", ".cc", ".cxx", ".c++", ".h", ".hpp", ".hh", ".hxx", ".h++"],
  async spawn(root) {
    const args = ["--background-index", "--clang-tidy"]
    const fromPath = which("clangd")
    if (fromPath) {
      return {
        process: spawn(fromPath, args, {
          cwd: root,
        }),
      }
    }

    const ext = process.platform === "win32" ? ".exe" : ""
    const direct = path.join(Global.Path.bin, "clangd" + ext)
    if (await Filesystem.exists(direct)) {
      return {
        process: spawn(direct, args, {
          cwd: root,
        }),
      }
    }

    const entries = await fs.readdir(Global.Path.bin, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!entry.name.startsWith("clangd_")) continue
      const candidate = path.join(Global.Path.bin, entry.name, "bin", "clangd" + ext)
      if (await Filesystem.exists(candidate)) {
        return {
          process: spawn(candidate, args, {
            cwd: root,
          }),
        }
      }
    }

    if (Flag.OPENCODE_DISABLE_LSP_DOWNLOAD) return
    log.info("downloading clangd from GitHub releases")

    const releaseResponse = await fetch("https://api.github.com/repos/clangd/clangd/releases/latest")
    if (!releaseResponse.ok) {
      log.error("Failed to fetch clangd release info")
      return
    }

    const release: {
      tag_name?: string
      assets?: { name?: string; browser_download_url?: string; digest?: string }[]
    } = await releaseResponse.json()

    const tag = release.tag_name
    if (!tag || !/^v?[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?$/.test(tag)) {
      log.error("clangd release did not include a valid tag name", { tag })
      return
    }
    const platform = process.platform
    const tokens: Record<string, string> = {
      darwin: "mac",
      linux: "linux",
      win32: "windows",
    }
    const token = tokens[platform]
    if (!token) {
      log.error(`Platform ${platform} is not supported by clangd auto-download`)
      return
    }

    const assets = release.assets ?? []
    const valid = (item: { name?: string; browser_download_url?: string; digest?: string }) => {
      if (!item.name) return false
      if (!item.browser_download_url) return false
      if (!item.name.includes(token)) return false
      return item.name.includes(tag)
    }

    const asset =
      assets.find((item) => valid(item) && item.name?.endsWith(".zip")) ??
      assets.find((item) => valid(item) && item.name?.endsWith(".tar.xz")) ??
      assets.find((item) => valid(item))
    if (!asset?.name || !asset.browser_download_url) {
      log.error("clangd could not match release asset", { tag, platform })
      return
    }

    const name = asset.name
    if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name) || name.includes("..")) {
      log.error("clangd encountered unsafe asset name", { name })
      return
    }
    // Construct the URL from the validated tag and name instead of trusting the
    // GitHub API's browser_download_url: both parts are allowlisted above, so
    // the download can only come from the clangd/clangd release CDN. The API
    // response is user-manipulable content for forked/mirrored repos.
    const downloadUrl = `https://github.com/clangd/clangd/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`

    const archive = path.join(Global.Path.bin, name)
    const digest = await downloadHashing(downloadUrl, archive).catch((error) => {
      log.error("Failed to download clangd", { error })
      return undefined
    })
    if (!digest) return
    // Verify against the digest GitHub publishes for the release asset before
    // extraction; a tampered/mirror-swapped archive never reaches the disk
    // as an executable (#742).
    const archiveStat = await fs.stat(archive).catch(() => undefined)
    if (
      !verifySha256(digest, asset.digest, "clangd") ||
      !archiveStat ||
      archiveStat.size === 0
    ) {
      await fs.rm(archive, { force: true })
      return
    }

    const zip = name.endsWith(".zip")
    const tar = name.endsWith(".tar.xz")
    if (!zip && !tar) {
      log.error("clangd encountered unsupported asset", { asset: name })
      return
    }

    if (zip) {
      const ok = await Archive.extractZip(archive, Global.Path.bin)
        .then(() => true)
        .catch((error) => {
          log.error("Failed to extract clangd archive", { error })
          return false
        })
      if (!ok) return
    }
    if (tar) {
      await run(["tar", "-xf", archive], { cwd: Global.Path.bin })
    }
    await fs.rm(archive, { force: true })

    const bin = path.join(Global.Path.bin, "clangd_" + tag, "bin", "clangd" + ext)
    if (!(await Filesystem.exists(bin))) {
      log.error("Failed to extract clangd binary")
      return
    }

    if (platform !== "win32") {
      await fs.chmod(bin, 0o755).catch(() => {})
    }

    await fs.unlink(path.join(Global.Path.bin, "clangd")).catch(() => {})
    await fs.symlink(bin, path.join(Global.Path.bin, "clangd")).catch(() => {})

    log.info(`installed clangd`, { bin })

    return {
      process: spawn(bin, args, {
        cwd: root,
      }),
    }
  },
}
