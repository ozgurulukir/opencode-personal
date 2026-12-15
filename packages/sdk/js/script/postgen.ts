// Pure post-generation transforms for the v2 SDK. Kept separate from the
// generator entry point so they can be exercised without regenerating the
// whole client (see test/postgen.test.ts).

const SKIP_ENCODED = new Set(["NotFoundErrorEncoded"])

// Match string/template literals and comments before identifiers so a name
// mentioned in prose or a literal is never rewritten as a type reference.
const RENAME_TOKEN =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|\b[A-Za-z0-9_]+Encoded\b)/g

/** Rename whole-token `*Encoded` type names back to their public SDK names. */
export function renameEncodedNames(text: string): string {
  const out = text.replace(RENAME_TOKEN, (token) => {
    if (/^["'`]/.test(token) || token.startsWith("//") || token.startsWith("/*")) return token
    if (SKIP_ENCODED.has(token)) return token
    return token.slice(0, -"Encoded".length)
  })
  // 4.2.1 emits the plain union alias alongside the body; the body rename
  // above would otherwise leave a duplicate `VcsApplyError` declaration.
  return out.replace("\nexport type VcsApplyError = VcsApplyErrors[keyof VcsApplyErrors]\n", "\n")
}

const CONFIG_DECLARATION = /^export type (Config|Config\d+) = \{\n[\s\S]*?^\}\n/gm

/** Collapse the generator's identical Config bodies into one `Config`. */
export function dedupeConfigTypes(text: string): string {
  const declarations = [...text.matchAll(CONFIG_DECLARATION)].map((match) => ({ name: match[1]!, block: match[0] }))
  const canonical = declarations.find((declaration) => declaration.name === "Config")
  if (!canonical) throw new Error("Generated SDK types changed; missing canonical Config declaration")
  const duplicates = declarations.filter((declaration) => declaration.name !== "Config")
  if (duplicates.length === 0) throw new Error("Generated SDK types changed; no duplicate Config declarations found")
  for (const duplicate of duplicates) {
    const normalized = duplicate.block.replace(`export type ${duplicate.name} =`, "export type Config =")
    if (normalized !== canonical.block) {
      throw new Error(`Generated SDK types changed; Config duplicate ${duplicate.name} diverged from Config`)
    }
  }
  let out = text
  for (const duplicate of duplicates.sort((a, b) => b.block.length - a.block.length)) {
    // Consume the separator too, otherwise removals leave surplus blank lines.
    const withSeparator = `${duplicate.block}\n`
    out = out.replace(out.includes(withSeparator) ? withSeparator : duplicate.block, "")
  }
  out = out.replace(/\bConfig\d+\b/g, "Config")
  if (/\bConfig\d+\b/.test(out)) throw new Error("Generated SDK types changed; Config dedupe left a numbered name")
  return out
}

/**
 * Point update params at the canonical type without colliding with the
 * generated `Config` client class declared in sdk.gen.ts.
 */
export function useCanonicalConfigParam(text: string): string {
  const withoutImport = text.replace(/^  Config\d+,\n/gm, "")
  if (withoutImport === text) throw new Error("Generated SDK client changed; missing Config type import")
  // The lookbehind keeps `private _config?: Config2` (a client class field)
  // untouched while retargeting public `config?: ConfigN` params.
  const out = withoutImport.replace(/(?<![\w])config\?: Config\d+\b/g, 'config?: import("./types.gen.js").Config')
  if (/(?<![\w])config\?: Config\d+\b/.test(out) || /^  Config\d+,$/m.test(out)) {
    throw new Error("Generated SDK client changed; numbered Config reference survived")
  }
  if (!out.includes('config?: import("./types.gen.js").Config')) {
    throw new Error("Generated SDK client changed; update param did not use the canonical Config type")
  }
  if (!out.includes('key: "config", map: "body"')) {
    throw new Error("Generated SDK client changed; update body key is no longer `config`")
  }
  return out
}

const ACTION_ONLY_KEYS = ["todowrite", "question", "webfetch", "websearch", "codesearch", "doom_loop"]

/** Restore declared-key autocomplete on PermissionConfig from the server schema. */
export function restorePermissionConfig(typesText: string, permissionSource: string): string {
  const block = permissionSource.match(/const DeclaredKeys = Schema\.Struct\(\{([\s\S]*?)\n\}\)/)?.[1]
  if (!block) throw new Error("Server permission schema changed; DeclaredKeys block missing")
  const lines = block
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const declared = lines.map((line) => {
    const match = line.match(/^(\w+): Schema\.optional\((Rule|Action)\),$/)
    if (!match) throw new Error(`Server permission schema changed; unexpected DeclaredKeys line: ${line}`)
    return { key: match[1]!, kind: match[2]! }
  })
  for (const key of ACTION_ONLY_KEYS) {
    if (declared.find((entry) => entry.key === key)?.kind !== "Action") {
      throw new Error(`Server permission schema changed; ${key} is no longer Action-only`)
    }
  }
  const knownKeys = declared
    .map(({ key, kind }) => `      ${key}?: ${kind === "Action" ? "PermissionActionConfig" : "PermissionRuleConfig"}`)
    .join("\n")
  const replacement = `export type PermissionConfig =\n  | PermissionActionConfig\n  | {\n      [key: string]: PermissionRuleConfig | undefined\n${knownKeys}\n    }`
  const generated = /^export type PermissionConfig =[\s\S]*?\n\nexport type PermissionRuleConfig/m
  if (!generated.test(typesText)) throw new Error("Generated SDK types changed; PermissionConfig declaration missing")
  const out = typesText.replace(generated, `${replacement}\n\nexport type PermissionRuleConfig`)
  if ((out.match(/^export type PermissionConfig =/gm) ?? []).length !== 1) {
    throw new Error("Generated SDK types changed; PermissionConfig patch duplicated the declaration")
  }
  for (const key of ACTION_ONLY_KEYS) {
    if (!out.includes(`${key}?: PermissionActionConfig`)) {
      throw new Error(`Generated SDK types changed; ${key} action-only patch failed`)
    }
  }
  return out
}
