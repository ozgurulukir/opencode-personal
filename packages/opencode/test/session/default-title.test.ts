import { describe, expect, test } from "bun:test"
import { createDefaultTitle, isDefaultTitle } from "@/session/session"

describe("Session.isDefaultTitle", () => {
  test("recognizes a UTC default session title", () => {
    expect(isDefaultTitle(createDefaultTitle())).toBe(true)
  })

  test("recognizes a UTC default child session title", () => {
    expect(isDefaultTitle(createDefaultTitle(true))).toBe(true)
  })

  test("rejects an ISO timestamp with a non-UTC offset", () => {
    expect(isDefaultTitle("New session - 2026-12-20T18:47:35.241+03:00")).toBe(false)
  })
})
