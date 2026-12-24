import { describe, test, expect } from "bun:test"
import { Patch } from "../../src/patch"

describe("Patch namespace", () => {
  describe("parsePatch", () => {
    test("should parse simple add file patch", () => {
      const patchText = `*** Begin Patch
*** Add File: test.txt
+Hello World
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      expect(result.hunks[0]).toEqual({
        type: "add",
        path: "test.txt",
        contents: "Hello World",
      })
    })

    test("should parse delete file patch", () => {
      const patchText = `*** Begin Patch
*** Delete File: old.txt
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("delete")
      expect(hunk.path).toBe("old.txt")
    })

    test("should parse patch with multiple hunks", () => {
      const patchText = `*** Begin Patch
*** Add File: new.txt
+This is a new file
*** Update File: existing.txt
@@
 old line
-new line
+updated line
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(2)
      expect(result.hunks[0].type).toBe("add")
      expect(result.hunks[1].type).toBe("update")
    })

    test("should parse file move operation", () => {
      const patchText = `*** Begin Patch
*** Update File: old-name.txt
*** Move to: new-name.txt
@@
-Old content
+New content
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("update")
      expect(hunk.path).toBe("old-name.txt")
      if (hunk.type === "update") {
        expect(hunk.move_path).toBe("new-name.txt")
      }
    })

    test("should parse empty lines inside update body as empty context lines", () => {
      const patchText = `*** Begin Patch
*** Update File: existing.txt
@@
 old line

+added line
*** End Patch`

      const result = Patch.parsePatch(patchText)
      expect(result.hunks).toHaveLength(1)
      const hunk = result.hunks[0]
      expect(hunk.type).toBe("update")
      if (hunk.type === "update") {
        expect(hunk.chunks).toHaveLength(1)
        expect(hunk.chunks[0].old_lines).toEqual(["old line", ""])
        expect(hunk.chunks[0].new_lines).toEqual(["old line", "", "added line"])
      }
    })

    test("should throw error for invalid patch format", () => {
      const invalidPatch = `This is not a valid patch`

      expect(() => Patch.parsePatch(invalidPatch)).toThrow("Invalid patch format")
    })

    test("should throw error for unprefixed lines in an Add File body", () => {
      const patch = "*** Begin Patch\n*** Add File: new.txt\ncreated without prefix\n*** End Patch"

      expect(() => Patch.parsePatch(patch)).toThrow("Malformed patch line in add body")
    })

    test("should tolerate blank lines inside an Add File body", () => {
      const patch = "*** Begin Patch\n*** Add File: new.txt\n+first\n\n+second\n*** End Patch"

      const result = Patch.parsePatch(patch)
      expect(result.hunks).toHaveLength(1)
      expect(result.hunks[0]).toMatchObject({ type: "add", path: "new.txt", contents: "first\nsecond" })
    })
  })

  describe("deriveNewContentsFromChunks", () => {
    test("applies multiple non-overlapping replacements in original order", () => {
      const result = Patch.deriveNewContentsFromChunks(
        "file.txt",
        [
          { old_lines: ["b"], new_lines: ["B1", "B2"] },
          { old_lines: ["d"], new_lines: ["D"] },
        ],
        { text: "a\nb\nc\nd\ne\n", bom: false },
      )

      expect(result.content).toBe("a\nB1\nB2\nc\nD\ne\n")
    })

    test("preserves order of sequential pure insertions at the same position", () => {
      const result = Patch.deriveNewContentsFromChunks(
        "file.txt",
        [
          { old_lines: [], new_lines: ["x"] },
          { old_lines: [], new_lines: ["y"] },
        ],
        { text: "a\nb", bom: false },
      )

      expect(result.content).toBe("a\nb\nx\ny\n")
    })

    test("handles an insertion larger than the splice argument limit", () => {
      const inserted = Array.from({ length: 120_000 }, (_, i) => `line-${i}`)
      const result = Patch.deriveNewContentsFromChunks("file.txt", [{ old_lines: [], new_lines: inserted }], {
        text: "start\n",
        bom: false,
      })

      const lines = result.content.split("\n")
      expect(lines).toHaveLength(120_002)
      expect(lines[0]).toBe("start")
      expect(lines[1]).toBe("line-0")
      expect(lines[120_000]).toBe("line-119999")
      expect(lines[120_001]).toBe("")
    })
  })
})
