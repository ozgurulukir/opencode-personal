#!/usr/bin/env bun
// Fails when fenced code blocks drift between an English docs page and its
// Turkish mirror. Scope starts with agents.mdx, whose blocks are meant to be
// byte-identical (the TR example silently kept the deprecated `tools` config
// for months while EN used `permission` — fixed in #918, guarded here).
//
// Widening scope requires an audit first: several pages legitimately
// translate inside code blocks (sdk.mdx, index.mdx) or carry pre-existing TR
// drift (cli/config/formatters/keybinds/lsp/providers/tui). Pass page names
// as arguments to audit other pairs on demand without failing CI:
//   bun script/check-docs-parity.ts          # enforced scope (agents.mdx)
//   bun script/check-docs-parity.ts tui.mdx  # audit one pair
import fs from "node:fs"
import path from "path"

const root = path.resolve(import.meta.dir, "..")
const docsDir = path.join(root, "packages/web/src/content/docs")

// Pages enforced in CI. Add a page only after auditing its EN/TR pair (see
// header): blocks must be intended byte-identical, info string included.
const PAGES = ["agents.mdx"]

export interface CodeBlock {
  info: string
  body: string
  // 1-based line of the opening fence, for error messages.
  line: number
}

const OPENING = /^(\s*)(`{3,}|~{3,})(.*)$/

export function extractBlocks(text: string): CodeBlock[] {
  const lines = text.split(/\r?\n/)
  const blocks: CodeBlock[] = []
  let i = 0
  while (i < lines.length) {
    const opening = OPENING.exec(lines[i])
    if (!opening) {
      i++
      continue
    }
    const [, indent, fence, info] = opening
    const startLine = i + 1
    const body: string[] = []
    i++
    let closed = false
    while (i < lines.length) {
      const line = lines[i]
      const trimmed = line.trim()
      // Closing fence: same character, at least as long as the opening run,
      // and nothing else on the line. A shorter run stays body content.
      if (
        trimmed.length >= fence.length &&
        trimmed.startsWith(fence[0]) &&
        [...trimmed].every((ch) => ch === fence[0])
      ) {
        closed = true
        i++
        break
      }
      body.push(indent && line.startsWith(indent) ? line.slice(indent.length) : line)
      i++
    }
    if (!closed) throw new Error(`unclosed fenced code block starting at line ${startLine}`)
    blocks.push({ info: info.trim(), body: body.join("\n"), line: startLine })
  }
  return blocks
}

export function compareBlocks(page: string, en: CodeBlock[], tr: CodeBlock[]): string[] {
  const errors: string[] = []
  if (en.length !== tr.length) {
    errors.push(`${page}: code block count differs (EN ${en.length}, TR ${tr.length})`)
  }
  const count = Math.min(en.length, tr.length)
  for (let index = 0; index < count; index++) {
    const a = en[index]
    const b = tr[index]
    if (a.info !== b.info) {
      errors.push(
        `${page} block #${index + 1} (EN line ${a.line}, TR line ${b.line}): info differs\n  EN: ${a.info}\n  TR: ${b.info}`,
      )
    }
    if (a.body !== b.body) {
      const aLines = a.body.split("\n")
      const bLines = b.body.split("\n")
      const total = Math.max(aLines.length, bLines.length)
      let first = 0
      while (first < total && aLines[first] === bLines[first]) first++
      errors.push(
        `${page} block #${index + 1} (EN line ${a.line}, TR line ${b.line}): body differs at block line ${first + 1}\n  EN: ${aLines[first] ?? "<missing>"}\n  TR: ${bLines[first] ?? "<missing>"}`,
      )
    }
  }
  return errors
}

async function main() {
  const pages = process.argv.slice(2).map((arg) => path.basename(arg))
  const targets = pages.length > 0 ? pages : PAGES
  const errors: string[] = []
  for (const page of targets) {
    const enPath = path.join(docsDir, page)
    const trPath = path.join(docsDir, "tr", page)
    if (!fs.existsSync(enPath) || !fs.existsSync(trPath)) {
      errors.push(`${page}: missing ${!fs.existsSync(enPath) ? "EN" : "TR"} page`)
      continue
    }
    let en: CodeBlock[]
    let tr: CodeBlock[]
    try {
      en = extractBlocks(await Bun.file(enPath).text())
      tr = extractBlocks(await Bun.file(trPath).text())
    } catch (error) {
      errors.push(`${page}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const pageErrors = compareBlocks(page, en, tr)
    if (pageErrors.length === 0) console.log(`${page} code blocks match (${en.length} blocks)`)
    errors.push(...pageErrors)
  }
  if (errors.length > 0) {
    console.error("EN/TR docs code blocks differ:")
    for (const error of errors) console.error(`  ${error}`)
    process.exit(1)
  }
}

if (import.meta.main) await main()
