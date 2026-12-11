# V2 session service — projection and shared-engine architecture

## Architecture: V2 is a read model backed by a shared prompt engine

The V2 session service (`v2/session.ts`) is **not** an in-progress migration target.
It is a stable two-layer design:

- **Reads** (`get`, `list`, `messages`, `context`) query the `SessionTable` /
  `SessionMessageTable` directly via Drizzle — they do **not** call V1 services and
  work without any V1 service provided.
- **Writes** (`create`, `prompt`, `shell`, `skill`, `subagent`, `compact`) use the
  existing session services. Prompt/loop operations use `SessionPrompt.Engine`,
  while session and compaction persistence still use the corresponding V1
  services. The shared engine emits `SessionEvent.*.Sync` unconditionally; the V2 projectors
  (`session/projectors-next.ts`) consume those events to populate
  `SessionMessageTable`, which is what the V2 read methods query.

In short: **V2 is the read projection and API facade; the shared prompt engine is
the writer for prompt/loop activity, with V1 persistence services retained at the
storage boundary.** `SessionPrompt.Service` remains a compatibility facade over
that engine for legacy callers (including the GitHub/workspace integrations and
the V1 prediction route).

If a future feature genuinely requires events to be the source of truth (e.g.
multi-session replay, real-time collaboration), that is a separate architectural
inversion — see the `_plan/` blueprint Step 4.

## Shared model-ID brands (unified 2026-09)

V1 and V2 share the `ModelID`/`ProviderID` brands — single authority in
`provider/schema.ts`; `v2/model.ts` re-exports them as `Modelv2.ID`/`Modelv2.ProviderID`.
No brand casts are needed at the delegation boundary. `VariantID` remains V2-local
(no V1 counterpart). The remaining reshape is field naming: V2 `Modelv2.Ref` uses
`{ id, providerID, variant }` while V1 callers (`SessionCompaction.create`, subagent
prompt) need `{ modelID, providerID }` — handled by the small `toPromptModel` helper
in `v2/session.ts`. The V2 service `prompt()` input takes the V1 model shape directly
(`{ providerID, modelID }` + separate `variant`), so no conversion happens on the
prompt path.

## V2 prompt() must pass agent to the shared engine

V2 `prompt()` delegates to `SessionPrompt.Engine.prompt`. If `agent` is not passed,
`createUserMessage` falls back to `agents.defaultAgent()`, detects
`current.agent !== info.agent`, and emits `AgentSwitched.Sync` — silently
overwriting the session's agent to the default. Always pass `agent` explicitly
when the caller knows the intended agent (e.g., `subagent()` passes `input.agent`).

## V2 Info schema — wiring new fields

The V2 `Info` schema (`v2/session.ts`) is a near-complete projection of V1 `Session.Info`.
The only intentionally omitted field is `summary.diffs` (lives in session_diff storage,
assembled by V1 separately). `revert` IS projected — it is a SessionTable JSON column and
its field schema is reused from `Session.Info.fields.revert` so both projections stay in
sync. When adding support for a new field, add it to the schema AND wire it in both
`fromRow()` (DB row → V2 Info) and `toV2Info()` (V1 Info → V2 Info). Missing `toV2Info`
causes the field to be lost when V1 `Session.create` returns data through the V2 write facade.

## V2 message reads normalize legacy persisted rows

`V2Session.messages()` and `session/projectors-next.ts` decode through
`SessionMessage.normalizeForDecode()` before applying the V2 schema. This keeps
old rows readable when a user message lacks `agent`/`model` (defaults come from
the session row, with a safe fallback) and when a provider persisted tool input
with one or more extra JSON-encoding layers. Running/completed/error tool input
must reach the V2 schema as a record; malformed input degrades to `{}` so one
bad historical tool call does not break the session history endpoint. Keep this
bounded compatibility pass until the deferred storage/backfill cleanup is
complete, and add regression coverage for any new legacy shape.

## V2 subagent() service dependencies

`subagent()` requires `Agent.Service` and `Config.Service` in addition to the V1
services already captured (`Session`, `SessionPrompt`, `SessionCompaction`,
`SessionStatus`, `Bus`, `SessionRevert`). They are captured via `Effect.serviceOption`
at layer build time. Tests must include `Agent.defaultLayer` in the infra layers —
otherwise `subagent()` dies with "V2Session.Agent requires the V1 Agent service to be provided".

