import { describe, expect, test } from "bun:test"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Effect } from "effect"
import { WithInstance } from "../../src/project/with-instance"
import { Pty } from "../../src/pty"
import { replayChunkEnd, trimBuffer } from "../../src/pty/ring.shared"
import { tmpdir } from "../fixture/fixture"
import { setTimeout as sleep } from "node:timers/promises"

const BUFFER_LIMIT = 1024 * 1024 * 2
const BUFFER_CHUNK = 64 * 1024

type Frame = { data: string } | { meta: number }

const recorder = () => {
  const frames: Frame[] = []
  const ws = {
    readyState: 1,
    send: (value: string | Uint8Array | ArrayBuffer) => {
      if (typeof value === "string") frames.push({ data: value })
      else {
        const bytes = new Uint8Array(value)
        if (bytes[0] === 0) {
          frames.push({ meta: JSON.parse(new TextDecoder().decode(bytes.subarray(1))).cursor })
        }
      }
    },
    close: () => {},
  }
  return { frames, ws }
}

const text = (frames: Frame[]) => frames.map((f) => ("data" in f ? f.data : "")).join("")
const meta = (frames: Frame[]) => frames.find((f) => "meta" in f)?.meta

const waitFor = async (fn: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await sleep(20)
  }
  throw new Error("timeout waiting for pty output")
}

const line = (count: number) => "x".repeat(count) + "\n"

describe("pty scrollback", () => {
  test("caps retained output, accounts for dropped cursor, and replays by cursor", async () => {
    if (process.platform === "win32") return
    await using dir = await tmpdir({ git: true })

    await WithInstance.provide({
      directory: dir.path,
      fn: () =>
        AppRuntime.runPromise(
          Effect.gen(function* () {
            const pty = yield* Pty.Service
            const info = yield* pty.create({ command: "cat", title: "scrollback" })
            try {
              const live = recorder()
              const handle = yield* pty.connect(info.id, live.ws, -1)
              const chunk = line(1023).repeat(64)
              for (let i = 0; i < 20; i++) yield* pty.write(info.id, chunk)
              yield* Effect.promise(() => waitFor(() => text(live.frames).length >= BUFFER_LIMIT + 16 * 1024))

              const full = text(live.frames)
              const expected = trimBuffer(full, BUFFER_LIMIT)
              expect(expected.dropped).toBeGreaterThan(0)
              expect(expected.buffer.length).toBeLessThanOrEqual(BUFFER_LIMIT)

              const replay = recorder()
              yield* pty.connect(info.id, replay.ws, 0)
              const frames = replay.frames.filter((f): f is { data: string } => "data" in f)
              expect(meta(replay.frames)).toBe(full.length)
              expect(frames.map((f) => f.data).join("")).toBe(expected.buffer)
              expect(full.length - text(replay.frames).length).toBe(expected.dropped)

              // WebSocket replay chunks never exceed BUFFER_CHUNK and never split a pair.
              for (let i = 0; i < frames.length; i++) {
                expect(frames[i].data.length).toBeLessThanOrEqual(BUFFER_CHUNK)
                if (i < frames.length - 1) {
                  const code = frames[i].data.charCodeAt(frames[i].data.length - 1)
                  expect(code < 0xd800 || code > 0xdbff).toBe(true)
                }
              }
              const joined = frames.map((f) => f.data).join("")
              let offset = 0
              while (offset < joined.length) {
                expect(replayChunkEnd(joined, offset, BUFFER_CHUNK)).toBeGreaterThan(offset)
                offset = replayChunkEnd(joined, offset, BUFFER_CHUNK)
              }

              const at = (cursor: number) =>
                Effect.gen(function* () {
                  const r = recorder()
                  yield* pty.connect(info.id, r.ws, cursor)
                  return text(r.frames)
                })

              // Cursors below bufferCursor clamp to the retained tail.
              expect(yield* at(expected.dropped - 1)).toBe(expected.buffer)
              expect(yield* at(expected.dropped)).toBe(expected.buffer)
              expect(yield* at(expected.dropped + 7)).toBe(expected.buffer.slice(7))
              expect(yield* at(full.length - 3)).toBe(expected.buffer.slice(expected.buffer.length - 3))
              expect(yield* at(full.length)).toBe("")
              expect(yield* at(full.length + 100)).toBe("")
              expect(yield* at(-1)).toBe("")
              expect(yield* at(1.5)).toBe(expected.buffer)

              handle?.onClose()
            } finally {
              yield* pty.remove(info.id)
            }
          }),
        ),
    })
  })

  test("drops an orphaned low surrogate when the trim point splits a pair", async () => {
    if (process.platform === "win32") return
    await using dir = await tmpdir({ git: true })

    await WithInstance.provide({
      directory: dir.path,
      fn: () =>
        AppRuntime.runPromise(
          Effect.gen(function* () {
            const pty = yield* Pty.Service
            const info = yield* pty.create({ command: "cat", title: "surrogate" })
            try {
              const live = recorder()
              const handle = yield* pty.connect(info.id, live.ws, -1)
              yield* pty.write(info.id, "😀\n")
              yield* Effect.promise(() => waitFor(() => text(live.frames) === "😀\r\n😀\r\n"))

              // Pad to BUFFER_LIMIT + 1 so the low surrogate of the first emoji
              // lands exactly at index BUFFER_LIMIT - limit = 1 from the end...
              // full.length - BUFFER_LIMIT === 1, the low half of "😀".
              // Large writes avoid saturating the PTY input queue with 1024 tiny writes.
              const chunk = line(1023).repeat(64)
              for (let i = 0; i < 15; i++) yield* pty.write(info.id, chunk)
              yield* pty.write(info.id, line(1023).repeat(62) + line(1020))
              yield* pty.write(info.id, "Q")
              yield* Effect.promise(() => waitFor(() => text(live.frames).length >= BUFFER_LIMIT + 1, 15_000))

              const full = text(live.frames)
              expect(full.length).toBe(BUFFER_LIMIT + 1)
              expect(full.charCodeAt(full.length - BUFFER_LIMIT)).toBe(0xde00)
              const expected = trimBuffer(full, BUFFER_LIMIT)
              expect(expected.dropped).toBe(2)

              const replay = recorder()
              yield* pty.connect(info.id, replay.ws, 0)
              expect(meta(replay.frames)).toBe(full.length)
              expect(text(replay.frames)).toBe(expected.buffer)
              expect(text(replay.frames).startsWith("\ude00")).toBe(false)

              handle?.onClose()
            } finally {
              yield* pty.remove(info.id)
            }
          }),
        ),
    })
  }, 20_000)
})
