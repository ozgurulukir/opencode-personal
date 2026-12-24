import path from "path"
import { open, lstat, readdir, readlink } from "fs/promises"
import { inflateRawSync } from "node:zlib"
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

type SymlinkEntry = {
  name: string
  target: string
}

type UnsafeZipEntry =
  | { entry: string; kind: "symlink"; target: string }
  | { entry: string; kind: "type" }

// A symlink target is a short path; anything larger is not a legitimate link.
const MAX_SYMLINK_BYTES = 1024 * 1024

// Symlink names/targets must be valid UTF-8. When zip flag bit 11 (UTF-8) is
// unset the bytes are CP437, and a lossy UTF-8 decode could hide separators or
// `..` components from the validator while the extractor reads different
// bytes. Strict decode fails closed for symlink entries only; normal entries
// keep the existing lossy decode.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true })

function decodeStrictUtf8(bytes: Buffer): string | undefined {
  try {
    return strictUtf8.decode(bytes)
  } catch {
    return undefined
  }
}

function normalizeEntryName(entry: string): string {
  // Canonicalize separators and drop empty/dot components: `./link`,
  // `a//link`, and `a/./link` name the same extracted paths as `link` and
  // `a/link` and must share map keys and prefix stacks with them (an
  // unfiltered stack would let a `.` component absorb a `..` and hide an
  // escape). Matching is also lowercased so a chain cannot slip through
  // differently-cased spellings on case-insensitive filesystems. Entry
  // names containing `..` are already rejected by isSafeZipEntry; dropping
  // them here too keeps this helper safe if it is ever reused standalone.
  return entry
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part !== "" && part !== "." && part !== "..")
    .join("/")
    .toLowerCase()
}

/**
 * Finds the first symlink entry whose target cannot stay inside the
 * destination. A target is unsafe when it resolves (lexically, from the
 * directory containing the link) above the destination root, is absolute and
 * outside the destination, or traverses another symlink entry. The traversal
 * rule closes chain escapes that per-entry lexical checks miss, e.g.
 * `a -> sub/link` where `sub/link -> ..` and a later `../../outside` climbs
 * out through the redirected prefix. Rejecting those chains outright is
 * fail-closed: legitimate in-tree links (node_modules `.bin` style) point at
 * plain files or directories and keep working.
 */
function findUnsafeSymlink(
  symlinks: SymlinkEntry[],
  destDir: string,
  existing: readonly SymlinkEntry[] = [],
): SymlinkEntry | undefined {
  // Pre-existing destination symlinks join the map (archive entries win on a
  // name clash, since the extractor overwrites) so a symlink stored under, or
  // resolving through, an existing link is rejected like an archive-carried
  // chain. Existing links the archive never touches do not block extraction.
  const links = new Map(
    [...existing, ...symlinks].map((link) => [normalizeEntryName(link.name), link.target]),
  )
  const destParts = path
    .resolve(destDir)
    .split(/[\\/]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase())
  const hasDestPrefix = (stack: string[]) =>
    stack.length >= destParts.length && destParts.every((part, i) => stack[i] === part)
  for (const link of symlinks) {
    const name = normalizeEntryName(link.name)
    const target = link.target
    if (target.length === 0 || target.includes("\0")) return link
    // A link stored underneath another link extracts through wherever the
    // outer link points, which this entry's own target cannot account for.
    const parts = name.split("/").filter((part) => part.length > 0)
    for (let i = 1; i < parts.length; i++) {
      if (links.has(parts.slice(0, i).join("/"))) return link
    }
    if (/^[a-zA-Z]:/.test(target)) return link
    if (target.startsWith("/") || target.startsWith("\\")) {
      // Walk from the filesystem root without pre-collapsing `..`: a `..`
      // after a symlinked component climbs out of wherever that component
      // points, which lexical normalization (e.g. path.resolve) would
      // hide. Push-and-check at every step catches traversals of other
      // symlink entries; the final stack must land inside the destination.
      const stack: string[] = []
      for (const part of target.split(/[\\/]+/)) {
        if (part === "" || part === ".") continue
        if (part === "..") {
          stack.pop()
          continue
        }
        stack.push(part.toLowerCase())
        if (stack.length > destParts.length && hasDestPrefix(stack) && links.has(stack.slice(destParts.length).join("/")))
          return link
      }
      if (!hasDestPrefix(stack)) return link
      continue
    }
    const stack = parts.slice(0, -1)
    for (const part of target.split(/[\\/]+/)) {
      if (part === "" || part === ".") continue
      if (part === "..") {
        if (stack.length === 0) return link
        stack.pop()
        continue
      }
      stack.push(part.toLowerCase())
      if (links.has(stack.join("/"))) return link
    }
  }
  return undefined
}

