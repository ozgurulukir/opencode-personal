import { describe, expect, test } from "bun:test"
import { Heap } from "@/cli/heap"

describe("Heap profiling helpers", () => {
  test("topObjectTypes sorts descending, filters non-positive counts, and caps at limit", () => {
    const result = Heap.topObjectTypes({
      Array: 12,
      Object: 500,
      Empty: 0,
      Negative: -3,
      String: 120,
      Function: 45,
    }, 3)

    expect(result).toEqual([
      { type: "Object", count: 500 },
      { type: "String", count: 120 },
      { type: "Function", count: 45 },
    ])
  })

  test("report returns live process and JSC heap statistics", () => {
    const summary = Heap.report("unit-test")
    expect(summary.reason).toBe("unit-test")
    expect(summary.pid).toBe(process.pid)
    expect(summary.rss).toBeGreaterThan(0)
    expect(summary.jscHeapSize).toBeGreaterThan(0)
    expect(summary.jscObjectCount).toBeGreaterThan(0)
    expect(Array.isArray(summary.topObjects)).toBe(true)
    expect(Array.isArray(summary.topProtected)).toBe(true)
  })
})
