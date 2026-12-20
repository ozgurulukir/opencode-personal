import { describe, expect, test } from "bun:test"
import { datetime, time, todayTimeOrDateTime } from "../../src/util/locale"

const fixedTimestamp = Date.UTC(2020, 0, 15, 12, 30, 45, 123)

describe("util.locale", () => {
  describe("time", () => {
    test("matches Intl short time formatting", () => {
      expect(time(fixedTimestamp)).toBe(new Date(fixedTimestamp).toLocaleTimeString(undefined, { timeStyle: "short" }))
    })
  })

  describe("datetime", () => {
    test("composes the short time and local date with a middle dot", () => {
      expect(datetime(fixedTimestamp)).toBe(
        `${time(fixedTimestamp)} · ${new Date(fixedTimestamp).toLocaleDateString()}`,
      )
    })
  })

  describe("todayTimeOrDateTime", () => {
    test("returns only the time for a timestamp from today", () => {
      const now = Date.now()
      expect(todayTimeOrDateTime(now)).toBe(time(now))
    })

    test("returns the full date and time for a past timestamp", () => {
      expect(todayTimeOrDateTime(fixedTimestamp)).toBe(datetime(fixedTimestamp))
    })
  })
})
