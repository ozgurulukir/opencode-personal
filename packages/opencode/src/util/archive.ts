import path from "path"
import * as Process from "./process"

/**
 * Whether extracting a zip entry can only land inside the destination
 * directory. Both `/` and `\` count as separators: a crafted name can mix them
 * and different extractors normalize them differently per platform.
 */
export function isSafeZipEntry(entry: string): boolean {
  const normalized = entry.replaceAll("\\", "/")
  if (normalized.length === 0) return false
  if (normalized.startsWith("/")) return false
  if (/^[a-zA-Z]:/.test(normalized)) return false
  return !normalized.split("/").includes("..")
}

// `-Z1` / Entry.FullName print one raw name per line. A name containing a
// newline is split here, but that cannot hide a traversal: every line is
// validated independently and a `..` segment is rejected on whichever line it
// lands.
async function listZipEntries(zipPath: string): Promise<string[]> {
  if (process.platform === "win32") {
    const winZipPath = path.resolve(zipPath)
    const quote = (value: string) => value.replaceAll("'", "''")
    const cmd =
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      `$zip = [System.IO.Compression.ZipFile]::OpenRead('${quote(winZipPath)}'); ` +
      "try { $zip.Entries | ForEach-Object { $_.FullName } } finally { $zip.Dispose() }"
    const out = await Process.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd])
    return out.stdout
      .toString()
      .split(/\r?\n/)
      .filter((entry) => entry.length > 0)
  }
  const out = await Process.run(["unzip", "-Z1", zipPath])
  return out.stdout
    .toString()
    .split("\n")
    .filter((entry) => entry.length > 0)
}

export async function extractZip(zipPath: string, destDir: string) {
  // Defense-in-depth: Info-ZIP and Expand-Archive already strip `../` members,
  // but never rely on an extractor's defaults for untrusted upstream archives.
  const entries = await listZipEntries(zipPath)
  const unsafe = entries.find((entry) => !isSafeZipEntry(entry))
  if (unsafe !== undefined) {
    throw new Error(
      `Cannot extract ${zipPath} because it contains an unsafe entry "${unsafe}". ` +
        `To fix, download the archive from a trusted source.`,
    )
  }

  if (process.platform === "win32") {
    const winZipPath = path.resolve(zipPath)
    const winDestDir = path.resolve(destDir)
    // -LiteralPath (no wildcard interpretation) and doubled single quotes so a
    // `'` in a path cannot terminate the quoted literal and inject statements.
    // $global:ProgressPreference suppresses PowerShell's blue progress bar popup
    const quote = (value: string) => value.replaceAll("'", "''")
    const cmd = `$global:ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath '${quote(winZipPath)}' -DestinationPath '${quote(winDestDir)}' -Force`
    await Process.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd])
    return
  }

  await Process.run(["unzip", "-o", "-q", zipPath, "-d", destDir])
}

export * as Archive from "./archive"
