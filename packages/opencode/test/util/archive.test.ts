import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { deflateRawSync } from "node:zlib"
import { tmpdir } from "../fixture/fixture"
import { Archive } from "../../src/util/archive"

// Minimal stored (uncompressed) zip writer: enough to feed real `unzip` /
// Expand-Archive without pulling in a zip dependency.
const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

type ZipEntrySpec = {
  name: string | Buffer
  data: string | Buffer
  /** Unix mode including file type, e.g. 0o120777 for a symlink. */
  mode?: number
  method?: 0 | 8
  /** Store sizes as zip64 sentinels with a zip64 extra field. */
  zip64Entry?: boolean
  flags?: number
  /** Local-header compression method, overriding `method` (parser-differential tests). */
  localMethod?: number
  /** Raw bytes stored after the local header, overriding the `method` compression. */
  localData?: Buffer
  /** Local-header compressed size override (parser-differential tests). */
  localCompSize?: number
  /** Local-header uncompressed size override (parser-differential tests). */
  localUncompSize?: number
  /** Local-header CRC override (parser-differential tests). */
  localCrc?: number
}

function storedZip(entries: ZipEntrySpec[], options?: { zip64?: boolean; entryCount?: number }): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, "utf8")
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8")
    const data = entry.method === 8 ? deflateRawSync(raw) : raw
    const crc = crc32(raw)
    const method = entry.method ?? 0
    const zip64Extra = (withOffset: boolean) => {
      const extra = Buffer.alloc(4 + 16 + (withOffset ? 8 : 0))
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(extra.length - 4, 2)
      extra.writeBigUInt64LE(BigInt(raw.length), 4)
      extra.writeBigUInt64LE(BigInt(data.length), 12)
      if (withOffset) extra.writeBigUInt64LE(BigInt(offset), 20)
      return extra
    }

    const localExtra = entry.zip64Entry ? zip64Extra(false) : Buffer.alloc(0)
    const localBytes = entry.localData ?? data
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(entry.zip64Entry ? 45 : 20, 4) // version needed
    local.writeUInt16LE(entry.flags ?? 0, 6) // flags
    local.writeUInt16LE(entry.localMethod ?? method, 8)
    local.writeUInt32LE(entry.localCrc ?? crc, 14)
    local.writeUInt32LE(entry.localCompSize ?? (entry.zip64Entry ? 0xffffffff : data.length), 18)
    local.writeUInt32LE(entry.localUncompSize ?? (entry.zip64Entry ? 0xffffffff : raw.length), 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(localExtra.length, 28)

    const centralExtra = entry.zip64Entry ? zip64Extra(false) : Buffer.alloc(0)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(entry.mode === undefined ? 20 : (3 << 8) | 20, 4) // version made by (3 = Unix)
    central.writeUInt16LE(entry.zip64Entry ? 45 : 20, 6)
    central.writeUInt16LE(entry.flags ?? 0, 8) // flags
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.zip64Entry ? 0xffffffff : data.length, 20)
    central.writeUInt32LE(entry.zip64Entry ? 0xffffffff : raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(centralExtra.length, 30)
    central.writeUInt32LE(((entry.mode ?? 0) << 16) >>> 0, 38) // external attributes
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, localExtra, localBytes)
    centrals.push(central, name, centralExtra)
    offset += local.length + name.length + localExtra.length + localBytes.length
  }

  const centralDirectory = Buffer.concat(centrals)
  if (options?.zip64) {
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4) // size of record after this field
    record.writeUInt16LE(45, 12)
    record.writeUInt16LE(45, 14)
    record.writeBigUInt64LE(BigInt(entries.length), 32)
    record.writeBigUInt64LE(BigInt(centralDirectory.length), 40)
    record.writeBigUInt64LE(BigInt(offset), 48)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(offset + centralDirectory.length), 8)
    locator.writeUInt32LE(1, 16)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0xffff, 8)
    eocd.writeUInt16LE(0xffff, 10)
    eocd.writeUInt32LE(0xffffffff, 12)
    eocd.writeUInt32LE(0xffffffff, 16)
    return Buffer.concat([...locals, centralDirectory, record, locator, eocd])
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(options?.entryCount ?? entries.length, 8)
  eocd.writeUInt16LE(options?.entryCount ?? entries.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, eocd])
}

