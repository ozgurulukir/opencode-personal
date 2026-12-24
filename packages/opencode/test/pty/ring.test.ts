import { describe, expect, test } from "bun:test"
import { Scrollback, replayChunkEnd, trimBuffer } from "../../src/pty/ring.shared"

describe("trimBuffer", () => {
  test("keeps the buffer unchanged under the limit", () => {
    const result = trimBuffer("abcd", 8)
    expect(result.buffer).toBe("abcd")
    expect(result.dropped).toBe(0)
  })

  test("trims BMP-only text at the exact code-unit boundary", () => {
    const result = trimBuffer("abcdef", 4)
    expect(result.buffer).toBe("cdef")
    expect(result.dropped).toBe(2)
  })

  test("keeps a surrogate pair intact when the cut lands before the pair", () => {
    // "a😀b" is 4 units (a, high, low, b). Trimming to 3 drops the leading
    // "a" and the kept range starts exactly on the high half.
    const result = trimBuffer("a😀b", 3)
    expect(result.buffer).toBe("😀b")
    expect(result.dropped).toBe(1)
    expect(result.buffer.codePointAt(0)).toBe(0x1f600)
  })

  test("drops the orphaned low surrogate when the cut splits a pair", () => {
    // "a😀bbb" is 6 units (a, high, low, b, b, b). A raw cut at excess=2
    // would leave the low half at the new start; the trim advances past it.
    const result = trimBuffer("a😀bbb", 4)
    expect(result.buffer).toBe("bbb")
    expect(result.dropped).toBe(3)
  })

  test("keeps a pair intact when the cut lands exactly on the pair start", () => {
    // "ab😀" is 4 units (a, b, high, low). Trimming to 2 leaves the whole
    // pair as the new start of the buffer.
    const result = trimBuffer("ab😀", 2)
    expect(result.buffer).toBe("😀")
    expect(result.dropped).toBe(2)
    expect(result.buffer.codePointAt(0)).toBe(0x1f600)
  })

  test("does not over-drop when the last dropped unit is an unpaired high", () => {
    // "\uD83Db" is 2 units (unpaired high, b). Trimming to 1 must keep "b"
    // rather than also dropping it just because a high half was dropped.
    const result = trimBuffer("\ud83db", 1)
    expect(result.buffer).toBe("b")
    expect(result.dropped).toBe(1)
  })
})

describe("replayChunkEnd", () => {
  test("uses the full size for BMP text", () => {
    expect(replayChunkEnd("abcdef", 0, 4)).toBe(4)
    expect(replayChunkEnd("abcdef", 2, 4)).toBe(6)
  })

  test("lets the final chunk run to the end of the string", () => {
    // Even when the last unit is a high surrogate: the end of the string is
    // pair-safe by construction, so no adjustment is needed.
    expect(replayChunkEnd("ab\ud83d", 0, 4)).toBe(3)
  })

  test("ends the chunk before a high surrogate at the boundary", () => {
    // "abc😀def" is 8 units (a, b, c, high, low, d, e, f). A raw cap at 4
    // would split the pair after the high half; the chunk ends one unit
    // earlier and the next chunk starts on the whole pair.
    const data = "abc\ud83d\ude00def"
    const first = replayChunkEnd(data, 0, 4)
    expect(first).toBe(3)
    expect(data.charCodeAt(first)).toBe(0xd83d)
    const second = replayChunkEnd(data, first, 4)
    expect(second).toBe(7)
  })

  test("never shrinks a chunk below one unit", () => {
    // A chunk that would consist solely of a high surrogate cannot shrink to
    // zero; it is sent alone rather than looping forever.
    expect(replayChunkEnd("\ud83db", 0, 1)).toBe(1)
  })
})

// Characterization of the existing incremental trim loop in pty/index.ts:
// trimming on every chunk is equivalent to a single trim of the full stream.
// The chunk deque must reproduce this exact result (including bufferCursor).
const oldLoop = (chunks: string[], limit: number) => {
  let buffer = ""
  let cursor = 0
  for (const chunk of chunks) {
    buffer += chunk
    const trim = trimBuffer(buffer, limit)
    if (trim.dropped) {
      buffer = trim.buffer
      cursor += trim.dropped
    }
  }
  return { buffer, cursor }
}

