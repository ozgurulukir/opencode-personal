# PR #845 Round 1 Adversarial Review

- Branch: `fix/845-effect-stable-4.2.x`
- HEAD reviewed: `1915724d`
- Scope: `git diff origin/main...HEAD` (150 files, +6059/-3193)
- Mode: read-only review of the full branch diff plus targeted source and Effect 4.2.1 type-definition spot-checks. No code edits were made by this reviewer.

VERDICT=APPROVE_WITH_NITS
TEAM_APPROVED=false

The approval flag is false because this verdict carries nits: under the team gate, only a clean approve with zero blocking findings may set it true. No blocking (correctness-, security-, or contract-breaking) defect was proven in the areas inspected; the findings below are widenings, generated-type noise, and regen fragility that should be tracked as follow-ups, not merge blockers.

## Findings

| # | File:line | Severity | Finding and evidence |
|---|-----------|----------|----------------------|
| 1 | `packages/opencode/src/config/permission.ts:51`; `packages/sdk/js/src/v2/gen/types.gen.ts:1939` | NIT | Permission runtime schema widened from `StructWithRest` (declared keys, Action-only for `todowrite`, `question`, `webfetch`, `websearch`, `codesearch`, `doom_loop`) to a plain `Schema.Record(String, Rule)`, so action-only keys now accept the object form at runtime. User key order — the security-relevant property, since `packages/opencode/src/permission/index.ts:458` iterates `Object.entries(permission)` — is preserved by Record parsing, which is the documented intent in the `permission.ts` comment block. Side effect: generated SDK `PermissionConfig` collapses to `{ [key: string]: PermissionRuleConfig }`, losing the declared-key shape present on origin. Runtime behavior for existing configs is preserved; strictness/autocomplete regress. Follow-up: restore declared keys in the SDK patch. |
| 2 | `packages/sdk/js/src/v2/gen/types.gen.ts:2105`, `:2606`; `packages/sdk/js/script/build.ts:171` | NIT | SDK emits five structurally identical `Config` bodies (`Config`, `Config1`-`Config4`, verified byte-identical modulo name) and config-update parameters are typed `Config1` rather than `Config`. The build patch restores the wire/body param key (`config1?: Config1` -> `config?: Config1`, `key: "config1"` -> `key: "config"`) but not the type name. Structurally identical duplicates are assignment-compatible, so this is surface noise and confusion, not a runtime break. |
| 3 | `packages/sdk/js/src/v2/gen/types.gen.ts:784`, `:6438`; `packages/sdk/js/script/build.ts:141` | NIT | `NotFoundErrorEncoded` is retained (28 references) alongside plain `NotFoundError` with an identical body; the build script's `SKIP` set preserves it deliberately. This is an additive duplicate export, not a breaking rename, but the script comment claims an alias in `src/v2/client.ts` that does not exist as an explicit alias (only `export *`). Comment accuracy follow-up. |
| 4 | `packages/sdk/js/script/build.ts:148` | NIT | The Encoded-name patch uses `replaceAll(name, ...)` after collecting names with a word-boundary regex. Replacement itself is unbounded, so a future generated string literal or comment containing an `*Encoded` identifier would be rewritten. Current generated output passes the script's own assertions (single `VcsApplyError`, no `PromptEncoded`/`config1` remnants) and tsc gate. Regen-time fragility only; consider identifier-aware replacement. |
| 5 | `packages/core/src/effect-zod.ts:156`, `:206-215` | NIT | Filter translation covers the 4.2.1 representation ids confirmed in the installed `effect@4.2.1` bundle (`isBetweenLength`, `isStartingWith`, `isEndingWith`), but 4.2.1's including-filter id is `isIncluding`, which has no case and falls through to the generic `.superRefine` path at line 156. Runtime validation is preserved by the fallback; only the emitted JSON Schema constraint is lost. No in-repo usage of the old include filter was found (only `isBetween` in tests). |
| 6 | `packages/core/src/cross-spawn-spawner.ts:114` | NIT | Env conversion now unwraps `Redacted` values (correct for 4.2.1) but silently skips `undefined` values. Under `extendEnv`, an `undefined` entry therefore inherits the parent value instead of unsetting it, a semantic divergence from the origin spread behavior. No test in the inspected diff pins either behavior; add one or document the choice. |
| 7 | `packages/core/src/cross-spawn-spawner.ts:446` | NIT | New required `exitStatus` maps `(code, sig)` from the close event; when `code` is null it casts `sig as ChildProcess.Signal`. If both are null (close-fallback path), `Signaled.signal` would be null despite the non-null type. Edge-case type-safety hole in an otherwise faithful port; consumers switching on `signal` should be aware. |
| 8 | `packages/opencode/src/util/named-schema-error.ts:32` | NIT | Empty-field error payloads widen from `Schema.Struct({})` to `Record(String, Unknown)` behind a documented compatibility cast (`Schema.Codec<DataOf<Fields>, DataOf<Fields>>`), because 4.2.1 encodes an empty struct as `{"not":{"type":"null"}}` which the SDK generator turns into `unknown`. Wire `{}` shape is preserved, but parsing now accepts arbitrary extra data fields on empty-payload errors. Permissive-receive tradeoff, consistent with findings 1 and 5. |

