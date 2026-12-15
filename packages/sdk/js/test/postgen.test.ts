import { describe, expect, test } from "bun:test"

import {
  dedupeConfigTypes,
  renameEncodedNames,
  restorePermissionConfig,
  useCanonicalConfigParam,
} from "../script/postgen.ts"

const permissionGenerated = [
  "export type PermissionConfig =",
  "  | PermissionActionConfig",
  "  | {",
  "      [key: string]: PermissionRuleConfig",
  "    }",
  "",
  "export type PermissionRuleConfig = PermissionActionConfig | PermissionObjectConfig",
  "",
].join("\n")

describe("sdk post-generation patches", () => {
  test("renames whole-token Encoded identifiers but never literals, comments or prefixes", () => {
    const input = [
      "export type PromptEncoded = { prompt: string }",
      'const note = "PromptEncoded, SessionMessageAssistantEncoded"',
      "/** PromptEncoded stays prose */",
      "export type PromptEncodedSuffix = string",
      "export type PromptEncoded2 = string",
      "export type Prompt_Encoded_Base = string",
      "export type SessionMessageAssistantToolEncoded = string",
      "export type SessionMessageAssistantEncoded = string",
      "export type NotFoundErrorEncoded = string",
      "",
      "export type VcsApplyError = VcsApplyErrors[keyof VcsApplyErrors]",
      "export type PromptWire = PromptEncoded",
      "",
    ].join("\n")

    const out = renameEncodedNames(input)

    expect(out).toContain("export type Prompt = { prompt: string }")
    expect(out).toContain('const note = "PromptEncoded, SessionMessageAssistantEncoded"')
    expect(out).toContain("/** PromptEncoded stays prose */")
    expect(out).toContain("export type PromptEncodedSuffix = string")
    expect(out).toContain("export type PromptEncoded2 = string")
    expect(out).toContain("export type Prompt_Encoded_Base = string")
    expect(out).toContain("export type SessionMessageAssistantTool = string")
    expect(out).toContain("export type SessionMessageAssistant = string")
    expect(out).toContain("export type NotFoundErrorEncoded = string")
    expect(out).not.toContain("VcsApplyError = VcsApplyErrors")
    expect(out).toContain("export type PromptWire = Prompt")
  })

  test("dedupes identical Config bodies, retargets references and leaves no blank-line gaps", () => {
    const declaration = (name: string, shell = "string") => `export type ${name} = {\n  shell?: ${shell}\n}\n`
    const input = [
      declaration("Config5"),
      declaration("Config4"),
      declaration("Config1"),
      declaration("Config2"),
      declaration("Config3"),
      declaration("Config"),
      "export type GlobalConfigUpdateData = {\n  body?: Config1\n}\n",
      "export type ConfigGetResponses = {\n  200: Config3\n}\n",
    ].join("\n")

    const out = dedupeConfigTypes(input)

    expect(out.match(/^export type Config =/gm) ?? []).toHaveLength(1)
    expect(out).not.toMatch(/\bConfig\d+\b/)
    expect(out).not.toMatch(/\n{3,}/)
    expect(out).toContain("body?: Config")
    expect(out).toContain("200: Config")
  })

  test("rejects Config duplicates that have diverged", () => {
    const declaration = (name: string, shell: string) => `export type ${name} = {\n  shell?: ${shell}\n}\n`
    const input = [declaration("Config", "string"), declaration("Config1", "number")].join("\n")

    expect(() => dedupeConfigTypes(input)).toThrow(/diverged/)
  })

  test("types update params with the canonical Config without importing over the client class", () => {
    const input = [
      "import type {",
      "  AgentPartInput,",
      "  Config1,",
      "  ConfigUpdateResponses,",
      "}",
      "export class Config extends HeyApiClient {}",
      "  private _config?: Config2",
      "  get config(): Config2 {",
      "    return (this._config ??= new Config2({ client: this.client }))",
      "  }",
      "",
      "      config?: Config1",
      "      config?: Config1",
      '    { key: "config", map: "body" }',
      "",
    ].join("\n")

    const out = useCanonicalConfigParam(input)

    expect(out).not.toMatch(/^  Config\d+,$/m)
    expect(out.match(/config\?: import\("\.\/types\.gen\.js"\)\.Config/g) ?? []).toHaveLength(2)
    expect(out).toContain('{ key: "config", map: "body" }')
    expect(out).toContain("export class Config extends HeyApiClient")
    expect(out).toContain("private _config?: Config2")
  })

  test("fails loud when the Config import or update param is missing", () => {
    expect(() => useCanonicalConfigParam("export class Config extends HeyApiClient {}")).toThrow(/missing Config/)
    expect(() =>
      useCanonicalConfigParam(["import type {", "  Config1,", "}", "export class Config {}"].join("\n")),
    ).toThrow(/did not use the canonical Config/)
  })

  test("restores declared PermissionConfig keys from the server schema", async () => {
    const permissionSource = await Bun.file(
      new URL("../../../opencode/src/config/permission.ts", import.meta.url),
    ).text()

    const out = restorePermissionConfig(permissionGenerated, permissionSource)

    for (const key of ["read", "bash", "skill", "repo_clone"]) {
      expect(out).toContain(`${key}?: PermissionRuleConfig`)
    }
    for (const key of ["todowrite", "question", "webfetch", "websearch", "codesearch", "doom_loop"]) {
      expect(out).toContain(`${key}?: PermissionActionConfig`)
    }
    expect(out).toContain("[key: string]: PermissionRuleConfig | undefined")
    expect(out.match(/^export type PermissionConfig =/gm) ?? []).toHaveLength(1)
  })

  test("fails loud on a DeclaredKeys shape it cannot translate", () => {
    const malformedSource = [
      "const DeclaredKeys = Schema.Struct({",
      "  read: Schema.optional(Rule),",
      "  weird: Schema.Union([Rule]),",
      "})",
    ].join("\n")

    expect(() => restorePermissionConfig(permissionGenerated, malformedSource)).toThrow(/unexpected DeclaredKeys line/)
  })
})
