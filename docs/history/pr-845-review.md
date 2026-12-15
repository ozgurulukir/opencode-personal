# PR #845 (PR #869) Round 3 Final Review

- Branch: `fix/845-effect-stable-4.2.x`
- HEAD reviewed: `f3cf83a9` (chore(effect): clean decoder residue + stale beta label (#845))
- Base: `main`; full diff `git diff origin/main...HEAD` (152 files, +6131/-3193; includes this review file itself)
- Round-2 baseline: `docs/history/pr-845-review.md` @ `dc2e9f48` — VERDICT=APPROVE_WITH_NITS, TEAM_APPROVED=false, 0 blocking, 6 nits (4 round-1 follow-ups + N1/N2)
- Delta since round 2: `git log dc2e9f48..HEAD` = `334a882d` (round-2 review doc only, 1 file) + `f3cf83a9` (2 source/test files, 5+/5-). `git log f3cf83a9..HEAD` is empty — HEAD is exactly `f3cf83a9`, matching PR #869 `headRefOid`.
- Mode: read-only final review (read + bash only; no code edits/commits/push/PR/merge by this reviewer). The only file written is this review document.

VERDICT=APPROVE
TEAM_APPROVED=true

Blocking findings: 0. Nits: 0 (excluding out-of-PR tracked follow-ups #870-#873, listed below and not counted as PR nits).

Rationale: zero BLOCKING and zero NEW nits in the PR diff, and the four remaining round-1 follow-ups are now properly filed as separate OPEN follow-up issues with acceptance criteria (#870-#873, non-blocking rationale confirmed per issue body). The two round-2 cosmetic nits (N1/N2) are fixed in `f3cf83a9` and verified behavior-identical. CI on PR #869 is fully green at this HEAD.

## CI confirmation (`gh pr checks 869`, head `f3cf83a9`)

All SUCCESS/pass: `typecheck`, `app-tests`, `diff-wasm`, `github-action`, `consistency`, `CodeQL`, `Analyze (actions)`, `Analyze (javascript-typescript)`, `Analyze (python)`, `Analyze (rust)`, `.github/dependabot.yml`. No failing, pending, or skipped-required checks.

## Disposition of all round-1/2 nits

| # | Nit | Round-3 disposition | Evidence |
|---|-----|---------------------|----------|
| 1 | `permission.ts` Record widening → SDK `PermissionConfig` shape loss | TRACKED out-of-PR in #870 (OPEN, non-blocking) | Issue #870 verified OPEN via `gh issue view 870`: title "SDK PermissionConfig loses declared-key shape after Effect 4.2.1 Record widening", Origin/Evidence/Why-non-blocking/Acceptance-criteria (3 checkboxes: restore declared-key strictness incl. Action-only keys, wire unchanged + key order preserved, typechecks green). Runtime/wire preserved; only generated TS type degraded — non-blocking rationale confirmed. |
| 2 | Five identical `Config` bodies, param typed `Config1` | TRACKED out-of-PR in #871 (OPEN, non-blocking) | Issue #871 verified OPEN: "SDK emits 5 duplicate Config bodies (Config..Config4), param typed Config1", 3 acceptance checkboxes (single Config / dedupe in build.ts patch, params `config?: Config` with body key `"config"`, SDK build + typechecks green). Wire/runtime identical; generated-surface wart only — rationale confirmed. |
| 3 | `build.ts` comment claimed non-existent alias in `client.ts` | FIXED in `dc2e9f48` (round 2) | Unchanged since round 2; no delta in `build.ts` in `f3cf83a9`. |
| 4 | `build.ts` `replaceAll` fragility in Encoded-name patch | TRACKED out-of-PR in #872 (OPEN, non-blocking) | Issue #872 verified OPEN: "SDK build.ts Encoded rename uses unbounded replaceAll", 3 acceptance checkboxes (identifier-aware rename, retain post-patch assertions, regen byte-identical). Build-time only, fails loudly, current output clean — rationale confirmed. Note: issue body labels this "Follow-up nit #4 (filed third in this batch; review numbering #8 in the task brief)" — numbering alias noted, substance matches round-1 #4 / round-2 #4. |
| 5 | `effect-zod.ts` missing `isIncluding` case | FIXED in `dc2e9f48` (round 2) | Unchanged since round 2; spot-check test suite green (below). |
| 6 | `cross-spawn-spawner.ts` env `undefined` silently skipped under `extendEnv` | FIXED in `dc2e9f48` (round 2) | Unchanged since round 2. |
| 7 | `exitStatus` both-null `(code, sig)` → null `Signaled.signal` | FIXED in `dc2e9f48` (round 2) | Unchanged since round 2. |
| 8 | Empty-payload `Record` widening in `named-schema-error.ts` | TRACKED out-of-PR in #873 (OPEN, non-blocking) | Issue #873 verified OPEN: "Empty-payload errors accept arbitrary fields (Record widening after Effect 4.2.1)", 3 acceptance checkboxes (decide strict-empty representation, pin decode behavior with tests, wire `{}` + typechecks green). Wire preserved; permissive-receive strictness regression only — rationale confirmed. |
| N1 | `storage.ts` `decodeRoot(x, )` residue (:108,153,167,195) | FIXED in `f3cf83a9` | See verification below. |
| N2 | `llm.test.ts:1531` title "(beta.107 OtelTracer path)" | FIXED in `f3cf83a9` | See verification below. |

Summary: Fixed in-PR — #3, #5, #6, #7 (round 2) + N1, N2 (round 3). Tracked out-of-PR (not PR nits) — #1→#870, #2→#871, #4→#872, #8→#873. Remaining in-PR nits: 0.

## Verification of `f3cf83a9` hunks (behavior-identical)

`git show f3cf83a9`: 2 files, 5 insertions / 5 deletions.

- N1 `packages/opencode/src/storage/storage.ts` (4 hunks): `decodeRoot(yield* fs.readJson(msgFile), )` → `decodeRoot(yield* fs.readJson(msgFile))` (:108); `decodeSession(session, )` → `decodeSession(session)` (:153); `decodeMessage(message, )` → `decodeMessage(message)` (:167); `decodeSummary(raw, )` → `decodeSummary(raw)` (:195). The four decoders are `Schema.decodeUnknownOption(...)` consts (`storage.ts:55-58`) taking a single value argument — the removed trailing `, ` was an empty slot (no second argument was ever passed; in JS `f(x, )` === `f(x)`). No options object was dropped in this commit (that removal happened earlier: `"preserve"` is not a valid Effect 4.2.1 `onExcessProperty` value, and the 4.2.1 default `"ignore"` "matches the decoder default" per round-2 bundle check). Behavior-identical confirmed. Post-fix grep: zero `, )` residue in the file.
- N2 `packages/opencode/test/session/llm.test.ts:1531`: test title `"(beta.107 OtelTracer path)"` → `"(OtelTracer path)"`. String-literal-only change to a test name; test body (`state.server` guard onward) untouched. Behavior-identical confirmed.

## New findings (fresh-eyes final pass, round 3)

None. No new BLOCKING and no new nits in the PR diff.

Delta reviewed: `git diff dc2e9f48..HEAD` = round-2 review doc (`334a882d`, docs only) + the verified `f3cf83a9` cosmetic commit. No post-`f3cf83a9` commits (`git log f3cf83a9..HEAD` empty).

Grep sweep (negative results):

- Unstable imports: zero `effect/unstable` anywhere under `packages/` (excluding `node_modules`); zero hits for the combined `effect/unstable|4.0.0-beta|beta.107` pattern in `packages/`.
- Beta strings: zero `beta.107` / `4.0.0-beta` in `packages/` TS/TSX/JSON sources. Catalog pins `effect: 4.2.1` (`package.json:51`); `bun.lock:2095` resolves `effect@4.2.1`.
- SDK caller renames: zero `Config1` / `PromptEncoded` / `NotFoundErrorEncoded` in non-generated sources (`packages/app/src`, `packages/opencode/src`, `packages/opencode/test`).
- Round-2 negative checks (unstable imports resolving under 4.2.1, TaggedError throw/yield, `Config.Boolean` migration, `DirEntry` rename consistency, build.ts assertions reachable-true) carry forward: the only delta since round 2 is the two verified cosmetic hunks, so none of those areas changed.

## Spot-checks executed (round 3)

- `bun run --cwd packages/opencode typecheck` (Bun 1.4.5 from `~/.bun/bin`): **exit 0** (`tsgo --noEmit` clean, no output beyond the command banner).
- `bun test test/util/effect-zod.test.ts` (from `packages/opencode`): **61 pass, 0 fail**, 161 expect() calls, exit 0.
- Environment note (same as round 2, not a branch defect): this worktree has no `node_modules` and lacks the gitignored WASM glue (`packages/opencode/src/search/wasm/ort-wasm-simd-threaded.*`, produced by `copy-wasm-glue` postinstall). For the runs above, `node_modules` (root + `packages/opencode`) was symlinked from the main checkout — which is at the identical HEAD `f3cf83a9` on `fix/845-effect-stable-4.2.x` — and the two gitignored WASM artifacts were copied in. All ad-hoc symlinks/copies were removed afterward; `git status` clean.

## Residual risks

- Tracked follow-ups #870-#873 remain open by design and are out-of-PR work (SDK type strictness, Config dedupe, build.ts rename hardening, empty-payload decode strictness). None blocks this merge; each carries acceptance criteria in its issue body.
- Full package suites were not run locally in round 3 (only the mandated targeted test + typecheck); PR #869 CI (typecheck, app-tests, diff-wasm, github-action, consistency, CodeQL) is fully green at `f3cf83a9` and gates the merge.
- PTY/proxy/event socket semantics and Windows paths remain contract-read verified from rounds 1-2, not runtime-exercised on this host.
