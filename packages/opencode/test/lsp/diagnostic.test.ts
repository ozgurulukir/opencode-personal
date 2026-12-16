import { describe, expect, test } from "bun:test"
import { Diagnostic } from "@/lsp/diagnostic"
import type * as LSPClient from "@/lsp/client"

function makeDiag(message: string, severity: 1 | 2 | 3 | 4 = 1, line = 0): LSPClient.Diagnostic {
  return {
    message,
    severity,
    range: {
      start: { line, character: 0 },
      end: { line, character: 1 },
    },
  }
}

describe("LSP.Diagnostic.forFiles", () => {
  test("keeps only severity-1 diagnostics for requested files and drops unrelated workspace files", () => {
    const all: Record<string, LSPClient.Diagnostic[]> = {
      "/repo/edited.rb": [
        makeDiag("style warning", 2, 1),
        makeDiag("syntax error", 1, 2),
        makeDiag("hint", 4, 3),
      ],
      "/repo/unrelated.rb": [makeDiag("other file error", 1, 10)],
      "/repo/warnings-only.rb": [makeDiag("warning only", 2, 5)],
    }

    const filtered = Diagnostic.forFiles(all, ["/repo/edited.rb", "/repo/warnings-only.rb"])
    expect(Object.keys(filtered)).toEqual(["/repo/edited.rb"])
    expect(filtered["/repo/edited.rb"]).toHaveLength(1)
    expect(filtered["/repo/edited.rb"][0].message).toBe("syntax error")
  })

  test("caps diagnostics per file at the configured limit", () => {
    const errors = Array.from({ length: 35 }, (_, i) => makeDiag(`err-${i}`, 1, i))
    const filtered = Diagnostic.forFiles({ "/repo/big.ts": errors }, ["/repo/big.ts"])
    expect(filtered["/repo/big.ts"]).toHaveLength(20)
    expect(filtered["/repo/big.ts"][0].message).toBe("err-0")
    expect(filtered["/repo/big.ts"][19].message).toBe("err-19")
  })
})