// Bounds for scanning a shared, non-empty destination for pre-existing
// symlinks: links live at the paths entries write to, so a bounded walk
// (depth/entry caps) suffices without traversing an arbitrary tree.
const MAX_DEST_SCAN_DEPTH = 8
const MAX_DEST_SCAN_ENTRIES = 10000

async function collectExistingSymlinks(dir: string): Promise<SymlinkEntry[]> {
  const found: SymlinkEntry[] = []
  const walk = async (current: string, relPrefix: string, depth: number): Promise<void> => {
    if (found.length >= MAX_DEST_SCAN_ENTRIES) return
    let names: string[]
    try {
      names = await readdir(current)
    } catch {
      return
    }
    for (const entryName of names) {
      if (found.length >= MAX_DEST_SCAN_ENTRIES) return
      const full = path.join(current, entryName)
      const rel = relPrefix ? `${relPrefix}/${entryName}` : entryName
      let stats
      try {
        stats = await lstat(full)
      } catch {
        continue
      }
      if (stats.isSymbolicLink()) {
        let target = ""
        try {
          target = await readlink(full)
        } catch {
          target = ""
        }
        found.push({ name: rel, target })
      } else if (stats.isDirectory() && depth < MAX_DEST_SCAN_DEPTH) {
        await walk(full, rel, depth + 1)
      }
    }
  }
  // destDir itself being a symlink is the caller's choice (e.g. a symlinked
  // bin dir); only links *inside* it redirect extracted entries.
  await walk(dir, "", 0)
  return found
}

async function readExact(handle: Awaited<ReturnType<typeof open>>, position: number, length: number) {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset)
    if (bytesRead === 0) throw new Error("unexpected end of zip archive")
    offset += bytesRead
  }
  return buffer
}

/**
 * Reads the central directory and returns the first entry that must not be
 * extracted: a symlink resolving outside the destination, or a non-regular
 * Unix file type (device, fifo, socket) that extractors may materialize
 * specially. Parsing the central directory directly keeps this check
 * independent of the platform extractor (`unzip` restores symlinks on Unix;
 * `Expand-Archive` does not create them, but rejecting escaping links there
 * too costs nothing).
 */
