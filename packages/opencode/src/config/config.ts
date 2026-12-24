import * as Log from "@opencode-ai/core/util/log"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import z from "zod"
import { mergeDeep } from "remeda"
import { Global } from "@opencode-ai/core/global"
import fsNode from "fs/promises"
import { NamedError } from "@opencode-ai/core/util/error"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { type InstanceContext } from "../project/instance"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "./console-state"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { InstanceState } from "@/effect/instance-state"
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { containsPath } from "../project/instance-context"
import { zod } from "@opencode-ai/core/effect-zod"
import { NonNegativeInt, PositiveInt, withStatics, type DeepMutable } from "@opencode-ai/core/schema"
import { ConfigAgent } from "./agent"
import { safeFetchJson, validateFetchTarget } from "@/util/network"
import { toolsToPermissions } from "@/permission/tools"
import { ConfigAttachment } from "./attachment"
import { ConfigCommand } from "./command"
import { ConfigFormatter } from "./formatter"
import { ConfigLayout } from "./layout"
import { ConfigLSP } from "./lsp"
import { ConfigManaged } from "./managed"
import { ConfigMCP } from "./mcp"
import { ConfigModelID } from "./model-id"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPermission } from "./permission"
import { ConfigPlugin } from "./plugin"
import { ConfigProvider } from "./provider"
import { ConfigReference } from "./reference"
import { ConfigServer } from "./server"
import { SearchInfo } from "./search"
import { ConfigSkills } from "./skills"
import { ConfigVariable } from "./variable"
import { Npm } from "@opencode-ai/core/npm"
import { DEFAULTS as COMPACTION_DEFAULTS } from "@opencode-ai/sdk/v2/context-budget"

const log = Log.create({ service: "config" })

// Single source of truth for webfetch defaults. Used both in the schema descriptions below
// and by the tool at runtime, so documented and applied limits cannot drift apart.
export const WEBFETCH_DEFAULTS = {
  max_response_bytes: 5 * 1024 * 1024, // 5MB
  default_timeout: 30_000, // 30 seconds
  max_timeout: 120_000, // 2 minutes
} as const

// Single source of truth for tool-output truncation defaults, shared with tool/truncate.ts.
export const TOOL_OUTPUT_DEFAULTS = {
  max_lines: 2000,
  max_bytes: 50 * 1024,
} as const

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  return mergeDeep(target, source) as Info
}

function concatUnique<T>(a?: readonly T[] | T[], b?: readonly T[] | T[]): T[] | undefined {
  if (!a && !b) return undefined
  if (!a) return b ? Array.from(new Set(b)) : undefined
  if (!b) return a ? Array.from(new Set(a)) : undefined
  return Array.from(new Set([...a, ...b]))
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions || source.instructions) {
    merged.instructions = concatUnique(target.instructions, source.instructions)
  }
  if (target.disabled_providers || source.disabled_providers) {
    merged.disabled_providers = concatUnique(target.disabled_providers, source.disabled_providers)
  }
  if (target.enabled_providers || source.enabled_providers) {
    merged.enabled_providers = concatUnique(target.enabled_providers, source.enabled_providers)
  }
  if (target.skills || source.skills) {
    const paths = concatUnique(target.skills?.paths, source.skills?.paths)
    const urls = concatUnique(target.skills?.urls, source.skills?.urls)
    if (paths || urls) {
      merged.skills = {
        ...merged.skills,
        ...(paths ? { paths } : {}),
        ...(urls ? { urls } : {}),
      }
    }
  }
  if (target.watcher?.ignore || source.watcher?.ignore) {
    const ignore = concatUnique(target.watcher?.ignore, source.watcher?.ignore)
    if (ignore) {
      merged.watcher = { ...merged.watcher, ignore }
    }
  }
  if (target.server?.cors || source.server?.cors) {
    const cors = concatUnique(target.server?.cors, source.server?.cors)
    if (cors) {
      merged.server = { ...merged.server, cors }
    }
  }
  if (target.compaction?.prune_protected_tools || source.compaction?.prune_protected_tools) {
    const prune_protected_tools = concatUnique(
      target.compaction?.prune_protected_tools,
      source.compaction?.prune_protected_tools,
    )
    if (prune_protected_tools) {
      merged.compaction = { ...merged.compaction, prune_protected_tools }
    }
  }
  if (target.experimental?.primary_tools || source.experimental?.primary_tools) {
    const primary_tools = concatUnique(target.experimental?.primary_tools, source.experimental?.primary_tools)
    if (primary_tools) {
      merged.experimental = { ...merged.experimental, primary_tools }
    }
  }
  return merged
}

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in opencode config are deprecated; move them to tui.json", { path: source })
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  provider?: { key: string; token: string }
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return

  // These values are sent over the network to the remote config host. An
  // untrusted well-known provider must never read local files or arbitrary
  // environment variables via {file:...}/{env:...}. The provider may echo back
  // its OWN token: the env override makes {env:<key>} resolve only from this
  // map, so any other {env:...} reference stays empty.
  const provider = input.provider
  const scopedEnv =
    provider && /^[A-Z_][A-Z0-9_]*$/.test(provider.key) ? { [provider.key]: provider.token } : undefined
  const substitute = (text: string) =>
    ConfigVariable.substitute({
      text,
      type: "virtual",
      dir: input.dir,
      source: input.source,
      allowFile: false,
      allowEnv: scopedEnv !== undefined,
      env: scopedEnv,
    })
  const url = await substitute(input.value.url)
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [key, await substitute(value)]),
        ),
      )
    : undefined

  return { url, headers }
}

