# Session

## `message.schema.ts` — `.zod` only needed on union schemas, not individual members

Individual variant schemas (TextPart, SnapshotPart, ToolStatePending, etc.) never have their `.zod` accessed directly. Only the union wrappers (Part, Info, Format, FilePartSource, ToolState) and top-level schemas (User, Assistant) need it — `safeParse` is always called on the union, not on individual variants. Adding `.pipe(withStatics((s) => ({ zod: zod(s) })))` to every variant is wasteful; only the 7 schemas that are actually referenced need it.

## Converting `withStatics` to `Object.assign` requires an intermediate const

When removing `withStatics` from a `Schema.Struct` that still needs `.zod`, you must split into `const _X = Schema.Struct(...)` + `export const X = Object.assign(_X, { zod: zod(_X) })`. The `export const X = Schema.Struct(...)` pattern doesn't allow referencing the schema in its own definition — `Object.assign` needs the schema object before adding `.zod`.

## `system.ts:matchDelta` — order-dependent regex matching

Delta selection uses anchored regex in a fixed order: `gpt-4`/`o1`/`o3` → beast, then `codex` → codex, then `gpt` → gpt, then `gemini-`, `claude`, `trinity`, `kimi`, `qwen`, `glm`, `deepseek` (default otherwise). Codex MUST be checked before generic gpt (otherwise "gpt-5.2-codex" matches gpt). The `(?:^|\/)` anchor lets "openai/gpt-4o" match. Tests in `test/session/match-delta.test.ts` lock this behavior.

## Two-phase system prompt prefix assembly

`system.prefix` is intentionally set to `""` in `session/loop/run-loop.ts:runLoop` and filled by `LLM.stream` from `agent.prompt ?? SystemPrompt.provider(model).prefix`. This keeps the model+delta selection co-located with LLM submission logic. The JSDoc on `SystemPrompt` type in `llm.ts` documents this — don't move prefix resolution to `prompt.ts` without updating both sides.

## `system.ts:skills()` — auto-match via semantic search

`SystemPrompt.skills()` now accepts optional `userMessage` and `autoMatchOpts` parameters. When `skills.autoMatch` is enabled in config, `run-loop.ts:runLoop` reads the config, extracts the last user message text, and passes both to `skills()`. The method then calls `skill.matchBySemantics()` instead of `skill.available()`, returning only the top-N matching skills. The config is read at the call site (`run-loop.ts:291-300`), not inside `skills()`, to keep the `Interface` methods' Effect `R = never` (avoiding `Config.Service` requirement on the interface).

## `merge-options.ts` — hot LLM path, cast is intentional

The `as Record<string, any>` cast in `mergeOptions` is deliberate — remeda's `mergeDeep` type instantiation is expensive and this runs on every LLM call. The 3rd `layer?` parameter enables debug logging of which option layer (model/agent/variant) contributed which keys. Tests in `test/session/merge-options.test.ts`.

## `prompt()` tools-derived permissions must merge with existing session permission

`session/prompt.ts:210-218` (`toolsToPermissions`) merges tool restrictions with existing `session.permission`, not overwrite: primary tools are stripped (`:212-214`) and the derived rules land in `Permission.dedupe(Permission.merge(session.permission ?? [], permissions))` (`:216`). Overwriting destroys parent denies (e.g., Plan Mode `edit: { "*": "deny" }`) set by `subagentSessionPermission` — the #26514 fix was ineffective at runtime because of this overwrite. The merge is safe: `Permission.merge` = `rulesets.flat()`, and `findLast` in `evaluate` means tools-derived rules (appended last) override earlier rules for the same `(permission, pattern)` key.

## TodoWrite tool — autoclose architecture

**Autoclose matching** (`session/todo-autoclose.ts`): pure function extraction for testability (AGENTS.md Rule 3). Algorithm: all >3-char words from todo content must appear in at least one diff (case-insensitive substring match). `applyAutoclose` returns same array reference if no changes (enables `nextTodos !== currentTodos` guard in caller).

