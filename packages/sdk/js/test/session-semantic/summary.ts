/**
 * Semantic summary types shared by the server and client fixture suites
 * (#810). The two representations differ structurally:
 *
 *   server  `SessionMessage.Message[]` (packages/opencode/src/v2/session-message.ts)
 *           — user / assistant(content[]) / shell / compaction / synthetic rows
 *   client  Solid store `message[id] + part[messageID]` (V1 shapes)
 *           — shell and compaction expand into a user wrapper + assistant /
 *             compaction part pair; synthetic comment notes fold into a
 *             synthetic text part on the latest user message, other
 *             synthetics are dropped; tool parts carry `{callID, tool, state}`
 *             instead of `{id, name, state}`.
 *
 * `summarizeServer` / `summarizeClient` (implemented in each suite, next to
 * its own representation) project both onto these summary shapes so a single
 * `expect` in `fixtures.ts` locks both sides. Normalizations:
 *
 *   - message order + id (`kind` + `id`); synthetic client-created wrapper
 *     messages (`${shellID}:assistant`) fold into their shell summary.
 *   - assistant completion: server `time.completed` / client
 *     `time.completed` presence → `completed: boolean`; `finish` and the
 *     error message (server `error.message` / client `error.data.message`).
 *   - parts: `{type, id?, text?, synthetic?, name?, state?, input?, raw?,
 *     output?, error?}` — text/reasoning ids are positional on the client
 *     (`${messageID}:NNNN:type`; reasoning appends `:reasoningID`) and
 *     absent/derived on the server, so text parts carry no id; reasoning
 *     keeps its semantic `reasoningID`; tool parts are keyed by `callID`
 *     (`id` in the summary) with `name` from server `name` / client `tool`,
 *     `state.status`, parsed `input` (pending keeps the raw streamed string),
 *     joined text `output`, and `error`.
 *   - shell (`!`): server shell row and client wrapper pair both summarize
 *     to `{kind:"shell", callID, command, output, completed, parts:[bash tool]}`.
 *     Tool-side shell events produce no shell summary on either side.
 *   - compaction: server row and client wrapper pair both summarize to
 *     `{kind:"compaction", reason, summary, status?, error?, parts:[compaction]}`.
 *   - synthetic: server synthetic rows fold onto the preceding user summary
 *     as a synthetic text part when they are comment notes; non-comment
 *     synthetics stay as `{kind:"synthetic"}` server summaries. The client
 *     drops non-comment synthetics entirely — the client suite maps those
 *     summaries out before comparing (documented delta, not drift).
 *   - the client-only synthetic wrapper text part on shell user wrappers
 *     ("The following tool was executed by the user") is dropped by the
 *     shell folding rule.
 *   - compaction `status`/`error` exist only on the server projection (the
 *     client V1 store folds only the summary text); the client suite strips
 *     them from the expectation — documented delta, not drift.
 *   - message/part order is stream order on both sides: the client store is
 *     id-sorted, so its summarizer restores insertion order by created time
 *     and by the zero-padded part index (reasoning included; unindexed
 *     synthetic notes sort after the indexed parts — see `orderedParts` in
 *     the client suite).
 *
 * This module is test-only: it lives under `packages/sdk/js/test/` so both
 * packages can import it through the workspace SDK package (the same home
 * the shared #736 core will eventually occupy, cf. `v2/event-time`).
 */

export type PartSummary = {
  type: string
  id?: string
  text?: string
  synthetic?: boolean
  name?: string
  state?: string
  input?: unknown
  raw?: string
  output?: string
  error?: string
}

export type MessageSummary = {
  kind: string
  id: string
  completed?: boolean
  finish?: string
  error?: string
  callID?: string
  command?: string
  output?: string
  reason?: string
  summary?: string
  status?: string
  text?: string
  parts: PartSummary[]
}
