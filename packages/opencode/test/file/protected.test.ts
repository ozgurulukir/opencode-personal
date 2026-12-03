import path from "path"
import { describe, expect, test } from "bun:test"
import { Protected } from "../../src/file/protected"

describe("Protected.isContained", () => {
  const dir = path.join(path.sep, "project")

  test("keeps a contained path whose first segment starts with ..", () => {
    expect(Protected.isContained(dir, path.join(dir, "..foo", "bar"))).toBe(true)
  })

  test("rejects the directory itself, its parent, and paths outside it", () => {
    expect(Protected.isContained(dir, dir)).toBe(false)
    expect(Protected.isContained(dir, path.dirname(dir))).toBe(false)
    expect(Protected.isContained(dir, path.join(dir, "..", "sibling"))).toBe(false)
    expect(Protected.isContained(dir, path.join(path.sep, "other"))).toBe(false)
  })

  test("keeps a normal nested protected path", () => {
    expect(Protected.isContained(dir, path.join(dir, "node_modules"))).toBe(true)
  })
})
