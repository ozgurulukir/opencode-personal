const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff

// Trims the PTY scrollback buffer to `limit` UTF-16 code units. The trim point
// is code-unit-based and client cursors are code-unit-based too, so the only
// hazard is a cut between the halves of a surrogate pair, which would leave a
// lone low surrogate at the new buffer start (a replacement character on the
// next connect replay). Advancing past the orphaned low surrogate keeps both
// the buffer and the buffer cursor consistent.
export function trimBuffer(buffer: string, limit: number): { buffer: string; dropped: number } {
  if (buffer.length <= limit) return { buffer, dropped: 0 }
  let excess = buffer.length - limit
  // If the kept range would start on a low surrogate, its high half was just
  // dropped — advance past the orphan too. (An unpaired high in already
  // corrupt input is left alone; a valid string never contains one.)
  if (isLowSurrogate(buffer.charCodeAt(excess))) excess++
  return { buffer: buffer.slice(excess), dropped: excess }
}

// Returns the end offset (exclusive) of the next replay chunk starting at
// `start`, capped at `maxSize` code units (`maxSize` must be at least 1 —
// the sole call site passes a positive constant; a smaller value would
// return `start` and loop the caller forever). Never ends a chunk between
// the halves of a surrogate pair: WebSocket text frames are UTF-8 serialized
// and a lone half becomes a replacement character on the wire. The final
// chunk always runs to the end of the string, which is pair-safe by
// construction.
export function replayChunkEnd(data: string, start: number, maxSize: number): number {
  let end = Math.min(start + maxSize, data.length)
  if (end < data.length) {
    if (isHighSurrogate(data.charCodeAt(end - 1)) && end - 1 > start) end--
  }
  return end
}

// Append-only chunk deque backing a PTY session's scrollback. Appending and
// trimming are O(1) amortized in the number of chunks, avoiding the O(C·L)
// string concatenation of `buffer += chunk; trimBuffer(buffer, limit)` once
// the scrollback reaches `limit`. Dropping uses the same code-unit boundary
// rule as `trimBuffer`, so `dropped` (the session's bufferCursor) and the
// flattened `text` are identical to the flat-string loop for any chunk stream.
export class Scrollback {
  private chunks: string[] = []
  private head = 0
  private length = 0
  private droppedCount = 0

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Scrollback limit must be a positive integer")
  }

  get size(): number {
    return this.length
  }

  get dropped(): number {
    return this.droppedCount
  }

  get text(): string {
    if (this.head === 0) return this.chunks.join("")
    let result = ""
    for (let i = this.head; i < this.chunks.length; i++) result += this.chunks[i]
    return result
  }

  append(chunk: string): void {
    if (!chunk) return
    this.chunks.push(chunk)
    this.length += chunk.length
    const excess = this.length - this.limit
    if (excess <= 0) return

    let drop = excess
    let total = excess
    while (drop >= this.chunks[this.head].length) {
      drop -= this.chunks[this.head].length
      this.chunks[this.head++] = ""
    }
    // Same boundary rule as trimBuffer: the kept range must not start on an
    // orphaned low surrogate.
    if (isLowSurrogate(this.chunks[this.head].charCodeAt(drop))) {
      drop++
      total++
    }
    if (drop === this.chunks[this.head].length) {
      this.chunks[this.head++] = ""
    } else if (drop > 0) {
      this.chunks[this.head] = this.chunks[this.head].slice(drop)
    }
    this.length -= total
    this.droppedCount += total

    // Drop consumed slots while keeping compaction amortized O(1).
    if (this.head > 1024 && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head)
      this.head = 0
    }
  }

  // Returns the retained text starting at absolute code-unit offset `from`
  // (same coordinate space as the client cursor and bufferCursor).
  slice(from: number): string {
    const offset = Math.max(0, from - this.droppedCount)
    if (offset >= this.length) return ""
    if (offset === 0) return this.text

    let remaining = offset
    let i = this.head
    while (i < this.chunks.length && remaining >= this.chunks[i].length) {
      remaining -= this.chunks[i].length
      i++
    }
    if (i >= this.chunks.length) return ""
    let result = remaining === 0 ? this.chunks[i] : this.chunks[i].slice(remaining)
    for (let j = i + 1; j < this.chunks.length; j++) result += this.chunks[j]
    return result
  }
}