`summarize()` uses the captured `SessionRevert.Service` for revert cleanup before
compaction (V1 HTTP handler parity). `fork()`/`summarize()` fail with the V2
`NotFoundError` when the session is missing; `init()` has no typed error channel
(`SessionPrompt.command` is infallible — V1's `mapError(BadRequest)` was dead code).

## PromptInput.model field names differ from V2 Modelv2.Ref

V1 `PromptInput.model` uses `{ modelID, providerID }` (no `id` or `variant`). V2
`Modelv2.Ref` uses `{ id, providerID, variant }`. When passing a `Modelv2.Ref` to a V1
caller (compaction, subagent's inner prompt), map `model.id` → `modelID` and drop
`variant` via the `toPromptModel` helper. The V2 service `prompt()` input already uses
the V1 shape, so its delegation passes `model`/`variant`/`messageID` straight through.

## SessionPrompt prompt blocks until loop finishes

`SessionPrompt.Engine.prompt` runs the agent loop synchronously (unless `noReply: true`);
the V1 `SessionPrompt.Service` facade has the same behavior. It returns
`MessageV2.WithParts` after the loop completes. Calling `forkChild()` +
`wait()` after `prompt()` is redundant — the result is already available when
`prompt()` returns.

## V2 subagent() posts results synthetically

`subagent()` posts the child's final assistant text back to the parent session as a
`SessionEvent.Synthetic.Sync` message (so callers observing the parent can see the
result). The `subagent()` interface returns `void`. This is the delegation design —
the child loop is driven via the shared engine, and the result is surfaced through
the event projection. If a caller needs the structured return value, it should read the
synthetic message from the parent's `messages()`.

## V2 subagent() fallback deny rules when parent agent is not resolvable

When the parent session's agent cannot be resolved, `subagent()` applies a
conservative fallback deny ruleset (`FALLBACK_DENY`: `edit`, `write`, `bash`, `task`,
`todowrite` denied — `agent/subagent-permissions.ts:16-22`) instead of silently
skipping all parent agent deny rules. This closes a security hole where Plan Mode's
`edit: { "*": "deny" }` would be bypassed if the parent agent was missing. Denying
`task`/`todowrite` too prevents a missing parent from silently widening the
subagent's tool surface to recursive subagents and TodoWrite. The fallback is
applied by the shared `resolveParentAgent()` helper (`subagent-permissions.ts:163`),
which logs a warning in the null-agent, not-found, and defect branches — a null
`parent.agent` now applies fallback too (fix 8), matching V1 `tool/task.ts`,
which uses the same helper. It returns only `{ permission }` (a structural
supertype of `Agent.Info`); the output feeds child permission derivation only.

## V2 subagent() is API-surface-only and deny-gated (no user ask yet)

As of 2026-11-06, `subagent()` has zero production callers — it is API-surface-only.
Before any child prompt/create, it runs a deny pre-check (fix 1) through the shared
`taskDenyGate()` helper (`agent/subagent-permissions.ts`), called with the parent's
LIVE agent permission when resolvable plus the parent session rules — deliberately
NOT `resolveParentAgent`'s `FALLBACK_DENY` (the fallback carries `task:*`, which
would refuse every spawn from an agent-less parent). V1's gate evaluates the same
policy via `taskDenyGateFromRuleset()` on the pre-merged `ctx.extra.permissionRuleset`.
No user ask runs until a caller supplies tool-call context (message/call
IDs) to route the permission prompt; the deny pre-check is unconditional.

## V2 subagent() resume re-syncs permission, agent, and model

When `taskID` resolves to an existing child session, `subagent()` re-syncs the
row before prompting: `Session.setPermission` always, `switchAgent` when the
agent changed, and `switchModel` when `input.model` is supplied (no-op
otherwise — V2 has no caller-model fallback). V1 `TaskTool` mirrors this via
`setPermission` / `setAgent` / `setModel` (issue #384); V1 always derives a
concrete model (`agent.model ?? caller's current model`), so its guard is a
differs-check rather than a presence check. The residual no-model divergence
(V1 converges the row to the caller's model; V2 leaves it unchanged) is
structural and pre-dates resume — V1 `Session.create` also always writes a
concrete model while V2 `create` writes `input.model` only when supplied.

## V2 subagent() max nesting depth

`subagent()` enforces a maximum nesting levels of `MAX_SUBAGENT_NESTING_LEVELS = 3` (defined in
`agent/subagent-permissions.ts`). The depth check walks the `parentID` chain
iteratively before creating the child session. If the chain length is already 4 or
more, the subagent creation is rejected with an error — 3 levels of subagents are
allowed, matching the constant name. This prevents deeply nested
recursive subagents from causing resource exhaustion.

## V2 subagent() error handling — use `Effect.fail`, not `Effect.die`

V2 `subagent()` uses `Effect.fail` for max nesting depth exceeded (recoverable typed
error), matching V1 `tool/task.ts`. Do NOT use `Effect.die` here — the caller may want
to catch and surface the error gracefully. Tests should use `Effect.catch`, not
`Effect.catchDefect`, for this path.

## V2 subagent() empty output detection

When the subagent's final assistant message has zero content parts, post a distinct
synthetic message ("Subagent produced no output parts.") instead of falling back to
the generic "completed without producing a text response." This helps the parent LLM
distinguish between "had parts but none were text" and "completely empty output."
Both fallbacks and the `findLast` text-part extraction live in the shared
`subagentResultText()` (`agent/subagent-spawn.ts`); the no-assistant-message case
stays inline in `subagent()` and posts the generic no-text fallback (it is not an
empty-parts case).

## V2 subagent() release handler must catch `cancelChild` errors

`Effect.acquireUseRelease`'s release handler runs during cleanup. If `cancelChild`
fails there, the defect propagates uncaught. The abort guard, idempotent `onAbort`
cancel, and the log-and-suppress `Effect.catch` release wrap are shared by V1 and
V2 via `subagentAbortGuard()` (`agent/subagent-spawn.ts`) — both call sites pass
their own `cancel` effect and `EffectBridge`. Do not reintroduce an unguarded
`yield* cancelChild` in a release handler.

## V2 subagent() accepts `description` for child session titles

The V2 `subagent()` interface now includes `description?: string`. The child session
title is built by the shared `subagentTitle()` (`agent/subagent-spawn.ts`) as
`${description} (@${agent} subagent)` (post fix 10), matching the V1 TaskTool's
title format. The format is pinned by consumer regexes (`subagent-footer.tsx`,
`message-timeline.tsx`) — do not change it there. Description defaulting is NOT
unified: V2 uses `input.description ?? "Subagent"`, V1 uses
`params.description || params.prompt.slice(0, 50)`. This makes
subagent sessions identifiable in the session list.

## V2 `messages()` order is safe for `find()` — no compaction reordering

V2 `messages()` queries `SessionMessageTable` directly via Drizzle with `ORDER BY
time_created DESC, id DESC`. Unlike V1's in-memory `filterCompacted()`, the V2 read
path does **not** reorder messages. So `messages.find(m => m.type === "assistant")`
reliably returns the most recent assistant message. Reserve `MessageV2.latest()` for
V1 paths where compaction reordering is possible.

## V2 subagent() error handler — use `Cause.squash(cause)` for context

When posting synthetic error messages to the parent, use `Cause.squash(cause)` instead
of manual `cause instanceof Error` checks. `Cause.squash` flattens composite causes
(`parallel`, `sequential`, `nested`) into a single error with full context, producing
more actionable error messages for the parent LLM.

## session.next.* message semantics live in the shared SDK reducer core (#736)

Message-state logic for `session.next.*` events is owned by ONE pure core,
`SessionReducer` at `@opencode-ai/sdk/v2/session-reducer`: plain JSON events
in, `SessionMessage` rows out, via an `Adapter` seam (get/update current
assistant/compaction/shell, append, finish). Consumers:

1. **Server projector** (`v2/session-message-updater.ts`): thin translation
   layer — internal Effect Schema events/messages are projected to/from the
   plain JSON shapes at the adapter boundary (DateTime `time` fields encode
   to epoch millis; server `time` fields are epoch-millis numbers). The
   SQLite adapter (`session/projectors-next.ts`) and `memory()` adapter are
   unchanged. Wire event schema unchanged.
2. **Web app** (`packages/app/src/context/global-sync/session-shadow.ts`):
   per-session plain shadow + recording adapter; the touched window is
   converted with `sessionMessagesToV1` and reconciled into the V1-shaped
   Solid slices. Load paths seed the shadow (`mergeSessionShadow` in
   `sync.tsx` `loadMessages` and `prefetch-pump.ts`). Client-only concerns
   (session list/total, permissions, questions, vcs, optimistic resolution,
   pending patch buffers, cache trim, lsp/disposal) stay in `event-reducer.ts`.

The TUI reducer (`cli/cmd/tui/context/sync-messages.shared.ts`) remains
separate: it operates newest-first on the V2 model with deliberately
narrower scope. Shared helper `eventTime` lives at
`@opencode-ai/sdk/v2/event-time`. The shared semantic fixture suite
(`packages/sdk/js/test/session-semantic/`, #810) locks server and client
behavior against one expectation set.

## Tool progress may precede tool-called

The V2 projector and TUI reducer must tolerate providers delivering
`session.next.tool.progress` before `session.next.tool.called`. A progress event
for a pending call promotes that call to `running` while retaining its
`structured`/`content` payload; a later called event must not overwrite that
metadata. This ordering preserves TaskTool child-session metadata for live
navigation and permission routing.