**Backward compatibility**: `normalizeStatus`/`normalizePriority` in `session/todo.ts` fall back unknown values to `"pending"`/`"medium"` — old session data with invalid enum values loads safely.

**Autoclose scope**: triggered by `apply_patch`, `write`, `edit` tools (all produce diff via `createTwoFilesPatch`). Shell tool excluded (non-deterministic, diff unknown). Each tool calls `todo.autoclose(sessionID, [{ filePath, diff }])` after file write + bus events.

**Priority render**: `[H]`/`[M]`/`[L]` badge before status icon (e.g., `[H][✓] Done thing`). TUI uses `theme.error/warning/success`, Web uses `border-left` red/orange/green. Eski veriler `normalizePriority` ile `"medium"`'a düşer.

## Batch updates — `updateParts` / `updateMessages`

When replacing per-item loops with batch writes, use the new `Session.updateParts(parts)` and `Session.updateMessages(infos)` methods. They emit a single `PartUpdatedBatch` / `MessageUpdatedBatch` event carrying the full array, and the projector in `projectors.ts` performs one multi-row `INSERT ... ON CONFLICT DO UPDATE` using `sql`excluded.data`` for SQLite upserts. Prefer batch over loops when updating >1 item in the same session.

**Adding new batch event types requires coordinated changes:**

1. Define the schema + event in `message-v2.ts`
2. Add the projector tuple to `session/projectors.ts` default export **before** `...nextProjectors`
3. `server/projectors.ts:initProjectors()` runs at module load and freezes the registry — import order matters

## Subagent permission wiring — two distinct `ctx.ask` merge strategies

Normal tools merge `agent.permission + session.permission`. But subagent task's own ask (`session/loop/subtask.ts:148`) merges `parentAgent.permission` (resolved at `:138`) + session.permission (not subagent session's permission). Command subtasks set `bypassAgentCheck: true` (`subtask.ts:159`), bypassing the spawn ask while deny evaluation still applies. This means a subagent's "always allow" does NOT inherit from its own session — it inherits from the parent. Don't assume subagent permissions are self-contained.

## Effect Schema cross-file identity — keep schemas in the consuming module

`Schema.Struct` types are not stable across module boundaries under `verbatimModuleSyntax`. Moving schema definitions from `session.ts` to `session/schemas.ts` causes `Info` types from different modules to be treated as unrelated, breaking Interface definitions. Keep schemas in the module where they're consumed.

## `??` does not fall through for `0` or `""` — use `||` for falsy fallback

`??` only falls through for `null`/`undefined`. When the intention is to fall through for all falsy values (including `0`), use `||`. Discovered in `getUsage`: `inputTokenDetails.cacheWriteTokens: 0` stopped the chain instead of falling back to `metadata.anthropic.cacheCreationInputTokens`.

## `instruction.ts` fileCache uses bounded LRU eviction

`session/instruction.ts:124-183` — the `fileCache` Map caches AGENTS.md/CLAUDE.md file contents by path. It evicts the least recently used entry after 100 entries and re-inserts cache hits to maintain recency ordering; a cached entry also expires after `FILE_CACHE_MAX_AGE_MS` (60 s, declared at `:131`) even when mtime is unchanged (`readCached` check at `:169`). The cache is per-instance, not per-session, so it survives across session switches within the same project.

## Remote instruction integrity (`#sha256=` fragment)

`config.instructions` URLs are **user-configured, trusted content** — a config file the user controls. An optional `#sha256=<64-hex>` fragment adds an **integrity check, not authentication**: after fetching, `instruction.ts` hashes the raw wire bytes and fails closed (warn + skip + no cache write) on mismatch. It is meaningful for `http://` (detects in-transit tampering) and defense-in-depth for `https://` (detects a tampered mirror/CDN or an unexpected content change). The fragment is stripped before the request and is also the cache key, so `url#sha256=…` and `url` share one entry; `<instructions source>` keeps the original configured string for provenance. The config schema stays `string[]` — no object form, no SDK regen.