async function findUnsafeZipEntry(zipPath: string, destDir: string): Promise<UnsafeZipEntry | undefined> {
  const invalid = () =>
    new Error(
      `Cannot extract ${zipPath} because it is not a valid zip archive. ` +
        `To fix, download the archive from a trusted source.`,
    )
  const handle = await open(zipPath, "r")
  try {
    const { size } = await handle.stat()
    if (size < 22) throw invalid()
    const tailLength = Math.min(size, 22 + 65_535)
    const tail = await readExact(handle, size - tailLength, tailLength)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocd = i
        break
      }
    }
    if (eocd === -1) throw invalid()
    const eocdPosition = size - tailLength + eocd
    let count = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)
    let cdEnd = eocdPosition
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      if (eocdPosition < 20) throw invalid()
      const locator = await readExact(handle, eocdPosition - 20, 20)
      if (locator.readUInt32LE(0) !== 0x07064b50) throw invalid()
      const recordOffset = Number(locator.readBigUInt64LE(8))
      const record = await readExact(handle, recordOffset, 56)
      if (record.readUInt32LE(0) !== 0x06064b50) throw invalid()
      count = Number(record.readBigUInt64LE(32))
      cdSize = Number(record.readBigUInt64LE(40))
      cdOffset = Number(record.readBigUInt64LE(48))
      cdEnd = recordOffset
    }
    // Self-extracting archives prepend a stub, shifting every stored offset.
    // Best-effort only: POSIX `unzip -Z1` already rejects prefixed archives
    // before this runs, and zip64 locator offsets are read before the delta
    // is known, so prefixed zip64 archives fail closed as invalid.
    const delta = cdEnd - cdSize - cdOffset
    if (delta < 0 || cdOffset + delta + cdSize > size) throw invalid()
    const directory = await readExact(handle, cdOffset + delta, cdSize)

    const symlinks: SymlinkEntry[] = []
    const entryNames: string[] = []
    let offset = 0
    for (let index = 0; index < count; index++) {
      if (offset + 46 > directory.length || directory.readUInt32LE(offset) !== 0x02014b50) throw invalid()
      const flags = directory.readUInt16LE(offset + 8)
      const method = directory.readUInt16LE(offset + 10)
      const crc = directory.readUInt32LE(offset + 16)
      let compressedSize = directory.readUInt32LE(offset + 20)
      let uncompressedSize = directory.readUInt32LE(offset + 24)
      let localOffset = directory.readUInt32LE(offset + 42)
      const externalAttrs = directory.readUInt32LE(offset + 38)
      const nameLength = directory.readUInt16LE(offset + 28)
      const extraLength = directory.readUInt16LE(offset + 30)
      const commentLength = directory.readUInt16LE(offset + 32)
      const nameBytes = directory.subarray(offset + 46, offset + 46 + nameLength)
      const name = nameBytes.toString("utf8")
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
        // Zip64 extra field (tag 0x0001) carries the real values in field order.
        // A second zip64 extra would make validators and extractors disagree
        // on which values win, so reject duplicates outright.
        let extra = offset + 46 + nameLength
        const extraEnd = extra + extraLength
        let seenZip64 = false
        while (extra + 4 <= extraEnd) {
          const tag = directory.readUInt16LE(extra)
          const dataLength = directory.readUInt16LE(extra + 2)
          if (tag === 0x0001) {
            if (seenZip64) throw invalid()
            seenZip64 = true
            let p = extra + 4
            if (uncompressedSize === 0xffffffff) {
              if (p + 8 > extraEnd) throw invalid()
              uncompressedSize = Number(directory.readBigUInt64LE(p))
              p += 8
            }
            if (compressedSize === 0xffffffff) {
              if (p + 8 > extraEnd) throw invalid()
              compressedSize = Number(directory.readBigUInt64LE(p))
              p += 8
            }
            if (localOffset === 0xffffffff) {
              if (p + 8 > extraEnd) throw invalid()
              localOffset = Number(directory.readBigUInt64LE(p))
            }
          }
          extra += 4 + dataLength
        }
      }
      offset += 46 + nameLength + extraLength + commentLength

      entryNames.push(name)
      const fileType = (externalAttrs >>> 16) & 0o170000
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000 && fileType !== 0o120000) {
        return { entry: name, kind: "type" }
      }
      if (fileType !== 0o120000) continue
      if (decodeStrictUtf8(nameBytes) === undefined) return { entry: name, kind: "symlink", target: "" }
      if ((flags & 0x1) !== 0 || compressedSize > MAX_SYMLINK_BYTES) return { entry: name, kind: "symlink", target: "" }
      const local = await readExact(handle, localOffset + delta, 30).catch(() => {
        throw invalid()
      })
      if (local.readUInt32LE(0) !== 0x04034b50) throw invalid()
      // Extractors decode the entry using the local header, so a central
      // header that disagrees with it (method, encryption, name, sizes, or
      // CRC) would make this validator and the extractor read different
      // targets. Reject any mismatch instead of trying to guess which
      // header wins. With the data-descriptor flag (bit 3) the local
      // CRC/sizes are zero and the real values follow the data, so zero
      // local fields are exempt in that case only.
      const localNameLength = local.readUInt16LE(26)
      const localExtraLength = local.readUInt16LE(28)
      const localName = await readExact(handle, localOffset + delta + 30, localNameLength).catch(() => {
        throw invalid()
      })
      const localExtra = await readExact(handle, localOffset + delta + 30 + localNameLength, localExtraLength).catch(
        () => {
          throw invalid()
        },
      )
      let localCompressedSize = local.readUInt32LE(18)
      let localUncompressedSize = local.readUInt32LE(22)
      if (localCompressedSize === 0xffffffff || localUncompressedSize === 0xffffffff) {
        // Local zip64 extra (tag 0x0001) carries uncompressed then compressed
        // sizes for whichever fields hold the sentinel.
        let extra = 0
        let seenZip64 = false
        while (extra + 4 <= localExtra.length) {
          const tag = localExtra.readUInt16LE(extra)
          const dataLength = localExtra.readUInt16LE(extra + 2)
          if (tag === 0x0001) {
            if (seenZip64) throw invalid()
            seenZip64 = true
            let p = extra + 4
            if (localUncompressedSize === 0xffffffff) {
              if (p + 8 > localExtra.length) throw invalid()
              localUncompressedSize = Number(localExtra.readBigUInt64LE(p))
              p += 8
            }
            if (localCompressedSize === 0xffffffff) {
              if (p + 8 > localExtra.length) throw invalid()
              localCompressedSize = Number(localExtra.readBigUInt64LE(p))
            }
          }
          extra += 4 + dataLength
        }
      }
      const hasDescriptor = (flags & 0x8) !== 0
      const localCrc = local.readUInt32LE(14)
      const localMismatch =
        local.readUInt16LE(8) !== method ||
        (local.readUInt16LE(6) & 0x1) !== (flags & 0x1) ||
        localName.toString("utf8") !== name ||
        (localCrc !== crc && !(hasDescriptor && localCrc === 0)) ||
        (localCompressedSize !== compressedSize && !(hasDescriptor && localCompressedSize === 0)) ||
        (localUncompressedSize !== uncompressedSize && !(hasDescriptor && localUncompressedSize === 0))
      if (localMismatch) {
        return { entry: name, kind: "symlink", target: "" }
      }
      const dataStart = localOffset + delta + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
      const data = await readExact(handle, dataStart, compressedSize).catch(() => {
        throw invalid()
      })
      let targetBytes: Buffer
      if (method === 0) {
        targetBytes = data
      } else if (method === 8) {
        try {
          targetBytes = inflateRawSync(data, { maxOutputLength: MAX_SYMLINK_BYTES })
        } catch {
          return { entry: name, kind: "symlink", target: "" }
        }
      } else {
        return { entry: name, kind: "symlink", target: "" }
      }
      const target = decodeStrictUtf8(targetBytes)
      if (target === undefined) return { entry: name, kind: "symlink", target: "" }
      symlinks.push({ name, target })
    }
    // The EOCD entry count must account for the whole directory: extractors
    // that ignore the count would otherwise process trailing entries this
    // validator never inspected.
    if (offset !== directory.length) throw invalid()

    const existing = await collectExistingSymlinks(path.resolve(destDir))
    // An entry (symlink or not) extracted *through* a pre-existing destination
    // symlink lands wherever that link points, outside this archive's lexical
    // checks. Reject any entry whose path has an existing symlink as a prefix
    // (an entry exactly at that path overwrites the link itself, which is
    // safe and allowed).
    const existingLinks = new Map(existing.map((link) => [normalizeEntryName(link.name), link]))
    const symlinkNames = new Set(symlinks.map((link) => normalizeEntryName(link.name)))
    for (const entryName of entryNames) {
      const parts = normalizeEntryName(entryName).split("/").filter((part) => part.length > 0)
      for (let i = 1; i < parts.length; i++) {
        const prefix = parts.slice(0, i).join("/")
        if (existingLinks.has(prefix) && !symlinkNames.has(prefix))
          return { entry: entryName, kind: "symlink", target: existingLinks.get(prefix)?.target ?? "" }
      }
    }
    const unsafe = findUnsafeSymlink(symlinks, destDir, existing)
    if (unsafe) return { entry: unsafe.name, kind: "symlink", target: unsafe.target }
    return undefined
  } finally {
    await handle.close().catch(() => undefined)
  }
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
  const unsafeEntry = await findUnsafeZipEntry(zipPath, destDir)
  if (unsafeEntry?.kind === "symlink") {
    throw new Error(
      `Cannot extract ${zipPath} because it contains an unsafe symlink entry "${unsafeEntry.entry}" -> "${unsafeEntry.target}". ` +
        `To fix, download the archive from a trusted source.`,
    )
  }
  if (unsafeEntry?.kind === "type") {
    throw new Error(
      `Cannot extract ${zipPath} because it contains an unsafe entry "${unsafeEntry.entry}" with an unsupported file type. ` +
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
