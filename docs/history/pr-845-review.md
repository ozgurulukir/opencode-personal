# PR #845 Round 2 Adversarial Review

- Branch: `fix/845-effect-stable-4.2.x`
- HEAD reviewed: `dc2e9f48` (incl. nit-fix commit, 3 files +21/-6)
- Base diff: `git diff origin/main...HEAD` (151 files, +6119/-3192; includes this review file's round-1 content)
- Round-1 baseline: `docs/history/pr-845-review.md` @ `1915724d` — VERDICT=APPROVE_WITH_NITS, TEAM_APPROVED=false, 0 blocking, 8 nits
- Mode: read-only adversarial re-review (no code edits/commits/push/PR by this reviewer). Verified against installed `effect@4.2.1` / `zod@4.6.7` bundles in the main checkout `node_modules`.

VERDICT=APPROVE_WITH_NITS
TEAM_APPROVED=false

The approval flag stays false because remaining follow-up nits (#1, #2, #4, #8, plus two new cosmetic nits N1/N2 below) are still open against this PR: under repo doctrine `TEAM_APPROVED=true` requires a clean APPROVE with zero BLOCKING and zero remaining nits. Reasoning for not waiving #1/#2/#4/#8: they are tracked, documented follow-ups whose runtime/wire behavior is preserved (see disposition table), so they do not block merge — but they are real SDK-surface/regen defects, not closed work, and counting them as "no longer nits" would misrepresent the PR state. No BLOCKING finding was proven in round 2.

Blocking findings: 0. Nits: 6 (4 remaining round-1 follow-ups + 2 new cosmetic).

## Disposition of round-1 nits

| # | Round-1 nit | Round-2 disposition | Evidence |
|---|-------------|---------------------|----------|
| 1 | `permission.ts` Record widening → SDK `PermissionConfig` shape loss | REMAINING-FOLLOW-UP (non-blocking) | `packages/opencode/src/config/permission.ts:23-27,51,75-78`: runtime is `Schema.Record(String, Rule)` with `DeclaredKeys` kept only as a type-level nominal (`Info = Record & DeclaredKeys`); generated `PermissionConfig` (`types.gen.ts:1939-1943`) is `PermissionActionConfig \| { [key: string]: PermissionRuleConfig }`. Re-verified: user key order (security-relevant, `permission/index.ts` iterates `Object.entries`) is preserved by Record parsing; wire shape unchanged; only strictness/autocomplete for action-only keys (`todowrite`, `question`, `webfetch`, `websearch`, `codesearch`, `doom_loop`) regressed. No new breakage evidence. |
| 2 | Five identical `Config` bodies, param typed `Config1` | REMAINING-FOLLOW-UP (non-blocking) | Re-extracted bodies from `types.gen.ts` (`Config` :2606, `Config1` :2105, `Config2` :2439, `Config3` :2272, `Config4` :1761): byte-identical modulo type name (verified programmatically). `sdk.gen.ts:507,646` params are `config?: Config1` with `key: "config"` body mapping. App call site `global-sync.tsx:468` passes `{ config }` typed as plain `Config` — assignment-compatible. Surface noise only. |
| 3 | `build.ts` comment claimed non-existent alias in `client.ts` | FIXED in `dc2e9f48` | New comment (`build.ts:132-138`) now reads "both names are exported from the generated types; `src/v2/client.ts` re-exports them via `export *`", which matches reality: `client.ts:1` is exactly `export * from "./gen/types.gen.js"`. Also corrects "Two names excluded" → "One name is excluded" with `VcsApplyError` deduped separately (:139-141). |
| 4 | `build.ts` `replaceAll` fragility in Encoded-name patch | REMAINING-FOLLOW-UP (non-blocking) | `build.ts:148-152` still uses unbounded `replaceAll` after word-boundary collection. Verified current generated output is clean: single `^export type VcsApplyError =` (:743), zero `PromptEncoded`, zero `config1` in `sdk.gen.ts`, zero other `*Encoded` remnants in `types.gen.ts` besides `NotFoundErrorEncoded`. Assertions at `build.ts:164-177` are reachable-true on current output (not false-positive). Regen-time fragility only, fails loudly. |
| 5 | `effect-zod.ts` missing `isIncluding` case | FIXED in `dc2e9f48` | `effect-zod.ts:217-218`: `case "isIncluding": return call(out, "includes", payload.includes)`. Verified vs bundles: effect 4.2.1 `Schema.js:4030-4041` defines `isIncluding(includes)` with `id: "effect/schema/isIncluding"`, `payload: { includes }` — operand shape matches exactly (parallel to `isStartingWith`/`isEndingWith` payloads). Zod 4.6.7 `v4/classic/schemas.d.ts:95` declares `ZodString.includes(value: string)`. `call()` helper (:229-232) returns `undefined` if the method is absent, preserving the `.superRefine` fallback. Note: vs origin the case id was already renamed `isIncludes`→`isIncluding` in the migration; `dc2e9f48` re-adds the case dropped in the `1915724d` tree. |
| 6 | `cross-spawn-spawner.ts` env `undefined` silently skipped under `extendEnv` | FIXED in `dc2e9f48` | `cross-spawn-spawner.ts:118-126`: extend path spreads `process.env` then `delete merged[key]` for `undefined` values. Matches Effect 4.2.1 contract verbatim (`ChildProcess.d.ts` CommandOptions.env: "A variable set to `undefined` is then removed from the child environment"). Non-extend path (:110-117 `convert()`) correctly omits `undefined` entries — absence means unset when env replaces inherited env. `Redacted` unwrapping preserved on both paths. |
| 7 | `exitStatus` both-null `(code, sig)` → null `Signaled.signal` | FIXED in `dc2e9f48` | `cross-spawn-spawner.ts:454-461`: `(sig ?? "SIGUNKNOWN") as ChildProcess.Signal`. Sentinel safety verified by grep: `Signaled` occurs exactly once in the repo (this producer); `exitStatus` occurs only here plus three test fake handles all returning `{ _tag: "Exited" }` (`local-runner.test.ts`, `installation/index.test.ts`, `project.test.ts`). No production consumer reads `.signal` string values, so no switch can misfire. Both-null reachability confirmed via spawn close-fallback (:306-310, `exit ?? args` when `exit` never fired). |
| 8 | Empty-payload `Record` widening in `named-schema-error.ts` | REMAINING-FOLLOW-UP (non-blocking) | `named-schema-error.ts:20-35`: empty fields → `Record(String, Unknown)` behind documented `Schema.Codec<DataOf<Fields>, DataOf<Fields>>` cast; also `server/event.ts:9-10` (`Connected`/`Disposed`). Wire `{}` payload preserved; parsing now accepts arbitrary extra data fields on empty-payload errors (permissive-receive). Documented tradeoff, no wire break. |

Fixed: #3, #5, #6, #7. Remaining follow-ups: #1, #2, #4, #8.

## New findings (fresh-eyes pass, round 2)

| # | File:line | Severity | Finding |
|---|-----------|----------|---------|
| N1 | `packages/opencode/src/storage/storage.ts:108,153,167,195` | NIT | Migration decoders left as `decodeRoot(x, )` with trailing empty argument after dropping the removed `{ onExcessProperty: "preserve" }` option. Behavior-preserving (Effect 4.2.1 `Schema.d.ts:12403`: default `onExcessProperty: "ignore"` "matches the decoder default", and `"preserve"` is not a valid 4.2.1 value), but the `, )` residue is sloppy and should be cleaned (`decodeRoot(x)`). No rerun risk: `decodeUnknownOption` defaults verified. |
| N2 | `packages/opencode/test/session/llm.test.ts:1531` | NIT | Test title still says "(beta.107 OtelTracer path)" on a 4.2.1 codebase. Cosmetic stale label only; test body unaffected. (Only `beta.107` string left in source besides unrelated `bun.lock` peer-range noise.) |

Fresh-eyes checks with negative results (no new BLOCKING):

- Leftover unstable imports: none. Zero `effect/unstable/*` in HEAD tree outside `node_modules`; all `effect/http`, `effect/http-api`, `effect/process`, `effect/socket`, `effect/encoding` imports resolve under 4.2.1 (typecheck exit 0, below).
- Thrown-vs-yielded `TaggedError` misuse: only two `throw`/`die` additions in src diff — accounted-error comment in `account.ts` and the deliberate `Effect.die` for missing `InstanceRef` in `httpapi/event.ts:86` (loud failure by design, round-1 spot-check (c) endorsed). No new `yield* new Error` misuse introduced.
- `Config`/`Boolean` leftovers: `flag.ts:66-71` correctly migrated to `Config.Boolean(name).pipe(Config.withDefault(false))`; no `Config.schema(...)` remnants. `Schema.Boolean` hits are ordinary schema uses, unchanged.
- Lockfile beta strings: `bun.lock:2095` pins `effect@4.2.1`; catalog in `package.json` pins `effect`/`@effect/*` to `4.2.1`. No `4.0.0-beta.107` effect strings remain.
- SDK renames in app: zero `Config1`/`PromptEncoded`/`NotFoundErrorEncoded` in `packages/app/src`; app uses plain `Config` (`global-sync.tsx:2,468`). Zero `Config1`/`PromptEncoded` in any non-generated src.
- `filesystem.ts` `DirEntry` rename (`file`/`directory`/`symlink`/`other` → `Directory`/`File`/`SymbolicLink`/`Unknown`, `filesystem.ts:20,72-79`): round-1 did not scrutinize this. Verified internally consistent — all consumers already compare against new literals (`file/index.ts:373,381,618`; `tool/read.ts:79-87`), head typecheck passes. Non-blocking.
- `build.ts` patch assertions reachable-false on current gen output: NO. Verified directly: exactly one `VcsApplyError` body decl, no `PromptEncoded`, no `config1`, `NotFoundError`/`NotFoundErrorEncoded` bodies identical modulo name.

## Spot-checks executed (round 2)

- `bun test test/util/effect-zod.test.ts` (from `packages/opencode`, Bun 1.4.5): **61 pass, 0 fail**, 161 expect() calls. Includes `isStartingWith`/`isEndingWith` JSON-Schema tests; no `isIncluding` test exists (case verified against bundles instead).
- `bun run --cwd packages/opencode typecheck`: **exit 0** (`tsgo --noEmit` clean). Environment note: worktree initially lacked gitignored WASM glue (`src/search/wasm/ort-wasm-simd-threaded.*`, produced by `copy-wasm-glue` postinstall) causing one spurious TS2307; copying the gitignored artifacts from the main checkout (same HEAD `dc2e9f48`) made typecheck pass. Not a branch defect. Ad-hoc `node_modules` symlinks used for the runs were removed afterward.

## Residual risks

- Full package suites were not run in round 2 (only the mandated targeted test + typecheck). CI must still gate: `httpapi-event`, `httpapi-pty-websocket`, `httpapi-authorization`, `httpapi-config`, config permission/parse, core cross-spawn-spawner, and typechecks for `packages/app` (`tsgo -b`) and `packages/sdk/js`.
- PTY/proxy/event socket semantics remain contract-read verified, not runtime-exercised on this host; Windows paths (`overlapped` pipes, process-group kill) unexercised.
- SDK regen remains one Effect minor from patch drift (#4); build script fails loudly on known shapes, which is the correct failure mode.
