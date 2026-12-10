import { describe, expect, test } from "bun:test"
import { Duration } from "effect"
import { parseOptions } from "./httpapi-exercise/routing"

describe("httpapi-exercise parseOptions", () => {
  test("defaults the scenario timeout to 120 seconds (#778)", () => {
    const options = parseOptions([])
    // Legitimate effect-mode scenarios measure 23-29s in isolation; the old
    // 30s default left <7s headroom and flaked under load.
    expect(Duration.toMillis(options.scenarioTimeout)).toBe(120_000)
    expect(options.mode).toBe("effect")
  })

  test("honors an explicit --scenario-timeout", () => {
    const options = parseOptions(["--scenario-timeout", "5 seconds"])
    expect(Duration.toMillis(options.scenarioTimeout)).toBe(5_000)
  })

  test("rejects an invalid --scenario-timeout", () => {
    expect(() => parseOptions(["--scenario-timeout", "soon"])).toThrow("invalid --scenario-timeout soon")
  })

  test("rejects zero and negative --scenario-timeout values", () => {
    expect(() => parseOptions(["--scenario-timeout", "0 seconds"])).toThrow("invalid --scenario-timeout 0 seconds")
    expect(() => parseOptions(["--scenario-timeout", "-5 seconds"])).toThrow("invalid --scenario-timeout -5 seconds")
  })

  test("rejects a trailing option without a value", () => {
    expect(() => parseOptions(["--scenario-timeout"])).toThrow("--scenario-timeout requires a value")
    expect(() => parseOptions(["--mode"])).toThrow("--mode requires a value")
  })
})
