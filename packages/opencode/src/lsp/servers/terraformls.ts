import {
  type Info,
  NearestRoot,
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
  sha256SumsLookup,
} from "./shared"

export const TerraformLS: Info = {
  id: "terraform",
  extensions: [".tf", ".tfvars"],
  root: NearestRoot([".terraform.lock.hcl", "terraform.tfstate", "*.tf"]),
  async spawn(root) {
    let bin = which("terraform-ls")

    if (!bin) {
      if (Flag.OPENCODE_DISABLE_LSP_DOWNLOAD) return
      log.info("downloading terraform-ls from HashiCorp releases")

      const releaseResponse = await fetch("https://api.releases.hashicorp.com/v1/releases/terraform-ls/latest")
      if (!releaseResponse.ok) {
        log.error("Failed to fetch terraform-ls release info")
        return
      }

      const release = (await releaseResponse.json()) as {
        version?: string
        builds?: { arch?: string; os?: string; url?: string }[]
      }

      const platform = process.platform
      const arch = process.arch

      const tfArch = arch === "arm64" ? "arm64" : "amd64"
      const tfPlatform = platform === "win32" ? "windows" : platform

      const builds = release.builds ?? []
      const build = builds.find((b) => b.arch === tfArch && b.os === tfPlatform)
      if (!build?.url) {
        log.error(`Could not find build for ${tfPlatform}/${tfArch} terraform-ls release version ${release.version}`)
        return
      }

      // Verify against HashiCorp's published SHA256SUMS for this release
      // before extraction (#742); the sums file is fetched from the same
      // release base the build URL was taken from.
      const version = release.version
      if (!version || !/^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9.]+)?$/.test(version)) {
        log.error("terraform-ls release did not include a valid version", { version })
        return
      }
      const assetName = build.url.split("/").at(-1) ?? ""
      const sumsResponse = await fetch(
        `https://releases.hashicorp.com/terraform-ls/${version}/terraform-ls_${version}_SHA256SUMS`,
      ).catch(() => undefined)
      const sums = sumsResponse?.ok ? await sumsResponse.text().catch(() => "") : ""
      const expected = sha256SumsLookup(sums, assetName)

      const tempPath = path.join(Global.Path.bin, "terraform-ls.zip")
      const digest = await downloadHashing(build.url, tempPath).catch((error) => {
        log.error("Failed to download terraform-ls", { error })
        return undefined
      })
      if (!digest) return
      if (!verifySha256(digest, expected, "terraform-ls")) {
        await fs.rm(tempPath, { force: true })
        return
      }

      const ok = await Archive.extractZip(tempPath, Global.Path.bin)
        .then(() => true)
        .catch((error) => {
          log.error("Failed to extract terraform-ls archive", { error })
          return false
        })
      if (!ok) return
      await fs.rm(tempPath, { force: true })

      bin = path.join(Global.Path.bin, "terraform-ls" + (platform === "win32" ? ".exe" : ""))

      if (!(await Filesystem.exists(bin))) {
        log.error("Failed to extract terraform-ls binary")
        return
      }

      if (platform !== "win32") {
        await fs.chmod(bin, 0o755).catch(() => {})
      }

      log.info(`installed terraform-ls`, { bin })
    }

    return {
      process: spawn(bin, ["serve"], {
        cwd: root,
      }),
      initialization: {
        experimentalFeatures: {
          prefillRequiredFields: true,
          validateOnSave: true,
        },
      },
    }
  },
}
