import { describe, expect, test } from "bun:test"
import { trimBuffer } from "../../src/pty/ring.shared"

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
})
