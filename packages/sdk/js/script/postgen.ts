// Pure post-generation transforms for the v2 SDK. Kept separate from the
// generator entry point so they can be exercised without regenerating the
// whole client (see test/postgen.test.ts).

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g

const SKIP_ENCODED = new Set(["NotFoundErrorEncoded"])

/** Rename whole-token `*Encoded` type names back to their public SDK names. */
export function renameEncodedNames(text: string): string {
  const names = [...new Set(text.match(/\b[A-Za-z0-9_]+Encoded\b/g) ?? [])].filter((name) => !SKIP_ENCODED.has(name))
  let out = text
  // Longest first so a shorter name cannot win against a longer prefix clash.
  for (const name of names.sort((a, b) => b.length - a.length)) {
    const escaped = name.replace(REGEX_SPECIAL, "\\$&")
    out = out.replace(new RegExp(`\\b${escaped}\\b`, "g"), name.slice(0, -"Encoded".length))
  }
  // 4.2.1 emits the plain union alias alongside the body; the body rename
  // above would otherwise leave a duplicate `VcsApplyError` declaration.
  return out.replace("\nexport type VcsApplyError = VcsApplyErrors[keyof VcsApplyErrors]\n", "\n")
}

const CONFIG_DECLARATION = /^export type (Config|Config[1-4]) = \{\n[\s\S]*?^\}\n/gm

/** Collapse the generator's five identical Config bodies into one `Config`. */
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
    out = out.replace(duplicate.block, "")
  }
  out = out.replace(/\bConfig[1-4]\b/g, "Config")
  if (/\bConfig[1-4]\b/.test(out)) throw new Error("Generated SDK types changed; Config dedupe left a numbered name")
  return out
}

/**
 * Point update params at the canonical type without colliding with the
 * generated `Config` client class declared in sdk.gen.ts.
 */
export function useCanonicalConfigParam(text: string): string {
  const withoutImport = text.replace(/^  Config1,\n/m, "")
  if (withoutImport === text) throw new Error("Generated SDK client changed; missing Config1 type import")
  const out = withoutImport.replace(/\bConfig1\b/g, 'import("./types.gen.js").Config')
  if (/\bConfig1\b/.test(out)) throw new Error("Generated SDK client changed; Config1 still referenced")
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
  const declared = [...permissionSource.matchAll(/^  (\w+): Schema\.optional\((Rule|Action)\),$/gm)].map((match) => ({
    key: match[1]!,
    kind: match[2]!,
  }))
  if (declared.length === 0) throw new Error("Server permission schema changed; no DeclaredKeys found")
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
