# Tool system

## Tool.Context.extra — typed boundary contract

`Tool.Context.extra` was an untyped `{ [key: string]: unknown }` bag. Now typed via `ToolContextExtra` interface in `tool/tool.ts`:

```ts
export interface ToolContextExtra {
  /** Skip task tool's per-call agent-type permission ask (used by /agent slash commands). */
  bypassAgentCheck?: boolean
  /** Skip read tool's reference/cwd containment check. */
  bypassCwdCheck?: boolean
  /** Model context forwarded from parent session to spawned subagents / tool execution. */
  model?: { id: string; providerID?: string; api?: { id?: string }; [key: string]: unknown }
  /** Prompt operations injected by session prompt service for the task tool. */
  promptOps?: TaskPromptOps
  /** Merged permission ruleset (agent + session) for deny evaluation without asking. */
  permissionRuleset?: Permission.Ruleset
  /** Tool-specific extensions. */
  [key: string]: unknown
}
```

## ACP shell event forwarding

The session loop passes `extra.sync` to tools that need to publish V2 lifecycle
events. The shell tool publishes `SessionEvent.Shell.Started.Sync` before
execution and `Shell.Ended.Sync` after the final output is collected. In ACP,
the client terminal is selected before any local `ChildProcess` is spawned;
when selected, local execution must not also run.

ACP shell output is deliberately formatted as a fenced code block only in the
ACP `ToolCallContent` text projection. Keep tool return values, persisted
output, and `rawOutput` as the original text so model context and replay are
not changed. Do not add an empty shell progress update: the pending tool call
already supplies the initial card state, and an empty `in_progress` update is
rendered as a redundant `working...` message by some clients.

**Producers** (`session/prompt.ts`): lines 454, 712, 1191 construct object literals matching this shape. **Consumers** (`tool/task.ts`, `tool/read.ts`, `tool/websearch.ts`) now access typed fields directly — no `as` casts or bracket notation needed.

The index signature preserves backward compatibility for any other tool reading `ctx.extra` via bracket access.

## `bypassAgentCheck` only skips the "ask" prompt, NOT deny evaluation

`bypassAgentCheck: true` (set when user types `/agent` slash command) skips the interactive `ctx.ask()` prompt in `task.ts`, but deny rules are still enforced via `Permission.evaluate()` before the guard. This means config deny rules (e.g., `task: { "dangerous-agent": "deny" }`) cannot be bypassed by slash commands. The deny check uses `permissionRuleset` from `ToolContextExtra` (merged agent + session permission) so it has the full ruleset available without calling `ctx.ask`.

## TaskPromptOps — type-only import to avoid circular deps

`TaskPromptOps` is defined in `tool/task.ts` but referenced in `tool/tool.ts` (for `ToolContextExtra.promptOps`). Use `import type { TaskPromptOps } from "./task"` in `tool/tool.ts` — type-only import is erased at runtime, so no circular dependency even though `task.ts` imports `Tool` from `tool.ts` at runtime.

## Plugin tool description sanitization

Plugin tool descriptions pass through `sanitizeDescription()` in `tool/registry.ts`. It runs two sequential fixed-point loops
stripping balanced `<...>` and `[[...]]` tags, followed by `replace(/[<>]/g, "")` to eliminate residual angle brackets
and prevent HTML element injection into prompt contexts.

## webSearchModelName — simplified by typed extra

`webSearchModelName(ctx.extra)` in `tool/websearch.ts` previously had defensive `typeof`/`in` guards. With `ToolContextExtra.model` typed, the body simplifies to `model.api?.id ?? model.id` — equivalent and type-safe.

## File-mutating tools — autoclose pattern

`apply_patch`, `write`, `edit` tools trigger todo autoclose after file changes. Pattern:

1. Compute diff via `createTwoFilesPatch` (already done for permission metadata)
2. Publish `FileWatcher.Event.Updated` / `File.Event.Edited`
3. Call `yield* todo.autoclose(ctx.sessionID, [{ filePath, diff }])`
4. Continue with LSP diagnostics

**Diff reuse**: existing diff variable is reused (no recalculation). `edit.ts` has two paths (create via `oldString === ""` and edit existing) — both call autoclose. Shell tool excluded (non-deterministic, diff unknown).

## Shared file-diff & path-validation helpers

`tool/file-diff.ts` owns the diff plumbing used by `edit`, `write`, and `apply_patch`: `safeTwoFilesPatch` (wasm patch + canonical error template + `trimDiff`) and `countDiffLines` (additions/deletions count). Do not re-inline `createTwoFilesPatch`/`diffLines` loops.

`tool/file-path.ts` owns `assertMutablePath` — the resolve → symlink-escape hard-reject → external-directory-permission trio used by `edit` and `write`. Only a path lexically inside the project (instance directory or worktree) that resolves outside both (symlink escape) hard-fails via `symlinkEscapeError`; lexically external paths defer to the `external_directory` permission (`ask`/`allow`/`deny`, e.g. `{ "/tmp/opencode/**": "allow" }`), matching `read`/`grep`/`glob` for lexically external paths — symlink escapes hard-fail here rather than prompting. `apply_patch` keeps its trio inline on purpose: it threads `failedHunks` through the same step, which differs from a plain `Effect.fail`.