describe("incremental trim characterization", () => {
  const cases: Array<{ name: string; chunks: string[]; limit: number }> = [
    { name: "BMP chunks over limit", chunks: ["abcd", "efgh", "ijkl"], limit: 6 },
    { name: "empty chunks", chunks: ["", "abcd", "", "efgh", ""], limit: 4 },
    { name: "single chunk over limit", chunks: ["abcdefghij"], limit: 3 },
    { name: "surrogate pair split across chunks", chunks: ["ab\ud83d", "\ude00cd", "efgh"], limit: 5 },
    { name: "surrogate pair at trim boundary", chunks: ["\ud83d\ude00", "abcde"], limit: 5 },
    { name: "unpaired high surrogate dropped", chunks: ["\ud83d", "abcdef"], limit: 4 },
  ]

  for (const { name, chunks, limit } of cases) {
    test(name, () => {
      const incremental = oldLoop(chunks, limit)
      const single = trimBuffer(chunks.join(""), limit)
      expect(incremental.buffer).toBe(single.buffer)
      expect(incremental.cursor).toBe(single.dropped)
      expect(incremental.buffer.length).toBeLessThanOrEqual(limit)
    })
  }
})

describe("Scrollback", () => {
  const cases: Array<{ name: string; chunks: string[]; limit: number }> = [
    { name: "under limit", chunks: ["ab", "cd"], limit: 10 },
    { name: "BMP chunks over limit", chunks: ["abcd", "efgh", "ijkl"], limit: 6 },
    { name: "empty chunks", chunks: ["", "abcd", "", "efgh", ""], limit: 4 },
    { name: "single chunk over limit", chunks: ["abcdefghij"], limit: 3 },
    { name: "surrogate pair split across chunks", chunks: ["ab\ud83d", "\ude00cd", "efgh"], limit: 5 },
    { name: "surrogate pair at trim boundary", chunks: ["\ud83d\ude00", "abcde"], limit: 5 },
    { name: "unpaired high surrogate dropped", chunks: ["\ud83d", "abcdef"], limit: 4 },
    {
      name: "tiny chunks trigger compaction",
      chunks: Array.from({ length: 4000 }, (_, i) => String(i % 10)),
      limit: 20,
    },
  ]

  for (const { name, chunks, limit } of cases) {
    test(`matches trimBuffer loop for ${name}`, () => {
      const expected = oldLoop(chunks, limit)
      const scrollback = new Scrollback(limit)
      for (const chunk of chunks) scrollback.append(chunk)
      expect(scrollback.text).toBe(expected.buffer)
      expect(scrollback.dropped).toBe(expected.cursor)
      expect(scrollback.size).toBe(expected.buffer.length)
      expect(scrollback.size).toBeLessThanOrEqual(limit)
    })
  }

  test("slice uses absolute cursor coordinates", () => {
    const chunks = ["abcd", "efgh", "ijkl"]
    const limit = 8
    const expected = oldLoop(chunks, limit)
    const scrollback = new Scrollback(limit)
    for (const chunk of chunks) scrollback.append(chunk)
    expect(expected.cursor).toBe(4)
    expect(scrollback.slice(0)).toBe(expected.buffer)
    expect(scrollback.slice(expected.cursor - 1)).toBe(expected.buffer)
    expect(scrollback.slice(expected.cursor + 2)).toBe(expected.buffer.slice(2))
    expect(scrollback.slice(expected.cursor + expected.buffer.length)).toBe("")
  })

  test("interleaved replay reads do not change append semantics", () => {
    const chunks = ["abcd", "efgh", "ijkl", "mnop", "qrst"]
    const limit = 10
    const scrollback = new Scrollback(limit)
    for (const chunk of chunks) {
      scrollback.append(chunk)
      const expected = oldLoop(chunks.slice(0, chunks.indexOf(chunk) + 1), limit)
      expect(scrollback.text).toBe(expected.buffer)
      expect(scrollback.slice(0)).toBe(expected.buffer)
      expect(scrollback.dropped).toBe(expected.cursor)
    }
  })

  test("matches trimBuffer loop on randomized chunk streams", () => {
    const alphabet = ["a", "b", "\ud83d\ude00", "\ud83d", "\ude00", "\n", "\r"]
    let seed = 0x12345678
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    for (let trial = 0; trial < 200; trial++) {
      const limit = 1 + (next() % 40)
      const chunks: string[] = []
      for (let i = 0; i < 40; i++) {
        let chunk = ""
        const count = next() % 6
        for (let j = 0; j < count; j++) chunk += alphabet[next() % alphabet.length]
        chunks.push(chunk)
      }
      const expected = oldLoop(chunks, limit)
      const scrollback = new Scrollback(limit)
      for (const chunk of chunks) scrollback.append(chunk)
      expect(scrollback.text).toBe(expected.buffer)
      expect(scrollback.dropped).toBe(expected.cursor)
      expect(scrollback.size).toBeLessThanOrEqual(limit)
    }
  })
})
