# SDK regen evidence — sdk_regen (PR #845 landing prep wave 1)

- Worktree: /home/aristo/Projects/opencode-personal/.kervan/worktrees/team-9308cf2e-sdk_regen
- Branch in worktree: kervan/worktree/team-9308cf2e-sdk_regen (HEAD 1f9ceb5fd7cd6aa6af84f837e6d0930750eee3a2 "deps(effect): migrate beta.107 to stable 4.2.1" — the fix/845-effect-stable-4.2.x tip)
- Bun: 1.4.5 via $HOME/.bun/bin/bun (not on default PATH in this shell; `export PATH="$HOME/.bun/bin:$PATH"` used for every bun invocation)
- Prereq: fresh worktree had no node_modules → ran `bun install` (exit 0, 1471 packages, no bun.lock churn: `git status --porcelain` empty after install). packages/diff-wasm/pkg/ already present.

## 1) Generator command — FAILED (STOP per instructions)

Command: `bun run --cwd packages/sdk/js build`  (packages/sdk/js/script/build.ts → `bun dev generate > openapi.json` in packages/opencode, then @hey-api/openapi-ts into src/v2/gen, prettier, post-gen patches, `bun tsc`)
Exit: 1 overall; inner `tsc` exited with code 2. Log: 64 lines (/tmp/sdk_regen_build.log, ANSI-stripped copy /tmp/sdk_regen_build_clean.log).

Generation itself succeeded (`[Job 1] ✓ .../packages/sdk/js/src/v2/gen · 3 files · 854ms`, post-gen patches applied), but the script's final `bun tsc` failed because Effect 4.2.1's OpenAPI now emits `*Encoded` type names (and drops some unencoded aliases) that hand-written `src/v2/legacy.ts` / `src/v2/session-reducer.ts` still import from `./client.js`.

Exact error tail (verbatim, ANSI codes stripped):

```
src/v2/gen/client/types.gen.ts 94ms
src/v2/legacy.ts(7,3): error TS2724: '"./client.js"' has no exported member named 'PromptAgentAttachment'. Did you mean 'PromptAgentAttachmentEncoded'?
src/v2/legacy.ts(8,3): error TS2305: Module '"./client.js"' has no exported member 'PromptFileAttachment'.
src/v2/legacy.ts(9,3): error TS2724: '"./client.js"' has no exported member named 'PromptSubtaskAttachment'. Did you mean 'PromptSubtaskAttachmentEncoded'?
src/v2/legacy.ts(12,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageAssistant'. Did you mean 'SessionMessageAssistantEncoded'?
src/v2/legacy.ts(13,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageAssistantTool'. Did you mean 'SessionMessageAssistantToolEncoded'?
src/v2/legacy.ts(183,14): error TS7006: Parameter 'item' implicitly has an 'any' type.
src/v2/legacy.ts(184,11): error TS7006: Parameter 'item' implicitly has an 'any' type.
src/v2/legacy.ts(202,20): error TS7006: Parameter 'item' implicitly has an 'any' type.
src/v2/legacy.ts(203,19): error TS7031: Binding element 'uri' implicitly has an 'any' type.
src/v2/legacy.ts(203,24): error TS7031: Binding element 'mime' implicitly has an 'any' type.
src/v2/legacy.ts(203,30): error TS7031: Binding element 'name' implicitly has an 'any' type.
src/v2/legacy.ts(204,37): error TS7006: Parameter 'file' implicitly has an 'any' type.
src/v2/legacy.ts(204,43): error TS7006: Parameter 'index' implicitly has an 'any' type.
src/v2/legacy.ts(349,31): error TS7006: Parameter 'item' implicitly has an 'any' type.
src/v2/legacy.ts(349,37): error TS7006: Parameter 'index' implicitly has an 'any' type.
src/v2/session-reducer.ts(2,3): error TS2305: Module '"./client.js"' has no exported member 'Prompt'.
src/v2/session-reducer.ts(4,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageAssistant'. Did you mean 'SessionMessageAssistantEncoded'?
src/v2/session-reducer.ts(5,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageCompaction'. Did you mean 'SessionMessageCompactionEncoded'?
src/v2/session-reducer.ts(6,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageShell'. Did you mean 'SessionMessage'?
src/v2/session-reducer.ts(7,3): error TS2724: '"./client.js"' has no exported member named 'SessionMessageToolStateCompleted'. Did you mean 'SessionMessageToolStateCompletedEncoded'?
src/v2/session-reducer.ts(123,35): error TS7006: Parameter 'item' implicitly has an 'any' type.
error: "tsc" exited with code 2
ShellError: Failed with exit code 2
 exitCode: 2,
   stdout: "src/v2/legacy.ts(7,3): error TS2724: ... (same 21 errors duplicated in ShellError stdout) ...\n",
   stderr: "error: \"tsc\" exited with code 2\n",

      at new ShellPromise (native:75:16)
      at BunShell (native:195:35)

Bun v1.4.5 (Linux x64)
error: script "build" exited with code 1
```

