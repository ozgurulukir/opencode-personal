import { describe, expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { applySessionStatusSnapshot } from "./bootstrap"
import type { State } from "./types"

function makeStore(session_status: State["session_status"]) {
  return createStore({ session_status } as State)
}

describe("applySessionStatusSnapshot", () => {
  test("replaces the status map so sessions omitted from the snapshot are cleared", () => {
    const [store, setStore] = makeStore({ ses_1: { type: "busy" } })

    applySessionStatusSnapshot(setStore, {})

    expect(store.session_status).toEqual({})
    expect(store.session_status.ses_1).toBeUndefined()
  })

  test("applies snapshot entries and drops sessions missing from the snapshot", () => {
    const [store, setStore] = makeStore({ ses_1: { type: "busy" }, ses_2: { type: "busy" } })

    applySessionStatusSnapshot(setStore, { ses_2: { type: "retry", attempt: 2, message: "later", next: 10 } })

    expect(store.session_status).toEqual({
      ses_2: { type: "retry", attempt: 2, message: "later", next: 10 },
    })
  })

  test("treats an undefined snapshot as an empty map", () => {
    const [store, setStore] = makeStore({ ses_1: { type: "busy" } })

    applySessionStatusSnapshot(setStore, undefined)

    expect(store.session_status).toEqual({})
  })
})