async function resolveLoadedPlugins<T extends { plugin?: ConfigPlugin.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  // Keep declaration order and resolve paths against the declaring config before merging.
  config.plugin = await Promise.all(config.plugin.map((plugin) => ConfigPlugin.resolvePluginSpec(plugin, filepath)))
  return config
}

export const Server = ConfigServer.Server.zod
export const Layout = ConfigLayout.Layout.zod
export type Layout = ConfigLayout.Layout

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

// The Effect Schema is the canonical source of truth. The `.zod` compatibility
// surface is derived from it so plugin/SDK Zod consumers keep working without
// a parallel hand-maintained Zod definition.
//
// The walker emits `z.object({...})` which is non-strict by default. Config
// historically uses `.strict()` (additionalProperties: false in openapi.json),
// so layer that on after derivation. Re-apply the Config ref afterward
// since `.strict()` strips the walker's meta annotation.
export const Info = Schema.Struct({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Default shell to use for terminal and bash tool",
  }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  server: Schema.optional(ConfigServer.Server).annotate({
    description: "Server configuration for opencode serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommand.Info)).annotate({
    description: "Command configuration, see https://opencode.ai/docs/commands",
  }),
  skills: Schema.optional(ConfigSkills.Info).annotate({ description: "Additional skill folder paths" }),
  reference: Schema.optional(ConfigReference.Info).annotate({
    description: "Named git or local directory references that can be @ mentioned as Scout-backed subagents",
  }),
  watcher: Schema.optional(
    Schema.Struct({
      ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  // User-facing plugin config is stored as Specs; provenance gets attached later while configs are merged.
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPlugin.Spec))),
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(ConfigModelID).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  default_agent: Schema.optional(Schema.String).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'build' if not set or if the specified agent is invalid.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of system username",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        build: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        // primary
        plan: Schema.optional(ConfigAgent.Info),
        build: Schema.optional(ConfigAgent.Info),
        // subagent
        general: Schema.optional(ConfigAgent.Info),
        explore: Schema.optional(ConfigAgent.Info),
        scout: Schema.optional(ConfigAgent.Info),
        // specialized
        title: Schema.optional(ConfigAgent.Info),
        summary: Schema.optional(ConfigAgent.Info),
        compaction: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "Agent configuration, see https://opencode.ai/docs/agents" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        ConfigMCP.Info,
        // Matches the legacy `{ enabled: false }` form used to disable a server.
        Schema.Struct({ enabled: Schema.Boolean }),
      ]),
    ),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  formatter: Schema.optional(ConfigFormatter.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSP.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  layout: Schema.optional(ConfigLayout.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermission.Info),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description: "@deprecated Use 'permission' field instead",
  }),
  attachment: Schema.optional(ConfigAttachment.Info).annotate({
    description: "Attachment processing configuration, including image size limits and resizing behavior",
  }),
  enterprise: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }),
    }),
  ),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: `Maximum lines of tool output before it is truncated and saved to disk (default: ${TOOL_OUTPUT_DEFAULTS.max_lines})`,
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: `Maximum bytes of tool output before it is truncated and saved to disk (default: ${TOOL_OUTPUT_DEFAULTS.max_bytes})`,
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  webfetch: Schema.optional(
    Schema.Struct({
      max_response_bytes: Schema.optional(PositiveInt).annotate({
        description: `Maximum response size in bytes accepted by the webfetch tool. Larger responses are rejected (default: ${WEBFETCH_DEFAULTS.max_response_bytes}).`,
      }),
      default_timeout: Schema.optional(PositiveInt).annotate({
        description: `Timeout in milliseconds used when a webfetch call does not specify one (default: ${WEBFETCH_DEFAULTS.default_timeout}). Bounded by max_timeout.`,
      }),
      max_timeout: Schema.optional(PositiveInt).annotate({
        description: `Hard upper bound in milliseconds for webfetch timeouts, including per-call overrides (default: ${WEBFETCH_DEFAULTS.max_timeout}).`,
      }),
    }),
  ).annotate({
    description:
      "Limits for the webfetch tool. Bounds response size and request timeouts so fetched content stays safe for model context and slow servers cannot hang a turn.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description:
          "Enable automatic compaction when context is full or rejected by the provider for context overflow (default: true).",
      }),
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: true)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description: `Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: ${COMPACTION_DEFAULTS.defaultTailTurns})`,
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: `Token buffer for compaction headroom across all models and context limits (default: ${COMPACTION_DEFAULTS.compactionBuffer}). Clamped to at least the model's maxOutputTokens.`,
      }),
      prune_minimum_tokens: Schema.optional(NonNegativeInt).annotate({
        description: `Minimum token savings required before pruning old tool outputs (default: ${COMPACTION_DEFAULTS.pruneMinimumTokens})`,
      }),
      prune_protect_tokens: Schema.optional(NonNegativeInt).annotate({
        description: `Number of recent tool-output tokens to protect from pruning (default: ${COMPACTION_DEFAULTS.pruneProtectTokens})`,
      }),
      tool_output_max_chars: Schema.optional(NonNegativeInt).annotate({
        description: `Maximum characters of each tool output used during compaction tail size estimation and summarizer context truncation (default: ${COMPACTION_DEFAULTS.toolOutputMaxChars})`,
      }),
      min_preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: `Minimum tokens to preserve from recent turns when auto-calculating the budget (default: ${COMPACTION_DEFAULTS.minPreserveRecentTokens})`,
      }),
      max_preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: `Maximum tokens to preserve from recent turns when auto-calculating the budget (default: ${COMPACTION_DEFAULTS.maxPreserveRecentTokens})`,
      }),
      prune_protected_tools: Schema.optional(Schema.Array(Schema.String)).annotate({
        description: `Tool names whose output is never pruned during compaction (default: ${JSON.stringify(COMPACTION_DEFAULTS.pruneProtectedTools)})`,
      }),
      summary_max_tokens: Schema.optional(NonNegativeInt).annotate({
        description: `Maximum token budget for the compaction summary, passed both as maxOutputTokens to the compaction LLM call and as the target length hint in the summary prompt. Defaults to min(model output limit, ${COMPACTION_DEFAULTS.maxSummaryTokens}).`,
      }),
      reasoning: Schema.optional(Schema.Boolean).annotate({
        description:
          "Allow reasoning/thinking on the compaction summarizer call (default: false). When disabled, reasoning is turned off where supported, otherwise the lowest supported effort tier is selected to limit how much of the summary output budget thinking consumes.",
      }),
      autocontinue: Schema.optional(Schema.Boolean).annotate({
        description:
          "After auto-compaction, inject a synthetic 'Continue' message so the model can proceed (default: true). Only applies to auto compaction, not manual /compact.",
      }),
      context_limit: Schema.optional(NonNegativeInt).annotate({
        description:
          "Explicit context window cap for compaction threshold (clamped to the model's context and input limits). E.g. 200000 triggers compaction when used tokens reach 200000 minus reserved buffer.",
      }),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable OpenTelemetry spans for AI SDK calls (using the 'experimental_telemetry' flag)",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in milliseconds for model context protocol (MCP) requests",
      }),
      predict_next_prompt: Schema.optional(Schema.Boolean).annotate({
        description:
          "After the agent finishes a turn, predict the user's most likely next prompt and surface it as ghost text in the empty TUI input (accept with Tab). Set to false to disable.",
      }),
    }),
  ),
  search: Schema.optional(SearchInfo).annotate({
    description: "Search and semantic search configuration",
  }),
})
  .annotate({ identifier: "Config" })
  .pipe(
    withStatics((s) => ({
      zod: (zod(s) as unknown as z.ZodObject<any>).strict().meta({ ref: "Config" }) as unknown as z.ZodType<
        DeepMutable<Schema.Schema.Type<typeof s>>
      >,
    })),
  )