## Compaction system

### Compaction UI runs on `Compaction.*` sync events, not text parts

The TUI compaction view listens ONLY to `session.next.compaction.started/delta/ended`. Summary assistants deliberately emit no `Text.*` events (processor `text-start`/`text-delta`/`text-end` all guard on `!assistantMessage.summary`), so streaming progress must go through `Compaction.Delta`. Every exit from `processCompaction` must emit `Compaction.Ended` — `Started` without `Ended` (both failure exits) sticks the view at "compacting..." forever.

### `isOverflow` headroom bug when `limit.input` is set

`usableWith()` (hosted at `@opencode-ai/sdk/v2/context-budget`, moved from `session/context-budget.ts`) — when `model.limit.input` is set, the function previously used `limit.input - min(compactionBuffer, maxOutputTokens)`, which reserved only 20K headroom for output. For models with 32K+ output limits, compaction triggered too late. The fix: always subtract `maxOutputTokens` from `limit.input` (or `reserved` if user-configured). Regression tests at `test/session/compaction-trigger.test.ts` (limit.input headroom + symmetry) document the expected behavior. Related issues: #10634, #8089, #11086, #12621.

### `filterCompacted` reorders messages — array position is not chronological

`message-v2.ts:filterCompacted()` returns messages in model-consumption order: `[compaction-user, summary, ...retained tail..., continue-user]`. This is NOT chronological. Any code that assumes `msgs.length - 1` is the newest message will pick the wrong turn. Use `MessageV2.latest(msgs)` instead, which derives the latest user/assistant/finished by max `MessageID` (monotonic via `MessageID.ascending`).

### Double auto-compaction trigger after `filterCompacted` reorder

Before `latest()` was added, `session/loop/run-loop.ts:runLoop` picked `lastFinished` by array position. After `filterCompacted` reorder, the pre-compaction overflow assistant could appear after the summary in the array, bypassing the `summary !== true` overflow guard and firing a second `compaction.create()` immediately. The `latest()` fix ensures `lastFinished` is the chronologically-latest finished assistant, not the array-latest.

### `Info` union type requires narrowing before accessing assistant-only fields

`MessageV2.latest()` returns `Info` (union of `User | Assistant`). Downstream code in `session/loop/run-loop.ts` accesses assistant-only properties (`.model`, `.tools`, `.format`, `.system`). Narrow with `msg.info.role === "assistant"` or cast to `MessageV2.Assistant` after filtering.

### `SubtaskPart` must be imported for type guards in `message-v2.ts`

When filtering parts with `p is CompactionPart | SubtaskPart`, both types must be imported from `message.schema`. Missing `SubtaskPart` causes `TS2304: Cannot find name 'SubtaskPart'` at the type guard site.

### Compaction trigger policy — `session/compaction-trigger.ts`

The "should this turn auto-compact" policy is a dedicated module (no Effects; the only side effect is the warn-once zero-budget diagnostic in `warnZeroBudget`), not inline orchestrator code: `shouldCompactAfterTurn` (summary gate + continue-turn gate + `ContextBudget.overflowDetail`), `isCurrentTurnContinue`, `adjustTokensAfterPrune`, and the circuit breaker (`BREAKER_LIMIT`/`BREAKER_MESSAGE`/`breakerTripped`). The zero-budget diagnostic is derived from `ContextBudget.overflowDetail`'s `reason` (`"zero-usable"` warns; `"auto-off"`/`"zero-context"`/`"under-budget"` stay silent) instead of re-implementing `isOverflow`'s guards. Call sites: the run-loop threshold site (`session/loop/run-loop.ts:217-248`, which also owns the prune-then-recheck orchestration) and the processor `finish-step` probe. The compaction service no longer exposes `isOverflow` — call `ContextBudget.isOverflow(cfg, tokens, model)` directly or go through the trigger predicate. The `CompactionReason` taxonomy (`"threshold" | "provider-rejected"`) is defined here; `processor.ts` imports it. Unit coverage: `test/session/compaction-trigger.test.ts`; loop-level: the "continue turn after auto-compaction" characterization test in `test/session/run-loop.characterization.test.ts`. Both call sites now read config for turns the old code short-circuited (summary `lastFinished` at the run-loop site; summary assistant at the processor probe) — the predicate's gates return false before any budget math, and `config.get()` is a pure read, so this is behavior-neutral.

