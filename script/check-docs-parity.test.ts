import { describe, expect, test } from "bun:test"
import { compareBlocks, extractBlocks } from "./check-docs-parity"

const page = (...blocks: string[]) => blocks.join("\n")

describe("extractBlocks", () => {
  test("extracts info string and body with the opening line", () => {
    const blocks = extractBlocks(page("intro", '```json title="opencode.json"', "{ }", "```", "outro"))
    expect(blocks).toEqual([{ info: 'json title="opencode.json"', body: "{ }", line: 2 }])
  })

  test("dedents body lines by the opening fence indent", () => {
    const blocks = extractBlocks(page("  ```bash", "  echo hi", "  ```"))
    expect(blocks).toEqual([{ info: "bash", body: "echo hi", line: 1 }])
  })

  test("supports tilde fences", () => {
    const blocks = extractBlocks(page("~~~ts", "const x = 1", "~~~"))
    expect(blocks).toEqual([{ info: "ts", body: "const x = 1", line: 1 }])
  })

  test("a shorter fence run inside the body does not close the block", () => {
    const blocks = extractBlocks(page("````md", "```json", "{}", "```", "````"))
    expect(blocks).toEqual([{ info: "md", body: "```json\n{}\n```", line: 1 }])
  })

  test("extracts blocks from CRLF text", () => {
    const blocks = extractBlocks("```ts\r\nconst x=1\r\n```\r\n")
    expect(blocks).toEqual([{ info: "ts", body: "const x=1", line: 1 }])
  })

  test("throws on an unclosed fence naming the opening line", () => {
    expect(() => extractBlocks(page("text", "```ts", "const x = 1"))).toThrow("line 2")
  })
})

describe("compareBlocks", () => {
  test("identical blocks produce no errors", () => {
    const text = page('```json title="opencode.json"', '{ "permission": {} }', "```")
    expect(compareBlocks("agents.mdx", extractBlocks(text), extractBlocks(text))).toEqual([])
  })

  test("indented EN block matches unindented TR block with the same content", () => {
    const en = extractBlocks(page("   ```bash", "   echo hi", "   ```"))
    const tr = extractBlocks(page("```bash", "echo hi", "```"))
    expect(compareBlocks("agents.mdx", en, tr)).toEqual([])
  })

  test("body drift is reported with the first differing line", () => {
    const en = extractBlocks(page("```json", '{ "permission": {} }', "```"))
    const tr = extractBlocks(page("```json", '{ "tools": {} }', "```"))
    const errors = compareBlocks("agents.mdx", en, tr)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("body differs at block line 1")
    expect(errors[0]).toContain('{ "permission": {} }')
    expect(errors[0]).toContain('{ "tools": {} }')
  })

  test("info drift is reported", () => {
    const en = extractBlocks(page('```json title="opencode.json" {3-6}', "{}", "```"))
    const tr = extractBlocks(page('```json title="opencode.json"', "{}", "```"))
    const errors = compareBlocks("agents.mdx", en, tr)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("info differs")
  })

  test("block count mismatch is reported", () => {
    const en = extractBlocks(page("```bash", "a", "```", "```bash", "b", "```"))
    const tr = extractBlocks(page("```bash", "a", "```"))
    const errors = compareBlocks("agents.mdx", en, tr)
    expect(errors[0]).toContain("count differs (EN 2, TR 1)")
  })
})
