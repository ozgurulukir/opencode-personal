import { describe, expect, test } from "bun:test"
import { datetime, duration, time, todayTimeOrDateTime } from "../../src/util/locale"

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

  describe("duration", () => {
    test("reports days and remaining hours for multi-day durations", () => {
      expect(duration(86400000)).toBe("1d 0h")
      expect(duration(90000000)).toBe("1d 1h")
      expect(duration(604800000)).toBe("7d 0h")
    })

    test("keeps sub-day formats unchanged", () => {
      expect(duration(500)).toBe("500ms")
      expect(duration(90500)).toBe("1m 30s")
      expect(duration(3660000)).toBe("1h 1m")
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