Display alignment (resolved, was issue #351): `cli/cmd/tui/context-usage.shared.ts` computes the context percent with the trigger's math — the numerator reconstructs the trigger's effective `total`-based usage (the V2 message shape carries no `total`, but getUsage breaks cache and reasoning out of input/output, so the component sum including reasoning equals it) and the denominator is `ContextBudget.usable()` (`compaction.context_limit`/`reserved` honored), so 100% on the meter means compaction is imminent. `ContextBudget`'s params are structural (`CompactionSettingsInput`/`BudgetModel`/`BudgetTokens`) so the TUI can pass SDK-shaped config and public provider models; all three meters (footer, subagent-footer, sidebar plugin) pass config from `sync.data.config` / `TuiState.config`. The display percent rounds to the nearest integer, so it can read 100% marginally below the exact threshold.

### `compaction_continue` metadata guard scope

The double-compaction guard lives in `session/compaction-trigger.ts` (`isCurrentTurnContinue`), consumed by the run-loop threshold site (`run-loop.ts:192,217-248`). It scopes only to the active user turn, checking if `lastUser` carries `compaction_continue` metadata rather than searching all messages in history. This prevents immediate re-compaction loops after an auto-compaction continue turn while ensuring future auto-compactions in the same session are not blocked once new user interactions occur. The marker contract is centralized: `COMPACTION_CONTINUE_METADATA` (the writer's metadata payload) and the shared predicate `isCompactionContinuePart` (used by `isCurrentTurnContinue` and `compaction.ts:isRealUserTurn`) both live in `compaction-trigger.ts` — do not inline `{ compaction_continue: true }` literals or re-type the guard elsewhere (the copilot plugin reader is a separate `synthetic`-aware domain and stays inline).

### `processCompaction` history computation is order-dependent

`compaction.ts:510` — `history` excludes the current compaction marker only when it is the last message (`messages.at(-1)?.info.id === input.parentID`). After `filterCompacted` reorder, the marker may not be last, but this is safe because the current compaction hasn't produced a summary yet so `completedCompactions` won't match it. The dependency on message ordering is undocumented — do not change the condition without understanding this invariant.

### `PRUNE_PROTECTED_TOOLS` is now configurable

`compaction.ts:357` — was hardcoded to `["skill"]`, now reads from `cc.pruneProtectedTools` (config key `compaction.prune_protected_tools`, default `["skill"]`). Add tools like `"task"` to protect subagent results from pruning.

### `reserved` unified across all branches with `maxOutputTokens` floor

`@opencode-ai/sdk/v2/context-budget` (`usableWith`) — `reserved = Math.max(cc.reserved ?? DEFAULTS.compactionBuffer, maxOutputTokens(model))`; `ProviderTransform.maxOutputTokens` delegates to the same shared implementation. Consistent reserve calculation applies across all branches (including `context_limit`, `limit.input`, and standard models) floored at `maxOutputTokens`. When `usable <= 0`, `isOverflow()` returns `false` to prevent infinite auto-compaction loops.

### `summary_max_tokens` config — summary budget is now configurable

`summaryBudget` — now hosted at `@opencode-ai/sdk/v2/context-budget` (imported by `compaction.ts`, was `compaction.ts:150`) — the compaction summary length was previously unbounded (model decided). Now: `cc.summaryMaxTokens ?? min(maxOutputTokens, 8000)` (`summaryBudget(model, cc)`). Config key `compaction.summary_max_tokens` overrides; default caps at `min(model output limit, 8000)`. The `buildPrompt` function (`compaction.ts:121`) appends `Target length: under N tokens.` to the template when a budget is set, and `maxSummaryTokens` is also passed as `maxOutputTokens` to `processor.process`. The small-model fallback retry uses `min(ContextBudget.maxOutputTokens(fallback), maxSummaryTokens)` — it never raises the configured summary cap.

### `autocontinue` only fires on auto compaction

`compaction.ts:683` — the synthetic "Continue" message after compaction is gated by `input.auto`. Manual `/compact` does NOT inject a continue message. The config key `compaction.autocontinue` (default `true`) and the plugin hook `experimental.compaction.autocontinue` both control this — config must be `true` AND plugin must return `{ enabled: true }` for the continue message to appear.

### Continue message includes pending todos & metadata preservation

`compaction.ts:687-764` — when `Todo.Service` is available (via `Effect.serviceOption`), the continue message appends a "Pending todos:" block (`todoBlock` at `compaction.ts:712-731`) with `[H]`/`[M]`/`[L]` priority badges and `[IN PROGRESS]` status badges for active tasks (`status === "in_progress"`). The service is optional — if not provided, the continue message omits the todo block silently. Additionally, `continueMsg` automatically inherits and preserves `tools`, `format`, and `system` metadata from `userMessage`. Both proactive and reactive compactions (`run-loop.ts:199-218`, `createAutoCompaction`) pass these fields into `compaction.create`, keeping subagent tool restrictions and output formats active across all auto-compaction turns.

### `summaryBudget` uses model output limit, not a hardcoded ratio

`@opencode-ai/sdk/v2/context-budget:summaryBudget` — unlike `preserveRecentBudget` (same module) which uses `usable * 0.25`, the summary budget is `cc.summaryMaxTokens ?? min(maxOutputTokens, maxSummaryTokens)`. No hardcoded ratio: the model's `maxOutputTokens` is the natural cap (the compaction agent can't output more than that anyway), and `maxSummaryTokens` (8000) is a practical ceiling.

### Compaction summarizer reasoning off by default (`compaction.reasoning`)

`compaction.reasoning` (default `false`) controls reasoning on the summarizer call. When off,
`compaction.ts` passes `small: true` + `disableReasoning: true` to `SessionProcessor.process`;
`small: true` skips `agent.compaction.variant` (and every variant) in `LLM.run`, which then applies
`ProviderTransform.disableReasoningOptions` **last** among option layers (after `model.options`,
`agent.options`, and `variant` — empty under `small: true`) so configured high-effort options
cannot re-enable thinking. Note the `chat.params` plugin hook runs _after_ `disableReasoningOptions`
and can still override `options` or `maxOutputTokens`.

`disableReasoningOptions` builds on `smallOptions` and turns reasoning off where the provider
supports it, otherwise selects the lowest supported effort tier — `"none"` when supported,
`"minimal"`/`"low"`, Anthropic `thinking: { type: "disabled" }`, Google `includeThoughts: false`,
OpenRouter `reasoning: { enabled: false }`. For `@ai-sdk/openai`, `ai-gateway-provider` (`openai/`
ids), `@ai-sdk/azure`, and `@ai-sdk/openai-compatible`, catalog
`capabilities.reasoningEfforts` (from models.dev `reasoning_options`) takes precedence over the
hardcoded effort defaults, avoiding 400s on unsupported tiers and ensuring a minimum tier is
always sent (e.g. `"low"` for `gpt-6.3-astra`, `"medium"` for `gpt-5.4-pro`). An empty
`reasoningEfforts: []` sends no effort and clears `reasoningEffort` (`undefined`, dropped by
JSON serialization) so the last `mergeDeep` cannot leak a configured effort back in; the
verified `reasoningToggle` providers (`alibaba`/`alibaba-cn`/`alibaba-coding-plan(-cn)`/
`alibaba-token-plan(-cn)`, `siliconflow(-cn)` → `enable_thinking: false`;
`deepseek`, `moonshotai(-cn)` → `thinking: {type: "disabled", keep: undefined}`;
`zai`/`zhipuai`, `baseten`) get their native off payload plus the same clearing;
unverified providers remain on the catalog-effort fallback. Variants catalog efforts apply to 7 providers
in `ProviderTransform.variants`' switch (the original 6 plus `@ai-sdk/azure`).

Provider defaults in `ProviderTransform.options` (e.g. `gpt-5` `reasoningEffort: "medium"`,
`gemini-3` `thinkingLevel: "high"`) otherwise spend the shared `maxOutputTokens` budget on
thinking and finish with `finishReason: "length"` before emitting summary text — the
`"Compaction summary hit output token limit before producing text"` failure. With reasoning off,
the summarizer's output cap is `summaryBudget` (`min(maxOutputTokens, 8000)` or
`summary_max_tokens`); with `compaction.reasoning: true`, reasoning models get their full output
cap as before. If a summarizer still hits `finish: "length"` with no text, compaction removes the
empty summary assistant and retries once with `provider.getSmallModel(model.providerID)`, honoring
the configured summary cap and replanning the head when the fallback's context limit or provider
differs, before reporting an error. `run-loop.characterization.test.ts` routes title vs compaction
calls by `agent.name` because both now carry `small: true`.