Blocking findings: 0. Nits: 8.

## Spot-checks performed

- (a) `effect-zod.ts`: `.run()` replaced by `SchemaGetter.run(link.decode, ...)` in `decode()` (line 127) and `extractDefault()` (line 307); filter renames verified against 4.2.1 representation ids in the installed bundle. Fallback behavior confirmed at line 156.
- (b) `cross-spawn-spawner.ts`: stable `effect/process/*` imports; `Redacted.value` unwrapping for env (line 114) and args (line 287); numeric stdin/stdout/additionalFd passthrough; `exitStatus` required by 4.2.1 handle. `toPlatformError` (line 84) still joins raw args, but `Redacted` stringifies to its redacted form, so no secret leakage is introduced on the error path — actual spawns unwrap, diagnostics stay redacted.
- (c) `httpapi/event.ts`: handler captures `InstanceRef`, dies loudly if absent, and applies `Stream.provideService(InstanceRef, instance)` to `bus.subscribeAll()` before `takeUntil`. Provision wraps the whole stream, covering the lazy `InstanceState.get` inside the bus subscription; backpressure path (`Stream.fromPubSub`) unchanged.
- (d) Middleware: authorization now uses `Base64.decodeString` (verified present in 4.2.1 with `Result` return; decode failures yield an empty credential, fail-closed when a password is configured); schema-error and workspace-routing diffs are import-only; `server.ts` moves `TcpAddress` to `InetAddressV4/V6` per 4.2.1.
- (e) Config/permission: `propertyOrder: "original"` removal in `config/parse.ts` and `config/agent.ts` compensated by the Record change in finding 1; inner permission order is preserved end-to-end.
- (f) Sockets: 4.2.1 `Reader.pull` yields non-empty batches and never completes (close fails with `SocketError`), matching the `Effect.forever(reader.pull ...)` loops in `handlers/pty.ts:172` and `middleware/proxy.ts:73`; `SocketCloseError` carries `_tag`/`code`/`closeReason`, matching `proxy.ts:81`; writer is detached/scope-independent per the 4.2.1 contract, so acquiring it before the reader in PTY does not discard early writes (they fork-suspend). PTY resize is the REST update route, unaffected. Handshake ordering (reader acquisition after `pty.connect`) is preserved and commented.
- (g) SDK generation: include the `config` body-param restoration, `VcsApplyError` dedupe assertion, and five identical Config bodies — see findings 2-4. App call site `global-sync.tsx` passes `{ config }`, which the patched client accepts.
- (h) Empty-payload widening: see finding 8; rationale and cast are documented in-code with wire-identity argument.
- (i) Authorization/Base64: see (d).
- (j) Branch hygiene: the dependabot unpause touches only `.github/dependabot.yml`; merge/revert noise commits present in history are cosmetic and do not alter the HEAD tree beyond the reviewed diff.

## Residual risks

- No tests were executed in this round (budget-constrained, read-only pass). CI must gate the merge, in particular: `packages/opencode/test/server/httpapi-event.test.ts`, `httpapi-pty-websocket.test.ts`, `httpapi-authorization.test.ts`, `httpapi-config.test.ts`, config permission/parse tests, `packages/opencode/test/util/effect-zod.test.ts`, core cross-spawn tests, and typechecks for `packages/opencode`, `packages/app`, and `packages/sdk/js`.
- PTY/proxy/event correctness above is verified by contract reading against 4.2.1 `.d.ts` definitions, not by runtime exercise. Socket scope-close semantics (suspended `pull` must fail when the acquisition scope closes) are load-bearing for shutdown latency.
- SDK generation is one Effect minor away from patch drift (finding 4); the build script fails loudly on the known shapes, which is the right failure mode.
- Windows-specific paths (process-group kill fallback, `overlapped` pipes) were read but not exercised on this host.
