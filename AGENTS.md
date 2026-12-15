# AGENTS.md

- **Origin & fork invariant:** `ozgurulukir/opencode-personal` (default branch `main`, independent fork of `anomalyco/opencode`). Keep all workflows, scripts, installers, and source scoped to `ozgurulukir/opencode-personal` (`./github` for the GitHub Action, `github.repository == 'ozgurulukir/opencode-personal'` or `needs.<job>.result == 'success'` for workflow guards) — never introduce `anomalyco/opencode` or `sst/opencode`.
- **Execution:** Use parallel tools whenever applicable. Execute requested actions directly unless blocked by missing info or safety/irreversibility.
- **Documentation integrity:** Verify cited paths, symbols, and counts against the codebase before relying on or editing any `AGENTS.md` (code wins over docs). Use exact-string replacements when editing `AGENTS.md` so managed blocks (`gitnexus`, `turborepo`) stay intact.

## Workspace & Setup

Bun workspace monorepo (`packages/*`, `packages/sdk/js`, `github`; catalog pins in `bun.lock`, `workspace:*` links, `patchedDependencies` in `patches/`).

- **Absent paths:** `slack`, `enterprise`, `llm`, `function`, `http-recorder`, `console/*`, `desktop`, `extensions/zed`, and `sdks/vscode` are deleted. `github/` is a workspace-member GitHub Action (single root `bun.lock`; `@opencode-ai/sdk` resolves to the vendored `packages/sdk/js`).
- **Install:** `bun install` resolves workspace links, catalog versions, and patches.
- **Bulk dependency updates:** `bun run script/check-updates.ts` (`--apply`, `--apply --install`), then `bun run --cwd packages/opencode typecheck` to catch minor-version export removals. Skips `catalog:`, `workspace:*`, `npm:`, `github:`, `file:`, and `https:` refs.

## Package & Subsystem Guides

Read the nearest guide when working in a package or performance-sensitive area:

| Trigger / Scope                                            | Guide                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------ |
| Core CLI, Effect v4 services, prompts, DB, compiled binary | [packages/opencode/AGENTS.md](packages/opencode/AGENTS.md)   |
| Web app, SolidJS store, V2 sync, i18n, browser automation  | [packages/app/AGENTS.md](packages/app/AGENTS.md)             |
| Shared UI components, theme, co-located tests, Storybook   | [packages/ui/AGENTS.md](packages/ui/AGENTS.md)               |
| Rust/WASM diff package & boundary casts                    | [packages/diff-wasm/AGENTS.md](packages/diff-wasm/AGENTS.md) |
| Docs site (Astro/Starlight, EN + TR parity)                | [packages/web/AGENTS.md](packages/web/AGENTS.md)             |
| Performance micro-optimizations (`createMemo`, UI loops)   | [.jules/bolt.md](.jules/bolt.md)                             |

## Development, Build & SDK

- **Dev servers:** `bun run dev` (`opencode`), `bun run dev:web` (`app`), `bun run dev:storybook` (`storybook`).
- **Compiled binary:** `bun run --cwd packages/opencode build -- --single` (`packages/opencode/script/build.ts`, embeds wasm and `libopentui.so`).
- **WASM prerequisite (`packages/diff-wasm`):** `pkg/` is gitignored; on a fresh clone run `cd packages/diff-wasm && bun run build:wasm` (requires Rust + `wasm-pack`) before typechecking `opencode` or running `bun typecheck` (`turbo --force` does not rebuild gitignored `pkg/`).
- **JS SDK regeneration (`./packages/sdk/js/script/build.ts`):** Generates a single v2 client at `packages/sdk/js/src/v2/gen/` (root `@opencode-ai/sdk` re-exports v2 and resolves live from `src/*.ts`; workspace-member `github/` calls legacy-compatible `client.session.*` over v2 against the same vendored client). SDK tests live in `packages/opencode/test/server/`.
- **Post-regen verification:** Server schema, config, or bus-event changes affect both `opencode` and `packages/app`. Regenerate the SDK, clear stale incremental caches (`packages/app/node_modules/.ts-dist/`, `packages/sdk/js/tsconfig.tsbuildinfo`), and run `bun typecheck` in **both** `packages/opencode` and `packages/app`.