The surrounding pipelines (lock span, ask placement, event batching, diagnostics strategy) intentionally stay per-tool: each tool's suite pins those orders as behavior.

## Built-in tool output truncation is handled by `Tool.define`

`Tool.define` wraps built-in tool output with `truncate.output()` automatically. Do NOT yield `Truncate.Service` or `Agent.Service` explicitly in built-in tool implementations — it causes test timeouts without changing runtime behavior.

## Skill tool shows validation warnings inline

When the `skill` tool loads a skill that has `warnings` in its `Skill.Info`, the tool output prepends a warning block:

```
⚠️ Skill "name" has validation issues:
  - <warning text>
```

This gives the LLM immediate feedback about frontmatter problems. The skill is still loaded and its content is returned after the warning block.

## Ripgrep exit code 2 — regex errors are now surfaced

`Ripgrep.search` (`file/ripgrep.ts`) previously treated exit code 2 as `partial: true` (inaccessible paths) even for regex parse failures, discarding stderr. That's fixed: for code 2 the stderr is inspected for regex error markers (`regex parse error`, `invalid regex`, `error parsing regex`) and those are returned as a hard failure instead of `partial: true`. Exit code 2 without those markers still means inaccessible-some-paths → `partial: true`.

## `assertExternalDirectoryEffect` is the real permission gate

The `grep`/`glob`/`read` permission ask uses `always: ["*"]` which always allows — it's audit-only. The actual permission gate is `assertExternalDirectoryEffect`, which prompts the user when the target path is outside the project/reference boundaries. When debugging "why did this path trigger a permission prompt," look at `assertExternalDirectoryEffect` and `Reference.contains`, not the tool's own `ctx.ask`.

## Permission ask ordering — ask happens before path validation

All search tools (`grep.ts`, `glob.ts`) call `ctx.ask` (permission prompt) before resolving and validating `params.path`. This means the user sees a permission prompt even for non-existent or invalid paths. The permission is always-allowed (`always: ["*"]`), so the UX cost is minimal, but it means invalid paths still go through the permission flow before failing at ripgrep or stat.

## Path traversal: `path.resolve()` does NOT resolve symlinks

`path.resolve()` normalizes `..` segments but does not resolve symlinks. A directory inside the project that is a symlink to `/etc` allows paths like `linked-dir/passwd` to pass the `startsWith(instance.directory)` check and write outside the project. Use `fs.realpathSync()` on the resolved path to catch symlink escapes. This applies to `edit.ts`, `write.ts`, and `apply_patch.ts`.

## SSRF: pin resolved IP + Host header to prevent DNS rebinding

The SSRF guard in `webfetch.ts` resolves DNS before the HTTP request, but the HTTP client re-resolves DNS independently. An attacker's DNS server can return a public IP on the first lookup (passing the check) and a private IP on the second (DNS rebinding). Fix: set the request URL to the resolved IP and add the original hostname as the `Host` header. The retry path must use the same pinned URL.

## Tool registration is invisible to code-graph tools

Tools wire into the registry via `yield* ToolName` in `tool/registry.ts` (~140-151) — a generator yield, not a CALLS edge — so GitNexus/codebase-memory impact analysis on tool symbols returns 0 callers / risk UNKNOWN. Confirm consumers via text search: `tool/registry.ts` (registration + `describeTask`/`describeSkill` definition at `tool/registry.ts:342-355`), `cli/cmd/run/tool.types.ts` (type map), `cli/cmd/run/tool.rules.ts` (TUI rendering).

## Tool parameter changes need no SDK regen

A tool's `Parameters` schema ships to the LLM as a runtime JSON schema — it never reaches `openapi.json` or `@opencode-ai/sdk`. Only server-side HTTP schema/config changes require `./packages/sdk/js/script/build.ts`.

## Task/skill tool descriptions are assembled from two sources

The LLM-visible description = the tool's static description (`task.txt`/`skill.txt` via `Tool.define`) joined with the dynamic catalog built by `describeTask`/`describeSkill` (`tool/registry.ts:384-385`, invocation). Changing how a tool is invoked may require updating both the `.txt` file and the registry builder.

## LLM shell tool order + exit semantics

`tool/shell/execute.ts`: `parse(params.command)` runs unconditionally BEFORE the permission `ask` and the spawn (a parser/WASM failure kills every shell call), the spawn block is `.pipe(Effect.orDie)` (~`:396`) so `ENOENT`/bad `cwd` surface as defects rather than clean errors, and a NON-ZERO exit returns normally with the code in `metadata.exit` (empty output collapses to `"(no output)"`) — so a failing command can look like "shell did nothing".
