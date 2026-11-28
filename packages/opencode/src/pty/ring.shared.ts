// Trims the PTY scrollback buffer to `limit` UTF-16 code units. The trim point
// is code-unit-based and client cursors are code-unit-based too, so the only
// hazard is a cut between the halves of a surrogate pair, which would leave a
// lone low surrogate at the new buffer start (a replacement character on the
// next connect replay). Advancing past the orphaned low surrogate keeps both
// the buffer and the buffer cursor consistent.
export function trimBuffer(buffer: string, limit: number): { buffer: string; dropped: number } {
  if (buffer.length <= limit) return { buffer, dropped: 0 }
  let excess = buffer.length - limit
  const lastDropped = buffer.charCodeAt(excess - 1)
  if (lastDropped >= 0xd800 && lastDropped <= 0xdbff) excess++
  return { buffer: buffer.slice(excess), dropped: excess }
}