### `SUMMARY_TEMPLATE` — tool call shorthand and file roles

`compaction.ts:36-75` — the template guides the model to use `tool_name(key_arg)` shorthand (e.g., `read(src/auth.ts)`, `bash(npm test)`) and annotate file paths with roles (`read | written | created | deleted`). These patterns improve summary quality by preserving tool call history and file operation context that would otherwise be lost in natural-language rephrasing.

### `buildPrompt` token budget hint

`compaction.ts:129` — when `maxTokens` is provided, the function appends `Target length: under N tokens.` to the template. This gives the model a concrete output length target, preventing overly long or short summaries. The budget is calculated by `summaryBudget()` and passed from the call site at `compaction.ts:563-568`.

### `context_limit` config — explicit context window clamped to model limits

`@opencode-ai/sdk/v2/context-budget:usableWith` — when `cc.contextLimit` is set, it caps the effective context window at `base = Math.min(effectiveContext, effectiveInput, effectiveLimit)` before subtracting `reserved` (`base - reserved`). This lets users set an earlier compaction trigger point (e.g. `context_limit: 200000` on a 1M-context model) while preventing `context_limit` from exceeding the model's actual `limit.context` or `limit.input`.

**Safety invariant**: `reserved` is clamped to at least `maxOutputTokens`. The default `reserved` is `compactionBuffer` (20K), but `Math.max(20K, maxOutputTokens)` ensures the model always has enough headroom for its full output. Without this, a model with 128K max output could hit the context limit mid-response with only 20K headroom. User-set `reserved` is also subject to this floor — it's a safety invariant, not a suggestion.

