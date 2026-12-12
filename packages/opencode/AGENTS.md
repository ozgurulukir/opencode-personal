# opencode package guide

This package follows the root [AGENTS.md](../../AGENTS.md) for general repo rules (style, testing, typecheck, technologies).

This file covers package-specific conventions only.

## Subsystem guides

Read the nearest nested guide before modifying a subsystem:

| Area                                            | Guide                                                                                                                                                                                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session, compaction, prompts                    | [src/session/AGENTS.md](src/session/AGENTS.md)                                                                                                                                                                                                                                     |
| V2 session read model & subagent                | [src/v2/AGENTS.md](src/v2/AGENTS.md)                                                                                                                                                                                                                                               |
| Agent permissions & nesting                     | [src/agent/AGENTS.md](src/agent/AGENTS.md)                                                                                                                                                                                                                                         |
| Permission rules & evaluation                   | [src/permission/AGENTS.md](src/permission/AGENTS.md)                                                                                                                                                                                                                               |
| Tools, truncation, SSRF                         | [src/tool/AGENTS.md](src/tool/AGENTS.md)                                                                                                                                                                                                                                           |
| Skills & zvec auto-match                        | [src/skill/AGENTS.md](src/skill/AGENTS.md)                                                                                                                                                                                                                                         |
| Providers & transforms                          | [src/provider/AGENTS.md](src/provider/AGENTS.md)                                                                                                                                                                                                                                   |
| MCP & LSP                                       | [src/mcp/AGENTS.md](src/mcp/AGENTS.md), [src/lsp/AGENTS.md](src/lsp/AGENTS.md)                                                                                                                                                                                                     |
| Plugins, storage, sync, snapshot, search, share | [src/plugin/AGENTS.md](src/plugin/AGENTS.md), [src/storage/AGENTS.md](src/storage/AGENTS.md), [src/sync/AGENTS.md](src/sync/AGENTS.md), [src/snapshot/AGENTS.md](src/snapshot/AGENTS.md), [src/search/AGENTS.md](src/search/AGENTS.md), [src/share/AGENTS.md](src/share/AGENTS.md) |
| CLI, `run` scrollback, TUI                      | [src/cli/AGENTS.md](src/cli/AGENTS.md), [src/cli/cmd/run/AGENTS.md](src/cli/cmd/run/AGENTS.md), [src/cli/cmd/tui/AGENTS.md](src/cli/cmd/tui/AGENTS.md)                                                                                                                             |
| Server & HttpApi routes                         | [src/server/AGENTS.md](src/server/AGENTS.md), [src/server/routes/instance/httpapi/AGENTS.md](src/server/routes/instance/httpapi/AGENTS.md)                                                                                                                                         |
| Test fixtures & Effect helpers                  | [test/AGENTS.md](test/AGENTS.md)                                                                                                                                                                                                                                                   |

## Prompt architecture

System prompt uses a **shared core + provider delta** structure:

- `session/prompt/core.txt` — universal identity, tone, task workflow, conventions, code style, system tags, instruction priority (82 lines)
- `session/prompt/delta-*.txt` — provider-specific additions only (anthropic, beast, codex, default, deepseek, gemini, glm, gpt, kimi, qwen, trinity)
- `session/system.ts:provider(model)` returns `[PROMPT_CORE, delta]`; `matchDelta(model)` selects the delta by model API ID

**Assembly flow** (`session/llm.ts:130-199`):

1. `prefix` = core + delta (cacheable, stable across turns for same model; resolved at `llm.ts:135` from `agent.prompt ?? SystemPrompt.provider(model).prefix`)
2. `suffix` = environment + skills + structured-output hint + user system (dynamic, session-specific; built via `assemblePromptSuffix` in `session/loop/run-loop.ts`)
3. Plugin transform hook may mutate `{system}`; an emptied prefix is restored and a mutated prefix is warned (`llm.ts:140-152`)

**Known limitations (documented, not bugs to fix here):**