## Testing, Type Checking & Linting

- **Type checking:** Run `bun typecheck` from package directories (or `bun run typecheck` at root). Never invoke `tsc` directly; `.husky/pre-push` validates the Bun version against `packageManager` and runs `bun typecheck` across all packages. Trust `bun typecheck` (`tsgo`) over LSP `@/` alias false positives. Note `tsgo` can skip parameters under conditional types in parameter positions (`@openauthjs/openauth` precedent).
- **Linting:** `bun run lint` (`oxlint`) reports `no-unused-vars` as warnings (~268 pre-existing), so a green exit does not guarantee zero leftover imports — grep lint output for `no-unused-vars` and `: error ` when verifying cleanups.
- **Testing:** Never run `bun test` from repo root (`do-not-run-tests-from-root`); run from package directories (`packages/<name>/test/`, except `packages/ui` which co-locates tests in `src/components/`). Test real implementations without mocks; prefer Effect layer injection over `mock.module()` (which persists across files even after `mock.restore()`). Run the full package suite after changes since shared state can cause order-dependent failures.

## Technologies

- **Runtime & orchestration:** Bun `1.4.5` (`packageManager`; catalog pins the whole Effect stack — `effect`, `@effect/platform-node`, `@effect/opentelemetry` — to `4.0.0-beta.107`; the former `@effect/platform-node-shared` override is gone because `^4.0.0-beta.107` now resolves within the aligned stack) + Turbo.
- **Backend:** Effect `4.0.0-beta.107` (`effect/unstable/httpapi` + `Schema` at API boundaries; Hono only in shims; `zod` for config, skill frontmatter, and SDK-client boundaries) + Drizzle ORM (beta).
- **Frontend & TUI:** SolidJS, OpenTUI, Astro/Starlight (`packages/web`).

## Code Style & Engineering Rules

- **Cohesion & control flow:** Keep logic cohesive without preemptive single-use helper extraction. Prefer `const`, ternaries, and early returns over `let` and `else`; inline single-use bindings; use dot notation over unnecessary destructuring; prefer functional array methods with type guards, Bun APIs (`Bun.file()`), and type inference. Use Effect error channels or `safeCatch` instead of `try`/`catch`. In `.tsx`, use `Array<T>()` or `[] as T[]` (`new Array<T>()` parses as JSX).
- **State machines & reducers:** `.shared.ts` modules export deterministic, side-effect-free pure functions. High-frequency reducers (e.g. `session-data.ts`) may mutate caller-owned state in-place when free of I/O and shared state.
- **Type casts:** Keep `as any` out of new code; use narrowing, index signatures, `as unknown as Target` with a compatibility comment at library boundaries, or `@ts-expect-error` with an explanatory comment for library type bugs.
- **Refactoring & tests:** Write characterization tests locking existing behavior before splitting any file. Decompose god functions into small single-responsibility modules first. Prefer manual edits or `ast-grep` over `sed`. Update stale `"BUG:"` comments in tests to describe verified behavior when checking reviews.
- **Selective JSDoc:** Add JSDoc only for complex algorithms (50+ lines / high cognitive complexity) or non-obvious invariants and side effects; skip self-documenting helpers.
- **Drizzle schemas:** Use `snake_case` field names in `*.sql.ts` so column names require no string overrides.

## Git, Bun & Environment Notes