**`isOverflow` guard**: `@opencode-ai/sdk/v2/context-budget:isOverflow()` skips the `model.limit.context === 0` early return when `contextLimit` is set. Without this fix, a model with unknown context limit (`limit.context === 0`) would never trigger auto-compaction even when the user explicitly set `context_limit`. The guard `if (!cc.contextLimit && model.limit.context === 0) return false` ensures the user's explicit limit is respected.

**Auto-specific vs shared**: `auto`, `reserved`, and `autocontinue` only affect auto-compaction (`isOverflow` and auto-continue). Manual `/compact` bypasses `auto` and `autocontinue`, though `usableWith()` (which reads `context_limit` and `reserved`) is also used to size the preserved tail budget (`preserveRecentBudget`) and summarizer input ceiling during both auto and manual compaction. `prune`, `tail_turns`, `summary_max_tokens`, `prune_protected_tools`, and `tool_output_max_chars` affect both auto and manual compaction.

### `overflow.ts` deleted — ContextBudget is the only budget interface

`session/overflow.ts` was a 1:1 argument-reshape pass-through (its `usable` had zero callers); both former importers (`compaction.ts`, `processor.ts`) now call `ContextBudget.isOverflow(cfg, tokens, model)` directly. Dead exports `PRUNE_MINIMUM`/`PRUNE_PROTECT` and the module-level `SessionCompaction.isOverflow`/`.prune` async wrappers (zero callers; tests use the service members) are gone too.