- For `{type:"instructions"}` providers (OpenAI OAuth), `LLM.run` joins prefix+suffix into a single `options.instructions` string (and `workflowModel.systemPrompt` for DWS workflow models), so the cacheable prefix boundary is lost on those paths.
- `input.agent.prompt` (`llm.ts:135`) overrides the core+delta prefix entirely — it bypasses provider delta tuning and the cacheable prefix.

**AGENTS.md injection** (`session/loop/run-loop.ts:302-337`):

- `instruction.system()` resolves project/global AGENTS.md/CLAUDE.md and configured local paths on every `runLoop` iteration; local file contents use an mtime-based cache and configured remote URLs use a 60-second cache
- Content is wrapped in `<instructions source="path">` tags and prepended as a **user message** (not system prompt)
- Follows Claude Code / Codex CLI Instruction Hierarchy pattern: system prompt (priority 0) > AGENTS.md (priority 10)
- AGENTS.md cannot override core safety rules

**XML section markers** (consistent semantics, do not mix):

- `<environment>` — runtime context (working dir, platform, date)
- `<skills>` — available skills catalog (verbose in system prompt, brief in skill tool description). When `skills.autoMatch` is enabled, only the top-matching skills are shown instead of the full catalog.
- `<instructions source="...">` — persistent project rules (AGENTS.md, CLAUDE.md)
- `<system-reminder>` — transient status notifications (plan mode, build switch, max steps)

**Conditional prompts** (injected into user/assistant messages, not system):

- `plan.txt` — read-only plan mode reminder (`<system-reminder>` wrapped, user message)
- `build-switch.txt` — plan-to-build transition (`<system-reminder>` wrapped, user message)
- `max-steps.txt` — tool disable on step limit (raw text, assistant message)

**Compaction**: AGENTS.md is never affected by compaction — it is re-read from disk and re-injected on every LLM API call. Only stored DB messages (actual user prompts and assistant replies) are compacted.

## Database

- **Schema**: Drizzle schema lives in `src/**/*.sql.ts`.
- **Naming**: tables and columns use snake_case; join columns are `<entity>_id`; indexes are `<table>_<column>_idx`.
- **Migrations**: generated by Drizzle Kit using `drizzle.config.ts` (schema: `./src/**/*.sql.ts`, output: `./migration`).
- **Command**: `bun run db generate --name <slug>`.
- **Output**: creates `migration/<timestamp>_<slug>/migration.sql` and `snapshot.json`.
- **Tests**: migration tests should read the per-folder layout (no `_journal.json`).

## Development server

- Running `bun dev` from `packages/opencode` starts the live interactive TUI. Do not run it as a blocking foreground command when you need to inspect the result.
- Start it in `tmux` instead: `tmux new-session -d -s opencode-dev 'bun dev'`.
- Capture the current TUI output with: `tmux capture-pane -pt opencode-dev`.
- Stop the session explicitly when done: `tmux kill-session -t opencode-dev`.

## Local build & install

Build the standalone compiled binary from source (Bun `compile` mode):

```bash
bun run build -- --single --skip-install --skip-embed-web-ui
```

- `--single`: build only the current platform (e.g. `dist/opencode-linux-x64/bin/opencode`); the default builds all 12 targets.
- `--skip-install`: skip reinstalling multi-arch native deps (`@opentui/core`, `@parcel/watcher`).
- `--skip-embed-web-ui`: skip bundling the embedded web UI (TUI-only, faster).
- A `--version` smoke test runs automatically for the current-platform binary.

Install it system-wide alongside the npm release by symlinking under a different name so it does not shadow the released `opencode`:

```bash
ln -sf "$PWD/dist/opencode-linux-x64/bin/opencode" ~/.local/bin/opencode-dev
```