// Uses the shared `DeepMutable` from `@opencode-ai/core/schema`. See the definition
// there for why the local variant is needed over `Types.DeepMutable` from
// effect-smol (the upstream version collapses `unknown` to `{}`).
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>> & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void, never>[]
  consoleState: ConsoleState
}

export interface Interface {
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Config") {}

function projectConfigFile(dir: string): string {
  const candidates = [
    path.join(dir, "opencode.jsonc"),
    path.join(dir, "opencode.json"),
    path.join(dir, ".opencode", "opencode.jsonc"),
    path.join(dir, ".opencode", "opencode.json"),
    path.join(dir, "config.json"),
  ]
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return path.join(dir, "opencode.json")
}

function globalConfigFile() {
  const candidates = ["opencode.jsonc", "opencode.json", "config.json"].map((file) =>
    path.join(Global.Path.config, file),
  )
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = []): string {
  if (!isRecord(patch)) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in next && next.shell === "") return { ...next, shell: undefined }
  return next
}

export const ConfigDirectoryTypoError = NamedError.create(
  "ConfigDirectoryTypoError",
  z.object({
    path: z.string(),
    dir: z.string(),
    suggestion: z.string(),
  }),
)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const flock = yield* EffectFlock.Service

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: ({ path: string } | { dir: string; source: string }) & {
        allowFile?: boolean
        allowEnv?: boolean
      },
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, allowFile: options.allowFile, allowEnv: options.allowEnv }
            : {
                text,
                type: "virtual",
                dir: options.dir,
                source: options.source,
                allowFile: options.allowFile,
                allowEnv: options.allowEnv,
              },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      const data = ConfigParse.effectSchema(Info, normalizeLoadedConfig(parsed, source), source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://ozgurulukir.github.io/opencode-personal/config.json"
        const updated = text.replace(
          /^\s*\{/,
          '{\n  "$schema": "https://ozgurulukir.github.io/opencode-personal/config.json",',
        )
        yield* fs.writeFileString(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string) {
      log.info("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      // Whitespace-only files parse to undefined and crash effectSchema — treat them as empty.
      if (!text?.trim()) return {} as Info
      return yield* loadConfig(text, { path: filepath })
    })

    const loadGlobal = Effect.fnUntraced(function* () {
      let result: Info = {}
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json")))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.json")))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "opencode.jsonc")))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        const migrated = yield* flock.withLock(
          Effect.tryPromise(async () => {
            const mod = await import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            const { provider, model, ...rest } = mod.default
            const next: Info = { ...result }
            if (provider && model) next.model = `${provider}/${model}`
            next["$schema"] = "https://ozgurulukir.github.io/opencode-personal/config.json"
            const merged = mergeConfig(next, rest)
            // Write to a temp file then rename so a crash cannot leave a truncated config.json.
            const target = path.join(Global.Path.config, "config.json")
            const tmp = `${target}.tmp`
            await fsNode.writeFile(tmp, JSON.stringify(merged, null, 2))
            await fsNode.rename(tmp, target)
            await fsNode.unlink(legacy)
            return merged
          }).pipe(
            Effect.catch((error) => {
              log.warn("legacy config migration failed; keeping legacy file", { error: String(error) })
              return Effect.succeed(null)
            }),
          ),
          "config-toml-migration",
          Global.Path.config,
        )
        if (migrated) result = migrated
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        Effect.tapError((error) =>
          Effect.sync(() => log.error("failed to load global config, using defaults", { error: String(error) })),
        ),
        Effect.orElseSucceed((): Info => ({})),
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      return yield* cachedGlobal
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "OPENCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPlugin.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        const UNSAFE_ENV_KEYS = new Set([
          "NODE_OPTIONS",
          "BASH_ENV",
          "ENV",
          "LD_PRELOAD",
          "LD_LIBRARY_PATH",
          "DYLD_INSERT_LIBRARIES",
          "DYLD_LIBRARY_PATH",
          "PATH",
          "HOME",
          "SHELL",
          "IFS",
          "PYTHONPATH",
          "RUBYOPT",
          "PERL5OPT",
          "GIT_SSH_COMMAND",
          "GIT_EXEC_PATH",
        ])
        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            // One broken well-known provider (offline host, SSRF check failure,
            // malformed remote payload) must not fail the whole config load:
            // catch everything (Effect.promise throws surface as defects, not
            // typed failures) and skip the failing entry.
            // The entry publishes value.token into process.env below
            // (pre-existing behavior; consumed downstream — header substitution
            // resolves from a scoped map, not process.env), so a skip after
            // that write must undo it: drop the key this entry introduced, or
            // restore the value a user (or an earlier well-known entry) had
            // set.
            const setsEnv = /^[A-Z_][A-Z0-9_]*$/.test(value.key) && !UNSAFE_ENV_KEYS.has(value.key)
            const priorEnvValue = setsEnv ? process.env[value.key] : undefined
            const exit = yield* Effect.exit(
              Effect.gen(function* () {
                const url = key.replace(/\/+$/, "")
                // Validate before the env token below is set: an unsafe URL
                // must not leave the token in process.env when this entry is
                // skipped. guardedFetch would re-validate, but by then the
                // mutation has already happened.
                yield* Effect.promise(() =>
                  validateFetchTarget(url, "well-known auth provider URL", { allowLocalhost: true }),
                )
                if (setsEnv) {
                  process.env[value.key] = value.token
                } else {
                  log.warn("ignoring unsafe well-known env key", { key: value.key })
                }
                log.debug("fetching remote config", { url: `${url}/.well-known/opencode` })
                const wellknown = (yield* Effect.promise(() =>
                  safeFetchJson<Record<string, unknown>>(
                    `${url}/.well-known/opencode`,
                    "well-known auth provider metadata",
                    {
                      allowLocalhost: true,
                    },
                  ),
                )) as {
                  config?: Record<string, unknown>
                  remote_config?: unknown
                }
                const remote = yield* Effect.promise(() =>
                  substituteWellKnownRemoteConfig({
                    value: wellknown.remote_config,
                    dir: url,
                    source: `${url}/.well-known/opencode`,
                    provider: { key: value.key, token: value.token },
                  }),
                )
                const fetchedConfig = remote
                  ? ((yield* Effect.promise(async () => {
                      log.debug("fetching remote config", { url: remote.url })
                      const data = await safeFetchJson<unknown>(remote.url, "well-known remote_config.url", {
                        headers: remote.headers,
                        allowLocalhost: true,
                      })
                      return isRecord(data) && isRecord(data.config) ? data.config : data
                    })) as Record<string, unknown>)
                  : {}
                const remoteConfig = mergeConfig(wellknown.config ?? {}, fetchedConfig as Info)
                if (!remoteConfig.$schema)
                  remoteConfig.$schema = "https://ozgurulukir.github.io/opencode-personal/config.json"
                const source = `${url}/.well-known/opencode`
                const next = yield* loadConfig(JSON.stringify(remoteConfig), {
                  dir: path.dirname(source),
                  source,
                  // Remote-sourced config must not let its body read local files
                  // or environment variables.
                  allowFile: false,
                  allowEnv: false,
                })
                yield* merge(source, next, "global")
                log.debug("loaded remote config from well-known", { url })
              }).pipe(Effect.withSpan("Config.loadWellKnownConfig")),
            )
            if (Exit.isFailure(exit)) {
              if (setsEnv) {
                if (priorEnvValue === undefined) delete process.env[value.key]
                else process.env[value.key] = priorEnvValue
              }
              log.warn("failed to load well-known provider config, skipping", {
                url: key,
                error: String(Cause.squash(exit.cause)),
              })
            }
          }
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            // The org-name lookup for console state runs concurrently with
            // the config/token fetch and carries its own catch: a failure
            // there must not abort the token/remote-config load. catchCauseIf
            // (not catch) so defects degrade too, while interrupts propagate.
            const [configOpt, tokenOpt, activeOrg] = yield* Effect.all(
              [
                accountSvc.config(accountID, orgID),
                accountSvc.token(accountID),
                accountSvc.activeOrg().pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    () => Effect.succeed(Option.none()),
                  ),
                ),
              ],
              { concurrency: 3 },
            )
            if (Option.isSome(activeOrg)) activeOrgName = activeOrg.value.org.name
            if (Option.isSome(tokenOpt)) {
              process.env["OPENCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("OPENCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
                // Remote-sourced config is untrusted: never let its body read
                // local files or environment variables.
                allowFile: false,
                allowEnv: false,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) => {
              log.debug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              })
              return Effect.void
            }),
          )
        }

        const global = yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.OPENCODE_CONFIG) {
          yield* merge(Flag.OPENCODE_CONFIG, yield* loadFile(Flag.OPENCODE_CONFIG))
          log.debug("loaded custom config", { path: Flag.OPENCODE_CONFIG })
        }

        if (!Flag.OPENCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files("opencode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file), "local")
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.OPENCODE_CONFIG_DIR) {
          log.debug("loading config from OPENCODE_CONFIG_DIR", { path: Flag.OPENCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void, never>[] = []

        for (const dir of directories) {
          if (dir.endsWith(".opencode") || dir === Flag.OPENCODE_CONFIG_DIR) {
            for (const file of ["opencode.json", "opencode.jsonc"]) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const dep = yield* npmSvc
            .install(dir, {
              add: [
                {
                  name: "@opencode-ai/plugin",
                  // This fork does not publish @opencode-ai/plugin to npm, so pinning
                  // InstallationVersion fails for local (0.0.0-*) and personal CalVer builds.
                  version: undefined,
                },
              ],
            })
            .pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Exit.isFailure(exit)
                  ? Effect.sync(() => {
                      log.warn("background dependency install failed", { dir, error: String(exit.cause) })
                    })
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.forkDetach,
            )
          deps.push(dep)

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.load(dir)))
          result.agent = mergeDeep(result.agent ?? {}, yield* Effect.promise(() => ConfigAgent.loadMode(dir)))
          // Auto-discovered plugins under `.opencode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.OPENCODE_CONFIG_CONTENT) {
          const source = "OPENCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.OPENCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          log.debug("loaded custom config from OPENCODE_CONFIG_CONTENT")
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of ["opencode.json", "opencode.jsonc"]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.OPENCODE_PERMISSION) {
          let envPermission: unknown
          try {
            envPermission = JSON.parse(Flag.OPENCODE_PERMISSION)
          } catch (error) {
            log.warn("ignoring malformed OPENCODE_PERMISSION env var: not valid JSON", {
              error: String(error),
            })
          }
          if (isRecord(envPermission)) {
            result.permission = mergeDeep(result.permission ?? {}, envPermission as NonNullable<Info["permission"]>)
          } else if (envPermission !== undefined) {
            log.warn("ignoring OPENCODE_PERMISSION env var: not a JSON object")
          }
        }

        if (result.tools) {
          const perms = toolsToPermissions(result.tools, { foldEdit: true })
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) result.username = os.userInfo().username

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.OPENCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.OPENCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(AppFileSystem.Service, fs),
    )

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        return yield* loadInstanceState(ctx).pipe(Effect.orDie)
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      yield* invalidateGlobal
      yield* InstanceState.invalidate(state)
    })

    // Write via a unique O_EXCL temp + rename so a crash cannot leave a truncated
    // config and concurrent writers never share a temp name. Failed writes clean
    // up their temp file; stale ones from hard crashes are swept on later writes.
    const writeFileAtomic = Effect.fn("Config.writeFileAtomic")(function* (file: string, content: string) {
      yield* fs.writeFileStringAtomic(file, content).pipe(Effect.orDie)
    })

    // Shared write path for update/updateGlobal: read → normalize empty file → merge → serialize → changed-detect → write → invalidate.
    // Empty files are treated as "{}" — otherwise "" feeds ConfigParse.jsonc and crashes on undefined.
    const writeConfigFile = Effect.fn("Config.writeConfigFile")(function* (
      file: string,
      patch: Info,
      options: { schema?: string } = {},
    ) {
      let before = (yield* readConfigFile(file)) ?? "{}"
      if (before.trim() === "" || before.trim() === "{}") before = "{}"

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.effectSchema(Info, ConfigParse.jsonc(before, file), file)
        const merged = mergeDeep(writable(existing), patch)
        if (options.schema && !merged.$schema) {
          merged.$schema = options.schema
        }
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* writeFileAtomic(file, serialized)
        next = merged
      } else {
        const updated = patchJsonc(before, patch)
        next = ConfigParse.effectSchema(Info, ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* writeFileAtomic(file, updated)
      }

      if (changed) yield* invalidate()
      return { info: next, changed }
    })

    const update = Effect.fn("Config.update")(function* (config: Info) {
      const dir = yield* InstanceState.directory
      const file = projectConfigFile(dir)
      return yield* writeConfigFile(file, writable(config), {
        schema: "https://ozgurulukir.github.io/opencode-personal/config.json",
      })
    })

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      return yield* writeConfigFile(file, writableGlobal(config))
    })

    return Service.of({
      get,
      getGlobal,
      getConsoleState,
      update,
      updateGlobal,
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
)

export * as Config from "./config"