### `Event.Compacted` has no in-tree consumer by design

`compaction.ts` `Event.Compacted` (`"session.compacted"`) is published on success but nothing in `src/` subscribes: the TUI runs on `Compaction.*` sync events. It is NOT dead — the SDK v2 event union carries it (`packages/sdk/js/src/v2/gen/types.gen.ts`) and plugins observe all bus events via `bus.subscribeAll()` (`plugin/index.ts`). Deleting it would break the plugin-facing surface; don't remove it without a plugin deprecation path.

## Pre-existing flaky tests in this module

- `session.system > skills output is sorted by name and stable across calls` — was failing deterministically (Expected: > 495, Received: 188): the test stub returned an unsorted list including an invalid skill while asserting the real `available()` contract. Fixed in the test (stub now emulates `available()`: filter warnings + sort). Not order-dependent.
- Permission tests have pre-existing `ScopedCache` state leakage between `withDir` tests — `disposeAllInstances()` invalidates async, so "always" replies leak into subsequent tests. 2 flaky tests remain.

## Subagent tool metadata and out-of-order sync events

- The V1 task path and V2 subagent path update the persisted tool part from the
  metadata callback and then emit `SessionEvent.Tool.Progress.Sync`. This event
  carries the child `sessionId`, model, and structured task metadata to live TUI
  consumers; do not rely on the later provider `tool.called` event.
- Providers may emit `tool.progress` before `tool.called`. Both the TUI reducer
  and V2 message updater must preserve pending `structured`/`content` data and
  promote that pending tool to `running` when progress arrives first. Dropping
  pending progress makes the subagent appear non-navigable and loses metadata.
- Thread the shared `sync` service through `SessionPrompt` → `runLoop` → tool
  resolution/subtask execution so V1 and V2 emit the same lifecycle events.

## shellImpl is uninterruptible before the spawn, and is forked via the runner

- `session/loop/shell.ts` (`shellImpl`) wraps its whole body in `Effect.uninterruptibleMask`; only the `restore(...)` execution block (~`:174`) is interruptible. `SessionEvent.Shell.Started.Sync` is emitted at ~`:134` AFTER `plugin.trigger("shell.env")` (~`:119`) and `createClientTerminal` (~`:124`) — so a block/failure there yields NO `shell.started` event, NO output, and NO visible error, and cannot be aborted. `Plugin.trigger` awaits hooks with no timeout (`plugin/index.ts`), so a hanging `shell.env` hook hangs every shell uninterruptibly.
- `SessionPrompt.shell` → `SessionRunState.startShell` → `Runner.startShell` (`effect/runner.ts:140-174`): when the runner is not `Idle` it throws `Session.BusyError` (rejected, not queued); otherwise the work is forked via `Effect.forkChild` and the caller awaits the fiber, so the HTTP shell request stays open for the whole command.

## Slash command inline shell execution (`command.ts`)

Inline shell expansions (`!bash ...`) in command markdown templates execute `sh` with `-c` via `Process.text`. To prevent uncontrolled absolute path taint in CodeQL (`js/shell-command-injection-from-environment`), `process.cwd()` is not embedded into shell command arguments; instead, `Shell.args(sh, cmd, ".")` is passed with `{ cwd: process.cwd(), nothrow: true }` in process options.

## `runLoop` and `wrapMessageContinuation`

- `runLoop` (`session/loop/run-loop.ts:79-403`) is the main agent loop invoked by `SessionPrompt.engineLayer` (`session/prompt.ts:83-272`, `loop` at `:224`).
- `wrapMessageContinuation()` (`session/message-continuation.ts`) is a pure function returning new message arrays without mutation — pass a copy when mutating upstream.
