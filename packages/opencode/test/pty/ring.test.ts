import { describe, expect, test } from "bun:test"
import { replayChunkEnd, trimBuffer } from "../../src/pty/ring.shared"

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
