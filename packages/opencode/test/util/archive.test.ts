import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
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

function storedZip(entries: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8")
    const data = Buffer.from(entry.data, "utf8")
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }

  const centralDirectory = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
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
})