Full head of log also verbatim in agent output: `$ bun ./script/build.ts`, `$ bun run --conditions=browser ./src/index.ts generate`, `INFO ... service=file init`, hey-api v0.99.0 deprecation warning for `instance`, prettier listing (gen files rewritten, client.ts/context-budget.ts/event-time.ts/index.ts/legacy.ts/server.ts/session-reducer.ts "(unchanged)").

Per task instruction ("If it fails, report the exact error tail and STOP — do not edit generator code, do not revert"): NO generator/hand-written source edits made, NO revert, typechecks NOT run (they were conditioned on success).

## 2) Git evidence after failed build (partial regen left in tree, untouched)

`git status --porcelain packages/sdk/js`:
```
 M packages/sdk/js/src/v2/gen/sdk.gen.ts
 M packages/sdk/js/src/v2/gen/types.gen.ts
?? packages/sdk/js/openapi.json
```
(`git status --porcelain` whole-tree identical — no other paths touched; `dist/` is gitignored via packages/sdk/.gitignore:6 and was partially rebuilt before tsc failed.)

`git diff --stat packages/sdk/js`:
```
 packages/sdk/js/src/v2/gen/sdk.gen.ts   |   14 +-
 packages/sdk/js/src/v2/gen/types.gen.ts | 8255 ++++++++++++++++++++-----------
 2 files changed, 5487 insertions(+), 2782 deletions(-)
```

`openapi.json` (890713 bytes) remains because script/build.ts does `rm openapi.json` only after successful `bun tsc`. It is untracked — orchestrator should delete it (or keep for inspection), NOT commit it.

## 3) Nature of the regenerated diff (read-only inspection, no edits)

- sdk.gen.ts (14 lines): `Config as Config3` → `Config1` (param `config` → `config1` in GlobalConfigUpdate/ConfigUpdate), `Prompt` → `PromptEncoded` in Session prompt payload.
- types.gen.ts (274 removed / 430 added `export type` lines): Effect 4.2.1 OpenAPI reordering + `*Encoded` renames, e.g. `Prompt`→`PromptEncoded`, `OutputFormatText`→`OutputFormatTextEncoded`, `OutputFormat`→`OutputFormatTextEncoded | OutputFormatJsonSchemaEncoded`, `Question*`→`Question*Encoded`, `SessionMessage*`→`*Encoded`, `PromptAgentAttachment`→`PromptAgentAttachmentEncoded`, `PromptFileAttachment`/`PromptSubtaskAttachment` gone (with suggestion to `*Encoded`), `SessionMessageShell` gone (suggestion `SessionMessage`).

## 4) Typechecks

NOT RUN — task step 3 is conditioned on generator success ("After success: ... If changes exist: run typechecks"). Generator failed. Orchestrator must fix legacy.ts/session-reducer.ts imports (or server Schema Encoded naming) first, then re-run build + both typechecks.

## 5) Constraints honored

No `bun test` from root; no interactive `bun run dev` (only non-interactive `bun dev generate` inside the build script); no commits/push/PR; no source edits; no revert.
