import { describe, expect, test } from "bun:test"
import { applyUpdate, type UpdateTarget } from "../../src/pty/update.shared"

const target = (status: UpdateTarget["info"]["status"]): UpdateTarget => ({
  info: { status, title: "old" },
  process: {
    resize: () => {
      throw new Error("native resize failed")
    },
  },
})

describe("applyUpdate", () => {
  test("skips resize on an exited PTY without throwing", () => {
    const session = target("exited")
    expect(() => applyUpdate(session, { title: "new", size: { cols: 80, rows: 24 } })).not.toThrow()
    expect(session.info.title).toBe("new")
  })

  test("applies resize and title on a running PTY", () => {
    const session = target("running")
    let size: [number, number] | undefined
    session.process.resize = (cols, rows) => {
      size = [cols, rows]
    }
    applyUpdate(session, { title: "new", size: { cols: 120, rows: 40 } })
    expect(session.info.title).toBe("new")
    expect(size).toEqual([120, 40])
  })

  test("applies a title-only update on an exited PTY", () => {
    const session = target("exited")
    applyUpdate(session, { title: "renamed" })
    expect(session.info.title).toBe("renamed")
  })
})
