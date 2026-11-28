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
  const kept = buffer.charCodeAt(excess)
  if (kept >= 0xdc00 && kept <= 0xdfff) excess++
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
    const code = data.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff && end - 1 > start) end--
  }
  return end
}
