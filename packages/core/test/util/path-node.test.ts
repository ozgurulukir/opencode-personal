import { describe, expect, test } from "bun:test"
import { contains, overlaps, strictlyContains } from "@opencode-ai/core/util/path-node"

describe("contains", () => {
  test("accepts the directory itself and nested paths", () => {
    expect(contains("/project", "/project")).toBe(true)
    expect(contains("/project", "/project/src/file.ts")).toBe(true)
    expect(contains("/project", "/project/")).toBe(true)
  })

  test("accepts contained names whose first segment starts with ..", () => {
    expect(contains("/project", "/project/..foo")).toBe(true)
    expect(contains("/project", "/project/a/..foo")).toBe(true)
  })

  test("rejects parents, siblings via .., and absolute paths outside", () => {
    expect(contains("/project", "/project/..")).toBe(false)
    expect(contains("/project", "/project/../sibling")).toBe(false)
    expect(contains("/project", "/etc/passwd")).toBe(false)
    expect(contains("/project", "/project-other/file.ts")).toBe(false)
  })

  test("rejects empty inputs", () => {
    expect(contains("", "/project")).toBe(false)
    expect(contains("/project", "")).toBe(false)
  })
})

describe("strictlyContains", () => {
  test("rejects the directory itself but accepts nested paths", () => {
    expect(strictlyContains("/project", "/project")).toBe(false)
    expect(strictlyContains("/project", "/project/")).toBe(false)
    expect(strictlyContains("/project", "/project/src")).toBe(true)
  })

  test("accepts contained names whose first segment starts with ..", () => {
    expect(strictlyContains("/project", "/project/..foo")).toBe(true)
    expect(strictlyContains("/project", "/project/a/..foo")).toBe(true)
  })

  test("rejects parents, siblings via .., and absolute paths outside", () => {
    expect(strictlyContains("/project", "/project/..")).toBe(false)
    expect(strictlyContains("/project", "/project/../sibling")).toBe(false)
    expect(strictlyContains("/project", "/etc/passwd")).toBe(false)
  })

  test("rejects empty inputs", () => {
    expect(strictlyContains("", "/project")).toBe(false)
    expect(strictlyContains("/project", "")).toBe(false)
  })
})

describe("overlaps", () => {
  test("detects nested, reverse-nested, and equal paths", () => {
    expect(overlaps("/a/b", "/a/b/c")).toBe(true)
    expect(overlaps("/a/b/c", "/a/b")).toBe(true)
    expect(overlaps("/a/b", "/a/b/")).toBe(true)
  })

  test("treats ..-prefixed names as ordinary path segments", () => {
    expect(overlaps("/a/b", "/a/b/..foo")).toBe(true)
  })

  test("rejects disjoint paths", () => {
    expect(overlaps("/a", "/b")).toBe(false)
    expect(overlaps("/a/b", "/a/c")).toBe(false)
  })
})