describe("Archive.extractZip", () => {
  test("isSafeZipEntry accepts relative entries and rejects escapes", () => {
    for (const entry of ["file.txt", "dir/file.txt", "dir/", "a/b/c.txt"]) {
      expect(Archive.isSafeZipEntry(entry)).toBe(true)
    }
    for (const entry of [
      "",
      "../evil.txt",
      "dir/../../evil.txt",
      "..\\evil.txt",
      "/abs/evil.txt",
      "C:\\evil.txt",
      "c:/evil.txt",
      "dir\\..\\..\\evil.txt",
    ]) {
      expect(Archive.isSafeZipEntry(entry)).toBe(false)
    }
  })

  test("extracts a normal archive", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "ok.zip")
    const dest = path.join(tmp.path, "out")
    await fs.writeFile(zip, storedZip([{ name: "dir/hello.txt", data: "hello world" }]))

    await Archive.extractZip(zip, dest)

    expect(await fs.readFile(path.join(dest, "dir/hello.txt"), "utf8")).toBe("hello world")
  })

  test("refuses a traversal entry before extracting anything", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "safe.txt", data: "safe" },
        { name: "../escape.txt", data: "escaped" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe entry "../escape.txt"')

    expect(await fs.readdir(dest)).toEqual([])
    await expect(fs.access(path.join(tmp.path, "escape.txt"))).rejects.toThrow()
  })

  test("refuses a symlink entry resolving outside the destination before extracting anything", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "link", data: "../escape", mode: 0o120777 },
        { name: "link/pwned.txt", data: "pwned" },
        { name: "real.txt", data: "real" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link" -> "../escape"')

    expect(await fs.readdir(dest)).toEqual([])
    await expect(fs.access(path.join(tmp.path, "escape", "pwned.txt"))).rejects.toThrow()
  })

  test("refuses an absolute symlink entry pointing outside the destination", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    const target = path.join(tmp.path, "outside")
    await fs.writeFile(
      zip,
      storedZip([
        { name: "link", data: target, mode: 0o120777 },
        { name: "real.txt", data: "real" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow("unsafe symlink entry")
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink chain that escapes through another symlink", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "sub/link1", data: "..", mode: 0o120777 },
        { name: "link2", data: "sub/link1/../../outside", mode: 0o120777 },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link2"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a deflated symlink entry resolving outside the destination", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "link", data: "../escape", mode: 0o120777, method: 8 },
        { name: "real.txt", data: "real" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link" -> "../escape"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a zip64 symlink entry resolving outside the destination", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip(
        [
          // Deflated, so compressed and uncompressed sizes differ and the
          // zip64 extra field order (uncompressed, then compressed) matters.
          { name: "link", data: "../escape", mode: 0o120777, method: 8, zip64Entry: true },
          { name: "real.txt", data: "real" },
        ],
        { zip64: true },
      ),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link" -> "../escape"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses non-regular unix entries such as fifos", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "pipe", data: "", mode: 0o010644 },
        { name: "real.txt", data: "real" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe entry "pipe" with an unsupported file type')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink entry whose name hides dot or empty components", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    for (const [name, target] of [
      ["./link", "../escape"],
      ["a//link", "../../escape"],
      ["a/./link", "../../escape"],
    ] as const) {
      await fs.writeFile(zip, storedZip([{ name, data: target, mode: 0o120777 }]))
      await expect(Archive.extractZip(zip, dest)).rejects.toThrow("unsafe symlink entry")
      expect(await fs.readdir(dest)).toEqual([])
    }
  })

  test("refuses a symlink chain spelled through empty components and different case", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "Sub//Link1", data: "..", mode: 0o120777 },
        { name: "link2", data: "sub/link1/../../outside", mode: 0o120777 },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link2"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses an absolute symlink that escapes through a symlinked component", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "deep/nested/x", data: "..", mode: 0o120777 },
        { name: "y", data: `${dest}/deep/nested/x/../../outside`, mode: 0o120777 },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "y"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink whose local header disagrees with the central directory", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        {
          name: "link",
          data: "../escape",
          mode: 0o120777,
          method: 0,
          localMethod: 8,
          localData: deflateRawSync(Buffer.from("../escape")),
        },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink whose local sizes disagree with the central directory", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    // Central directory claims a 1-byte in-tree target; the local header
    // (which unzip decodes from) claims the full escaping target.
    const escape = "a/../../escape"
    await fs.writeFile(
      zip,
      storedZip([
        {
          name: "link",
          data: "a",
          mode: 0o120777,
          localData: Buffer.from(escape),
          localCompSize: escape.length,
          localUncompSize: escape.length,
          localCrc: crc32(Buffer.from(escape)),
        },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink whose local CRC disagrees with the central directory", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        {
          name: "link",
          data: "../escape",
          mode: 0o120777,
          localCrc: crc32(Buffer.from("a/../../escape")),
        },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses an archive whose entry count hides central-directory entries", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip(
        [
          { name: "real.txt", data: "real" },
          { name: "link", data: "../escape", mode: 0o120777 },
        ],
        { entryCount: 1 },
      ),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow()
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a backslash symlink target escaping the destination", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(zip, storedZip([{ name: "link", data: "..\\escape", mode: 0o120777 }]))

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow("unsafe symlink entry")
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses an encrypted symlink entry", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(zip, storedZip([{ name: "link", data: "../escape", mode: 0o120777, flags: 0x1 }]))

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink stored underneath another symlink", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        { name: "dirlink", data: "sub", mode: 0o120777 },
        { name: "dirlink/inner", data: "../file.txt", mode: 0o120777 },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "dirlink/inner"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink entry traversing a pre-existing destination symlink", async () => {
    if (process.platform === "win32") return
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    const outside = path.join(tmp.path, "outside")
    await fs.mkdir(dest, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    // Pre-existing link in the shared destination pointing outside it.
    await fs.symlink(outside, path.join(dest, "shared"))
    await fs.writeFile(
      zip,
      storedZip([
        { name: "shared/newlink", data: "../escape", mode: 0o120777 },
        { name: "real.txt", data: "real" },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "shared/newlink"')
    expect(await fs.readdir(dest)).toEqual(["shared"])
    expect(await fs.readdir(outside)).toEqual([])
  })

  test("refuses a regular entry traversing a pre-existing destination symlink", async () => {
    if (process.platform === "win32") return
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    const outside = path.join(tmp.path, "outside")
    await fs.mkdir(dest, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.symlink(outside, path.join(dest, "shared"))
    await fs.writeFile(zip, storedZip([{ name: "shared/pwned.txt", data: "pwned" }]))

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "shared/pwned.txt"')
    expect(await fs.readdir(outside)).toEqual([])
  })

  test("still extracts into a destination that has unrelated in-tree symlinks", async () => {
    if (process.platform === "win32") return
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "ok.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(path.join(dest, "real.txt"), "real")
    await fs.symlink("real.txt", path.join(dest, "alias.txt"))
    await fs.writeFile(zip, storedZip([{ name: "new.txt", data: "new" }]))

    await Archive.extractZip(zip, dest)

    expect(await fs.readFile(path.join(dest, "new.txt"), "utf8")).toBe("new")
  })

  test("refuses a symlink entry whose name is not valid UTF-8", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    // 0xff is never valid UTF-8; without flag bit 11 a CP437 reading could
    // differ from the lossy decode the validator would otherwise see.
    await fs.writeFile(
      zip,
      storedZip([{ name: Buffer.from([0x6c, 0x69, 0x6e, 0x6b, 0xff]), data: "../escape", mode: 0o120777 }]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow("unsafe symlink entry")
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("refuses a symlink target that is not valid UTF-8", async () => {
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "evil.zip")
    const dest = path.join(tmp.path, "out")
    await fs.mkdir(dest, { recursive: true })
    await fs.writeFile(
      zip,
      storedZip([
        {
          name: "link",
          data: Buffer.concat([Buffer.from("../escap", "utf8"), Buffer.from([0xff])]),
          mode: 0o120777,
        },
      ]),
    )

    await expect(Archive.extractZip(zip, dest)).rejects.toThrow('unsafe symlink entry "link"')
    expect(await fs.readdir(dest)).toEqual([])
  })

  test("extracts legitimate in-tree symlinks", async () => {
    if (process.platform === "win32") return
    await using tmp = await tmpdir()
    const zip = path.join(tmp.path, "ok.zip")
    const dest = path.join(tmp.path, "out")
    await fs.writeFile(
      zip,
      storedZip([
        { name: "real.txt", data: "real content" },
        { name: ".bin/tool", data: "../real.txt", mode: 0o120777 },
        { name: "alias.txt", data: "real.txt", mode: 0o120777 },
      ]),
    )

    await Archive.extractZip(zip, dest)

    expect((await fs.lstat(path.join(dest, ".bin/tool"))).isSymbolicLink()).toBe(true)
    expect(await fs.readlink(path.join(dest, ".bin/tool"))).toBe("../real.txt")
    expect(await fs.readFile(path.join(dest, "alias.txt"), "utf8")).toBe("real content")
  })
})
