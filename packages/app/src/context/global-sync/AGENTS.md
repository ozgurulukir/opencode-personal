# App global session sync

## V2 message adapter is the single store boundary

The app rendering chain still consumes V1-shaped `Message`/`Part` slices. Keep
the V2-to-V1 conversion in `v2-adapter.ts`; do not recreate conversion logic in
`sync.tsx`, `event-reducer.ts`, `layout.tsx`, or individual UI components.

- `sessionMessagesToV1()` converts ascending projected V2 history into the
  store's message and part slices. The fetchers request V2 pages newest-first
  and reverse them before conversion.
- Live `session.next.*` message events run through the shared reducer core
  (`@opencode-ai/sdk/v2/session-reducer`, #736) into a plain per-session
  shadow (`session-shadow.ts`); only the touched window is converted with
  `sessionMessagesToV1` and reconciled into the store, so event-path and
  load-path shapes (incl. deterministic padded part IDs) stay identical by
  construction. Load paths seed the shadow via `mergeSessionShadow`
  (`sync.tsx` `loadMessages`, `prefetch-pump.ts`).
- Shell and compaction messages expand into the legacy renderer's wrapper
  shapes. Synthetic messages become parts only when `parseCommentNote()` marks
  them as renderable comment notes.
- Optimistic prompt confirmation matches prompt text, not message ID: V2
  message IDs are server event IDs and differ from the client's optimistic ID.
  - Missing-id policy: `event.id` is required at insert sites (`prompted`,
    `shell.started`, `step.started`, `compaction.started`); the reducer drops
    the insert before any mutation (including `resolveOptimistic`) and warns —
    never coerce a missing/empty id to `""`. The server bus always assigns ids,
    so a missing id is a client wiring bug; `""` corrupts id-keyed lookups
    (messages collide under `Binary.search`, the shell wrapper derives
    `":assistant"` children from it).
  - Round-trip invariant: `messageText(buildRequestParts.optimisticParts)` ≡
    server projection (non-synthetic text joined `"\n"`) ≡ `messageText` after
    the `session.prompted` event ≡ `messageText` after `sessionMessagesToV1` —
    locked by `prompt-text-roundtrip.test.ts`.
- `question.*`, `lsp.updated`, `vcs.branch.updated`, and
  `server.instance.disposed` remain infrastructure events outside the V2
  message projection. Preserve their existing handlers. Client-only concerns
  that stay local to `event-reducer.ts`: session list/total, permission and
  question lifecycles, vcs branch cache, optimistic prompt
  insert/resolve, pending session-patch buffers, session cache trimming,
  and the lsp/disposal routing above.

The V1-shaped store and renderer are an intentional compatibility boundary for
this batch. A future renderer migration must replace the adapter and its tests
as one change; it is not part of the deferred 5f deletion pass.

## Tests and completion gate

Update `v2-adapter.test.ts`, `event-reducer.test.ts`,
`prompt-text-roundtrip.test.ts`, and the optimistic-sync tests together when
changing this boundary. A change is complete when load and live event paths
produce the same V1 shapes, all relevant app tests pass, and `bun typecheck`
passes from `packages/app`.

## `session.next.updated` is a partial patch keyed by `sessionID`

`session.next.updated` carries `info` as a **partial patch**, not a full
session — e.g. `{title}`, or `{summary, time, revert}`, with **no `id`**
(emitted by `Session.setRevert`/`patch`). `handleSessionUpdated` reconciles by
the event's `sessionID` (falling back to `info.id`) and merges the patch onto
the existing entry, including nested `time` fields, while preserving unrelated
metadata. Unknown IDs are ignored until a full session load supplies the
required fields. Searching by `info.id` (often `undefined` for partial patches)
fails to find the session and leaves it stale — the same bug class fixed in the
TUI `sync.tsx` handler. Keep the fallback `props.sessionID ?? props.info.id`
so both partial patches and rare full-session payloads work.