- **Git & PR workflow:** Squash-merged branches require `git branch -D`; `gh pr merge --squash --delete-branch` produces no output on success (verify via `gh pr view <n>`). Rebase remaining branches onto `main` after sequential squash merges, and branch cleanly from `main` to avoid stale-base diffs.
- **Upstream checks:** Before debugging puzzling behavior, search `anomalyco/opencode` — upstream fixes may not yet be ported to this fork.
- **Lockfile & `node_modules` traps:** Revert unintended `bun.lock` churn unless updating deps (`github:` branch refs legitimately resolve to moving tips; restore via `git show HEAD:bun.lock` + reinstall rather than editing hashes). If `patchedDependencies` or version bumps split the module graph (`[BrandedRenderable]` or missing-member errors in `tsgo`), delete stale `node_modules/.bun/<pkg>@*` or wipe all `node_modules` and re-run `bun install`.
- **UI spinners:** Three independent spinner systems coexist: TUI (`component/spinner.tsx` + `ui/spinner-config.ts`), web (`packages/ui/src/components/spinner.tsx`), and CLI (`@clack/prompts`).
- **PowerShell 5.1:** Pass `-Encoding UTF8` to `Get-Content` / `Select-String` when inspecting non-ASCII characters (e.g. `—`).

## Code Navigation (`typegraph-mcp` & GitNexus)

- Use `ts_*` MCP tools (`ts_find_symbol`, `ts_definition`, `ts_references`, `ts_type_info`, `ts_navigate_to`, `ts_trace_chain`, `ts_blast_radius`, `ts_module_exports`, `ts_dependency_tree`, `ts_dependents`, `ts_import_cycles`, `ts_shortest_path`, `ts_subgraph`, `ts_module_boundary`) for TypeScript symbol navigation before reading full files. Prefer composition roots/routers over barrel `index.ts` files.
- Use `rg` for non-TS assets, broad text discovery, and exact strings.
- GitNexus `detect_changes` marks every symbol in a modified file as `touched` (file-granular); cross-check `git diff` before attributing changes to unedited symbols.

<!-- gitnexus:start -->

# GitNexus — Code Intelligence

This project is indexed by GitNexus as **opencode-personal** (60209 symbols, 168291 relationships, 1343 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact analysis before editing.** Use `impact({target: "symbolName", direction: "upstream"})` (MCP) or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .` (CLI fallback); report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- **MUST warn the user** if impact analysis returns HIGH or CRITICAL risk before proceeding with edits.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- When exploring unfamiliar code, use `query({search_query: "concept"})` to find execution flows instead of grepping. It returns process-grouped results ranked by relevance.
- When you need full context on a specific symbol — callers, callees, which execution flows it participates in — use `context({name: "symbolName"})`.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource                                           | Use for                                  |
| -------------------------------------------------- | ---------------------------------------- |
| `gitnexus://repo/opencode-personal/context`        | Codebase overview, check index freshness |
| `gitnexus://repo/opencode-personal/clusters`       | All functional areas                     |
| `gitnexus://repo/opencode-personal/processes`      | All execution flows                      |
| `gitnexus://repo/opencode-personal/process/{name}` | Step-by-step execution trace             |

## CLI

| Task                                         | Read this skill file                               |
| -------------------------------------------- | -------------------------------------------------- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md`       |
| Blast radius / "What breaks if I change X?"  | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?"             | `.claude/skills/gitnexus-debugging/SKILL.md`       |
| Rename / extract / split / refactor          | `.claude/skills/gitnexus-refactoring/SKILL.md`     |
| Tools, resources, schema reference           | `.claude/skills/gitnexus-guide/SKILL.md`           |
| Index, status, clean, wiki CLI commands      | `.claude/skills/gitnexus-cli/SKILL.md`             |

## Notes

- ripgrep's `-r` flag is `--replace`, NOT "recursive": `rg -rn "<pattern>" <path>` silently rewrites every match in the OUTPUT to the replacement (`n`) while lines/line-numbers still print — the output looks like corrupted file content and is easy to misread as what the file says. Use `rg -n` for line numbers; ripgrep already searches recursively.

<!-- gitnexus:end -->

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