Renaming the binary does not affect the runtime — channel/DB/data-dir are build-time baked (`OPENCODE_CHANNEL` define), not derived from the binary name. A local build uses channel `local`, so it reads/writes `opencode-local.db` (separate from the npm release's `opencode.db`). Re-running `bun run build -- --single ...` refreshes `opencode-dev` automatically since the symlink points at the fixed `dist/...` path.

- Build-time pre-bundle entrypoints must live under the project tree: Bun resolves bare imports relative to the entry file, not the cwd, so a `mkdtemp(os.tmpdir())` entry fails with "Could not resolve" on workspace deps. `script/build.ts` stages the tree-sitter worker source under `packages/opencode/` for this reason.
- **Compiled-binary tree-sitter worker & native lib**: Bun `compile` mode cannot load `files`-map virtual entries as `Worker` scripts, and `Bun.build` plugins (`onResolve`/`onLoad`) only intercept static imports — patch dynamic imports in source before `Bun.build()`. `script/build.ts` pre-bundles `parser.worker.js` (inlining `web-tree-sitter` and its wasm bytes via `Parser.init({ wasmBinary })`) as an `embedded:ts-worker-bundle` text module; `src/util/ts-worker.ts` extracts it to the data dir (`parser.worker.bundle-<WORKER_BUNDLE_VERSION>.js`) and sets `OTUI_TREE_SITTER_WORKER_PATH` at boot. `src/util/opentui-lib.ts` resolves `libopentui.so` for compile vs dev mode. Keep `web-tree-sitter` pinned to the version `@opentui/core`'s worker glue was bundled against (0.25.10 for 0.9.17 — Dependabot ignores it; a newer wasm makes `Parser.init` fail and highlighting silently falls back to plain text). On `@opentui/core` upgrades, re-check that pairing, bump `WORKER_BUNDLE_VERSION`, and rebuild.
- **Debugging raw markdown / silent binary exit**: Both `<markdown>` and `<code filetype="markdown">` TUI branches (`OPENCODE_EXPERIMENTAL_MARKDOWN` defaults true) need the tree-sitter worker; `@opentui/core` `highlightOnce` swallows `Parser.init` errors into `{ error }`, which `startHighlight` ignores (`highlights ?? []` → plain text). In compiled ESM binaries, `Bun.write({ append: true })` and `require("fs")` fail — use top-level `import { appendFileSync } from "fs"`. If a compiled binary TUI renders then exits cleanly with code 0 (`worker shutting down` in logs) after a branch switch/rollback, stale `node_modules` left duplicate `@opentui/core` or `solid-js` copies embedded at build time — delete all `node_modules` across root and `packages/*`, run `bun install`, and rebuild.

## CLI Event Loop Architecture

### LoopContext Interface Pattern

The event loop (`cli/cmd/run/event-loop.ts`) uses a `LoopContext` interface to carry state and dependencies:

```ts
export type LoopContext = {
  emit: (type: string, data: Record<string, unknown>) => boolean
  toggles: Map<string, boolean>
  args: { format?: string; thinking?: boolean; "dangerously-skip-permissions"?: boolean }
  sessionID: string
  tool: (part: ToolPart) => Promise<void>
  toolError: (part: ToolPart) => Promise<void>
  client: OpencodeClient
}
```

**Benefits:**

- Handlers are pure functions: `function handleX(ctx: LoopContext, event: Event)`
- Easy to test: construct `LoopContext` with stubbed `emit`, `tool`, `client`
- Dependencies are explicit, not imported globally

### FooterOutput Contract

The session-data reducer produces two outputs per event:

- `StreamCommit[]`: append-only scrollback entries (text, tool, error)
- `FooterOutput`: status bar patches and view transitions (permission, question)

```ts
export type FooterOutput = {
  patch?: FooterPatch
  view?: FooterView
  subagent?: FooterSubagentState
}

// Handler signature: mutates data in-place, returns footer update
export function syncPermission(data: SessionData, part: ToolPart): FooterOutput | undefined
```

**Key insight:** Footer updates are **optional** (`undefined` if no change) and **separate** from scrollback commits. This allows the footer to update without re-rendering the entire scrollback.

### Characterization Test Strategy

Private/internal functions (e.g., `reduceSessionData`, `flushInterrupted`, `pickBlockerView`) are tested directly via **characterization tests**:

```ts
// test/cli/cmd/run/session-data.characterization.test.ts
import { reduceSessionData, flushInterrupted, pickBlockerView } from "../../../../src/cli/cmd/run/session-data"

test("flushInterrupted marks all in-flight parts as interrupted", () => {
  const data = createSessionData({ sessionID: "ses_test" })
  const commits: SessionCommit[] = []
  // ... setup in-flight parts
  flushInterrupted(data, commits)
  expect(commits).toHaveProperty("interrupted", true)
})
```

**When to use:**

- Refactoring private functions with no existing test coverage
- Locking down behavior before extraction
- Documenting edge cases that the public API doesn't expose

**Not for:**

- Testing implementation details that may change
- Replacing integration tests for public APIs

## Testing

### Order-dependent failures

Many tests pass in isolation but fail in the full suite due to shared state or global mock leakage. This is documented in the root [AGENTS.md](../../AGENTS.md#testing). Always run the full test suite after changes.

### Effect race conditions in tests

When testing Effect code that registers concurrent operations (e.g., multiple permission requests), `waitForPending(N)` may observe fewer than `N` registered requests because `Effect.forkScoped` does not guarantee immediate registration. Insert `yield* Effect.yieldNow` before the wait to allow pending effects to register. See `test/permission/next.test.ts` for the pattern.

## Module shape

Do not use `export namespace Foo { ... }` for module organization. It is not
standard ESM, it prevents tree-shaking, and it breaks Node's native TypeScript
runner. Use flat top-level exports combined with a self-reexport at the bottom
of the file:

```ts
// src/foo/foo.ts
export interface Interface { ... }
export class Service extends Context.Service<Service, Interface>()("@opencode/Foo") {}
export const layer = Layer.effect(Service, ...)
export const defaultLayer = layer.pipe(...)

export * as Foo from "./foo"
```

Consumers import the namespace projection:

```ts
import { Foo } from "@/foo/foo"

yield * Foo.Service
Foo.layer
Foo.defaultLayer
```

Namespace-private helpers stay as non-exported top-level declarations in the
same file — they remain inaccessible to consumers (they are not projected by
`export * as`) but are usable by the file's own code.

## When the file is an `index.ts`

If the module is `foo/index.ts` (single-namespace directory), use `"."` for
the self-reexport source rather than `"./index"`:

```ts
// src/foo/index.ts
export const thing = ...

export * as Foo from "."
```

## Multi-sibling directories

For directories with several independent modules (e.g. `src/session/`,
`src/config/`), keep each sibling as its own file with its own self-reexport,
and do not add a barrel `index.ts`. Consumers import the specific sibling:

```ts
import { SessionRetry } from "@/session/retry"
import { SessionStatus } from "@/session/status"
```

Barrels in multi-sibling directories force every import through the barrel to
evaluate every sibling, which defeats tree-shaking and slows module load.

## opencode Effect rules

Use these rules when writing or migrating Effect code.

## Core

- Use `Effect.gen(function* () { ... })` for composition.
- Use `Effect.fn("Domain.method")` for named/traced effects and `Effect.fnUntraced` for internal helpers.
- `Effect.fn` / `Effect.fnUntraced` accept pipeable operators as extra arguments, so avoid unnecessary outer `.pipe()` wrappers.
- Use `Effect.callback` for callback-based APIs.
- Use `Effect.void` instead of `Effect.succeed(undefined)` or `Effect.succeed(void 0)`.
- Prefer `DateTime.nowAsDate` over `new Date(yield* Clock.currentTimeMillis)` when you need a `Date`.

## Module conventions

- In `src/config`, follow the existing self-export pattern at the top of the file (for example `export * as ConfigAgent from "./agent"`) when adding a new config module.

## Schemas and errors

- Use `Schema.Class` for multi-field data.
- Use branded schemas (`Schema.brand`) for single-value types.
- Use `Schema.TaggedErrorClass` for typed errors.
- Use `Schema.Defect` instead of `unknown` for defect-like causes.
- In `Effect.gen` / `Effect.fn`, prefer `yield* new MyError(...)` over `yield* Effect.fail(new MyError(...))` for direct early-failure branches.
- `Option.getOrElse(() => defaultValue)` already returns a non-nullable value — the `?? defaultValue` fallback after it is dead code. This pattern was copy-pasted across `grep.ts` and `glob.ts`.

## Runtime vs InstanceState

- Use `makeRuntime` (from `src/effect/run-service.ts`) for all services. It returns `{ runPromise, runFork, runCallback }` backed by a shared `memoMap` that deduplicates layers.
- Use `InstanceState` (from `src/effect/instance-state.ts`) for per-directory or per-project state that needs per-instance cleanup. It uses `ScopedCache` keyed by directory — each open project gets its own state, automatically cleaned up on disposal.
- If two open directories should not share one copy of the service, it needs `InstanceState`.
- Do the work directly in the `InstanceState.make` closure — `ScopedCache` handles run-once semantics. Don't add fibers, `ensure()` callbacks, or `started` flags on top.
- Use `Effect.addFinalizer` or `Effect.acquireRelease` inside the `InstanceState.make` closure for cleanup (subscriptions, process teardown, etc.).
- Use `Effect.forkScoped` inside the closure for background stream consumers — the fiber is interrupted when the instance is disposed.
- To make a service's `init()` non-blocking, fork `InstanceState.get(state)` at the `init()` call site (e.g. `Effect.forkIn(scope)`), not by forking work inside the `InstanceState.make` closure. Forking inside the closure leaves state incomplete for other methods that read it.
- `src/project/bootstrap.ts` already wraps every service `init()` in `Effect.forkDetach`, so `init()` is fire-and-forget in production. Keep `init()` methods synchronous internally; the caller controls concurrency.
- **Split error-prone resources into separate InstanceState.** If a single `InstanceState<State, Error, ...>` holds a resource whose methods return `Effect<A, Error>` (e.g., `ZvecIndex`), the `Error` type pollutes all methods that read from that state. Fix: put the error-prone resource in its own `InstanceState` and compose them. See `skill/index.ts` for the pattern — `ZvecIndex` lives in its own `InstanceState`, separate from the skill metadata state.

## Formatter plugin

- `enabled()` is memoized at the caller (`getCommand` in `format/index.ts` caches per formatter name in `commands[]`). Individual formatters run at most once per instance; internal caching is dead code.
- `Filesystem.findUp` accepts `string | string[]`. The array overload returns ALL matches across all directories in traversal order. Batching is NOT semantically equivalent to looping per name when the loop only inspects `found[0]` (closest match per name) — batching iterates every match. Only batch when the loop logic is identical for all targets.

## Effect v4 beta API

- `Effect.fork` and `Effect.forkDaemon` do not exist. Use `Effect.forkIn(scope)` to fork a fiber into a specific scope.
- For fiber error handling in `FiberMap`, use `Effect.tapError` (observe + propagate) instead of `Effect.catch` (swallow). The error propagates, the fiber fails, and FiberMap auto-removes it. See `control-plane/workspace.ts`.
- `Effect.catchAll` is renamed to `Effect.catch` in v4. Signature is the same: `Effect.catch(f: (e: E) => Effect<A2, E2, R2>)`. Using the v3 name fails typecheck with "Property 'catchAll' does not exist".
- In `Effect.gen` / `Effect.fn`, the `Effect.catch` callback must return an `Effect` — wrap `Effect.succeed(undefined)` / `Effect.void` directly, never the bare value (the type signature requires it).
- `Effect.tryPromise` with a `catch` callback transforms the caught error into the error channel type. The catch callback returns a value (not an Effect) — that value becomes the error. To recover from the error, chain `.pipe(Effect.catch(() => Effect.void))` after `Effect.tryPromise`. This is the canonical pattern for "try an async fn, log on failure, continue" in Effect v4. See `plugin/index.ts:275-284`.
- `Effect.runPromiseExit()` returns `Promise<Exit>`, NOT an Effect — do NOT use `.pipe()` on the result. For error handling, use `.catch()` on the Promise or wrap the Effect before running.
- `Effect.orDie` converts `Effect.fail` to a defect (untracked). Tools wrapped with `.pipe(Effect.orDie)` (e.g., `TaskTool.execute`) turn typed errors into defects. Test error paths with `Effect.catchDefect`, not `Effect.flip` or `Effect.catchAll`.
- `Effect.catchDefect` exists in Effect v4; `Effect.catchDie` does not. Use `Effect.catchDefect((defect) => ...)` to catch defects from `Effect.orDie` or `Effect.die`.
- `Tool.define` wraps built-in tool output with `truncate.output()` automatically. Individual tools also wrap with `.pipe(Effect.orDie)` — this is redundant but consistent across the codebase. Do NOT yield `Truncate.Service` or `Agent.Service` explicitly in built-in tool implementations — it causes test timeouts without changing runtime behavior.
- `Effect.catchIf` accepts a boolean predicate without requiring a type guard `is` annotation — TypeScript infers the narrowed type. The codebase uses duck-typing patterns like `(err) => "reason" in err && err.reason._tag === "NotFound"` without importing `PlatformError`. See `read.ts:176` and `grep.ts:58` for the pattern.
- `EffectBridge.make()` allocates a bridge that must be used with `.fork(effect)` to preserve the Effect runtime context. Calling `Effect.runPromise(effect)` directly on a cancel effect drops the runtime, causing missing-service defects if the effect yields services. See `tool/task.ts` for the pattern.
- **Subagent cancel must run through the bridge, not bare `Effect.runPromise`, or it throws `No context found for instance`.** Both `tool/task.ts` and `v2/session.ts` cancel their child via `bridge.promise(cancelChild).catch((e) => log.warn("subagent cancel failed", ...))` — keeping the warning contract while preserving the instance/workspace ALS so `SessionPrompt.cancel` → `InstanceState.get` resolves. Keep V1/V2 parity (both files use the same pattern). Without the bridge, a hung subagent is effectively unkillable — the abort fires but the cancel silently fails.
- `Effect.fail` creates a typed error (caught by `Effect.catch`), not a defect (caught by `Effect.catchDefect`). When testing code that uses `Effect.fail` + `Effect.orDie`, use `Effect.catch` in tests, not `Effect.catchDefect`. See `test/tool/task.test.ts` and `test/v2/session.test.ts` for examples.

## LLM side-channels (predict, summaries, classification)

For any non-trajectory LLM call (e.g. ghost-text predict, auto-title suggestions, intent classification) that should NOT appear in the session:

- Bypass `llm.stream` and call `streamText` directly with a `wrapLanguageModel({ middleware: [ProviderTransform.message middleware] })`. The middleware is the only thing that adapts Anthropic/OpenAI/etc. message shapes to the LLM's wire format; reusing it keeps the prompt identical to what the main loop would have sent.
- Prefer `agents.get("title")` as the small-model selector; fall back to `provider.getSmallModel(providerID)`, then to the assistant's own model. `Provider.getSmallModel` is a real method on the `Provider.Service` interface.
- Inside `Effect.gen`, use `MessageV2.toModelMessagesEffect(msgs, model, { stripMedia: true })` — NOT `MessageV2.toModelMessages` (which calls `Effect.runPromise` and breaks the Effect context).
- Always pass `{ stripMedia: true }` for side-channel calls so we don't ship image attachments to the predictor.
- Return `""` on any failure (`Effect.catchCause` → `Effect.succeed("")`); TUI features that consume the result treat empty as "no suggestion available".

## Config schema → SDK reflection

- `Config.Info` schema fields appear in the JS SDK as a typed object in `packages/sdk/js/src/v2/gen/types.gen.ts`. Adding a new field to `experimental` in `config.ts` and regenerating the SDK gives `client.config.experimental.<field>` typing for free.
- Regeneration command: `bun script/build.ts` from `packages/sdk/js/` — it runs `bun dev generate > openapi.json` from the opencode package, runs `@hey-api/openapi-ts`, then deletes the intermediate `openapi.json`. The script is idempotent; safe to run after every server-side change.

## Preferred Effect services

- In effectified services, prefer yielding existing Effect services over dropping down to ad hoc platform APIs.
- Prefer `FileSystem.FileSystem` instead of raw `fs/promises` for effectful file I/O.
- `AppFileSystem.resolve` catches `ENOENT` from `realpathSync` and returns the normalized (but not symlink-resolved) path for non-existent inputs. This means non-existent paths can be "resolved" without error, which downstream code may treat as valid. See `grep.ts:52-66` for a bug that resulted from this behavior.
- Prefer `ChildProcessSpawner.ChildProcessSpawner` with `ChildProcess.make(...)` instead of custom process wrappers.
- Prefer `HttpClient.HttpClient` instead of raw `fetch`.
- Prefer `Path.Path`, `Config`, `Clock`, and `DateTime` when those concerns are already inside Effect code.
- For background loops or scheduled tasks, use `Effect.repeat` or `Effect.schedule` with `Effect.forkScoped` in the layer definition.

## Effect.cached for deduplication

Use `Effect.cached` when multiple concurrent callers should share a single in-flight computation rather than storing `Fiber | undefined` or `Promise | undefined` manually.

## Utilities & security

- `Process.spawn` (`src/util/process.ts`): executes binaries directly with argument arrays (`node:child_process.spawn`), rejects `opts.shell`, and rejects `cmd[0]` containing null bytes, CR/LF, or shell metacharacters (`/[\0\r\n;|<>&`$]/`) while keeping spaces valid for Windows paths.
- `safeCatch` (`src/util/error.ts`): use for promise error wrapping instead of manual `try`/`catch` — logs context automatically.
- `Wildcard.match` (`src/util/wildcard.ts`): caps `MAX_WILDCARDS = 10` with a non-throwing `false` fallback to prevent ReDoS.
- `constantTimeEqual` (`src/server/auth.ts`): use `node:crypto` `timingSafeEqual` (checking length mismatch first) for secret comparisons instead of `!==`.
- `Agent.Service.get()` is a method on the service interface (`yield* Agent.Service`), not a separate Context tag.

## Instance.bind — ALS for native callbacks

`Instance.bind(fn)` captures the current Instance AsyncLocalStorage context and restores it synchronously when called.

Use it for native addon callbacks (`@parcel/watcher`, `node-pty`, native `fs.watch`, etc.) that need to call `Bus.publish` or anything that reads `Instance.directory`.

You do not need it for `setTimeout`, `Promise.then`, `EventEmitter.on`, or Effect fibers.

```typescript
const cb = Instance.bind((err, evts) => {
  Bus.publish(MyEvent, { ... })
})
nativeAddon.subscribe(dir, cb)
```

## V2 session service — projection and shared-engine architecture

The V2 session service (`src/v2/session.ts`) is a stable two-layer design. Read
methods (`get`, `list`, `messages`, `context`) query the session tables directly;
they do not require V1 services. Write methods use the shared
`SessionPrompt.Engine` for prompt/loop operations, while session and compaction
persistence services remain at the storage boundary. The engine emits V2 sync
events unconditionally, and `session/projectors-next.ts` populates
`SessionMessageTable` from those events.

The existing `SessionPrompt.Service` is a compatibility facade over the same
engine for legacy callers (`github.ts`, `control-plane/workspace.ts`, and the V1
prediction route). This is compatibility support, not a second V2 engine.

The in-workspace GitHub command uses that facade to start the prompt but listens
to `SessionEvent.*.Sync` for tool and text output. `share/share-next.ts` also
listens to V2 lifecycle events; its compatibility read is intentional because
the external share API still receives V1-shaped message/part payloads. The
`github/` action (workspace member, vendored SDK) remains on the
legacy-compatible `client.session.*` HTTP group until the deferred deletion
pass.

**Implementation** (`src/v2/session.ts`):

- `create` → V1 `Session.create` + `toV2Info()` projection
- `prompt`, `shell`, `skill`, `subagent`, `abort`, `command`, and deferred-loop
  execution → `SessionPrompt.Engine`
- `compact`/`summarize`/`init` retain the V1 persistence and orchestration services
  required at the storage boundary
- `wait` → session status events, returning immediately when already idle
- `subagent` → derived permissions, restricted tools, abort handling, and a
  synthetic result message on the parent session

**Service capture**: read-only methods remain usable without write-side services.
Write operations fail clearly when a required compatibility or persistence service
is absent. The V2 layer captures optional services at layer construction and
captures the instance `Scope` for deferred workers, which outlive HTTP requests
and terminate with the instance.

**Model IDs**: V1 and V2 share the `ModelID`/`ProviderID` brands from
`provider/schema.ts`, re-exported by `v2/model.ts`. `VariantID` remains V2-local;
the only remaining model conversion is the field-name reshape handled by
`toPromptModel`.

**Deferred delivery**: deferred prompts are staged in an in-memory session set
and drained by a worker forked into the V2 layer scope. The queue guard makes
concurrent drains idempotent; the worker terminates with the instance scope.

**Testing** (`test/v2/session.test.ts`): tests stub `SessionPrompt.Engine` when
isolating V2 behavior and retain real persistence/event layers where projection
behavior is under test.

## Known Issues

- Live `<markdown>`/`<code>` views need `streaming={true}`. Copying the static viewer's `streaming={false}` pattern into a live view re-highlights the full content on every delta (flicker, markdown never settles). See the compaction summary block in `routes/session/index.tsx` vs `CompactionMessage` in `feature-plugins/system/session-v2.tsx`.
- `setupOpenTUILib()` (`src/index.ts:204`) runs on EVERY CLI boot before arg parsing — even `--version`. Anything added there (e.g. worker extraction) runs for all commands. Ordering is safe for `TreeSitterClient` because it is a lazy singleton (`singleton("tree-sitter-client", ...)` in `@opentui/core`), so boot-time env setup always wins without import-order hazards.

- `Plugin.defaultLayer` includes `Config.defaultLayer` (real filesystem config) and triggers `import("../server/server")` inside the layer init closure (`plugin/index.ts:123`). Tests using `Plugin.defaultLayer` directly (`trigger.test.ts`, `workspace-adapter.test.ts`) time out because the server import block is too heavy for test context. Fix: use `TestConfig.layer()` mock + `Plugin.layer` (not `defaultLayer`) in tests that need Plugin service — see `auth-override.test.ts` and `loader-shared.test.ts` for the working pattern.
- Testing modules that read `Log.file()` (or any singleton with module-level state): do NOT mutate `Global.Path.log` + `Log.init({...})` per test. The module-level `logpath` and `createWriteStream` race across parallel tests and leave dangling stream handles pointing at cleaned-up tmp dirs. Use `mock.module("@opencode-ai/core/util/log", () => ({...Log, file: () => logFile}))` to override the specific function per test, paired with `mock.restore()` in `afterEach`. See `test/cli/cmd/tui/stderr-capture.test.ts` for the pattern.
- `Skill.fmt()` sorting contract (resolved): `fmt()` preserves input order by design (locked by `test/skill/skill.test.ts` "preserves input order without re-sorting"); sorting lives in `Skill.available()` (`skill/index.ts:578`, `.toSorted` by name). `test/session/system.test.ts` stubs `available()` with the real contract (filter warnings + sort), so the system-prompt output is sorted without `fmt()` re-sorting. The old "resolution pending" conflict is closed.
- `ModelsDev.Service.get()` check order: `OPENCODE_DISABLE_MODELS_FETCH` must be evaluated BEFORE `loadSnapshot` (`src/provider/models.ts`). The previous ordering loaded the snapshot first, causing unnecessary I/O and test failures when fetch was disabled.
- Permission `reply("reject")` cancellation test race condition: The test `reply - reject cancels all pending for same session` (`test/permission/next.test.ts`) fails with "timed out waiting for 2 pending permission request(s)" because `waitForPending(2)` runs before the second permission request registers. The cancellation logic itself works correctly. Fix: insert `yield* Effect.yieldNow` before `waitForPending(2)` to allow the second `ask` to register.
- `it.live` tests in `test/tool/skill.test.ts` flake at the 5s timeout in full-suite/parallel runs — the first test pays warm-up (registry init + ripgrep spawn). They pass in isolation (`bun test test/tool/skill.test.ts -t "<name>"`). Run test files in separate `bun test` invocations to reduce parallel load.
