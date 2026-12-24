/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { Global } from "@opencode-ai/core/global"
import { tmpdir } from "../../../fixture/fixture"
import { controllableEventSource, directory, mount, json, worktree } from "./sync-fixture"

describe("tui sync", () => {
  test("refresh scopes sessions by default and lists project sessions when disabled", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, kv, sync, session } = await mount()

    try {
      expect(kv.get("session_directory_filter_enabled", true)).toBe(true)
      expect(session.at(-1)?.searchParams.get("scope")).toBeNull()
      expect(session.at(-1)?.searchParams.get("path")).toBe("packages/opencode")

      kv.set("session_directory_filter_enabled", false)
      await sync.session.refresh()

      expect(session.at(-1)?.searchParams.get("scope")).toBe("project")
      expect(session.at(-1)?.searchParams.get("path")).toBeNull()
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("refresh uses project scope at the project root while the directory filter is on", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const { app, session } = await mount(undefined, undefined, worktree)

    try {
      expect(session.at(-1)?.searchParams.get("scope")).toBe("project")
      expect(session.at(-1)?.searchParams.get("path")).toBeNull()
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("session.created respects the active directory filter", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const events = controllableEventSource()
    const { app, sync } = await mount(undefined, events.source)

    try {
      const base = {
        directory,
        title: "created",
        summary: {},
        version: "x",
        time: { created: 1, updated: 1 },
      }

      events.dispatch({
        payload: {
          type: "session.created",
          properties: {
            info: { ...base, id: "ses_outside", path: "packages/other" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.session.get("ses_outside")).toBeUndefined()

      events.dispatch({
        payload: {
          type: "session.created",
          properties: {
            info: { ...base, id: "ses_inside", path: "packages/opencode/subdir" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.session.get("ses_inside")?.id).toBe("ses_inside")
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("server.connected refreshes session status and clears stale busy entries", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const events = controllableEventSource()
    const { app, sync } = await mount(undefined, events.source)

    try {
      events.dispatch({
        payload: {
          type: "session.next.status",
          properties: {
            sessionID: "ses_1",
            status: { type: "busy" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.data.session_status["ses_1"]).toEqual({ type: "busy" })

      // Reconnect: the status snapshot omits idle sessions, so the refresh
      // must replace the map rather than merge into it.
      events.dispatch({
        payload: {
          type: "server.connected",
          properties: {},
        } as never,
      })

      const start = Date.now()
      while (sync.data.session_status["ses_1"] !== undefined && Date.now() - start < 2000) {
        await Bun.sleep(10)
      }
      expect(sync.data.session_status["ses_1"]).toBeUndefined()
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("server.connected keeps busy status when status refresh returns an HTTP error", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const events = controllableEventSource()
    let failStatus = false
    let statusCalls = 0
    const { app, sync } = await mount((url) => {
      if (failStatus && (url.pathname === "/session/status" || url.pathname === "/api/session/status")) {
        statusCalls += 1
        return json({ error: "boom" }, { status: 500 })
      }
      return undefined
    }, events.source)

    try {
      events.dispatch({
        payload: {
          type: "session.next.status",
          properties: {
            sessionID: "ses_1",
            status: { type: "busy" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.data.session_status["ses_1"]).toEqual({ type: "busy" })

      failStatus = true
      events.dispatch({
        payload: {
          type: "server.connected",
          properties: {},
        } as never,
      })

      const start = Date.now()
      while (statusCalls === 0 && Date.now() - start < 2000) {
        await Bun.sleep(10)
      }
      await Bun.sleep(30)
      expect(statusCalls).toBe(1)
      expect(sync.data.session_status["ses_1"]).toEqual({ type: "busy" })
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("server.connected keeps busy status and avoids unhandled rejection when status refresh throws", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const events = controllableEventSource()
    let failStatus = false
    let statusCalls = 0
    let unhandled: unknown
    const onUnhandled = (reason: unknown) => {
      unhandled = reason
    }
    process.on("unhandledRejection", onUnhandled)
    const { app, sync } = await mount((url) => {
      if (failStatus && (url.pathname === "/session/status" || url.pathname === "/api/session/status")) {
        statusCalls += 1
        return Promise.reject(new Error("network down"))
      }
      return undefined
    }, events.source)

    try {
      events.dispatch({
        payload: {
          type: "session.next.status",
          properties: {
            sessionID: "ses_1",
            status: { type: "busy" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.data.session_status["ses_1"]).toEqual({ type: "busy" })

      failStatus = true
      events.dispatch({
        payload: {
          type: "server.connected",
          properties: {},
        } as never,
      })

      const start = Date.now()
      while (statusCalls === 0 && Date.now() - start < 2000) {
        await Bun.sleep(10)
      }
      await Bun.sleep(30)
      expect(statusCalls).toBe(1)
      expect(unhandled).toBeUndefined()
      expect(sync.data.session_status["ses_1"]).toEqual({ type: "busy" })
    } finally {
      process.off("unhandledRejection", onUnhandled)
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })

  test("session.next.updated with partial info (no id) merges into the existing session entry", async () => {
    const previous = Global.Path.state
    await using tmp = await tmpdir()
    Global.Path.state = tmp.path
    await Bun.write(`${tmp.path}/kv.json`, "{}")
    const events = controllableEventSource()
    const sessionID = "ses_seed1"
    const base = {
      id: sessionID,
      directory: "packages/opencode",
      title: "t",
      summary: {},
      version: "x",
      time: { created: 1, updated: 1 },
    }
    // Serve a seeded session so the store has an existing entry (id present).
    const { app, sync } = await mount((url) => {
      if (url.pathname === "/api/session") return json({ items: [base] })
      if (url.pathname === `/api/session/${sessionID}`) return json(base)
      return undefined
    }, events.source)

    try {
      // Wait for bootstrap to seed the session list.
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.session.get(sessionID)?.id).toBe(sessionID)

      // The server emits partial patches (no id) for updates, e.g. setRevert.
      events.dispatch({
        directory,
        payload: {
          type: "session.next.updated",
          properties: {
            sessionID,
            info: {
              summary: { additions: 3, deletions: 1, files: 2 },
              revert: { messageID: "msg_9", diff: "d" },
              time: { updated: 2 },
            },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))

      const updated = sync.session.get(sessionID)
      expect(updated?.id).toBe(sessionID)
      expect(updated?.revert?.messageID).toBe("msg_9")
      expect(updated?.title).toBe("t") // unrelated fields preserved
      expect(updated?.time).toEqual({ created: 1, updated: 2 })

      events.dispatch({
        directory,
        payload: {
          type: "session.next.updated",
          properties: {
            sessionID: "ses_unknown",
            info: { title: "partial only" },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.data.session).toHaveLength(1)

      events.dispatch({
        directory,
        payload: {
          type: "session.next.updated",
          properties: {
            sessionID,
            info: { time: { archived: 3 } },
          },
        } as never,
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(sync.session.get(sessionID)).toBeUndefined()
    } finally {
      app.renderer.destroy()
      Global.Path.state = previous
    }
  })
})
