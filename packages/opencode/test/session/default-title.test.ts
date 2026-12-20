import { describe, expect, test } from "bun:test"
import { DateTime } from "luxon"
import { isDefaultTitle } from "@/session/session"

describe("Session.isDefaultTitle", () => {
  test("recognizes a UTC default session title", () => {
    expect(isDefaultTitle(`New session - ${DateTime.now().toUTC().toISO()}`)).toBe(true)
  })

  test("recognizes a UTC default child session title", () => {
    expect(isDefaultTitle(`Child session - ${DateTime.now().toUTC().toISO()}`)).toBe(true)
  })

  test("rejects an ISO timestamp with a non-UTC offset", () => {
    expect(isDefaultTitle(`New session - ${DateTime.now().setZone("Europe/Istanbul").toISO()}`)).toBe(false)
  })
})
