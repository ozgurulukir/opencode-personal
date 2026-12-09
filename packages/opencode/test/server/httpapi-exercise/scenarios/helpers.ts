import { Effect } from "effect"
import type { MessageV2 } from "../../../../src/session/message-v2"
import type { SessionID } from "../../../../src/session/schema"

// prompt_async returns 204 before its run completes. Wait for the assistant
// message to persist so a lingering loop cannot consume the next scenario's
// queued LLM replies.
export const settleAsyncRun = (
  ctx: { messages: (sessionID: SessionID) => Effect.Effect<MessageV2.WithParts[]> },
  sessionID: SessionID,
) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt++) {
      const messages = yield* ctx.messages(sessionID)
      if (messages.some((message) => message.info.role === "assistant")) return
      yield* Effect.sleep("50 millis")
    }
    throw new Error("prompt_async did not persist an assistant message")
  })

export const summaryText = [
  "## Goal",
  "- Exercise session summarize.",
  "",
  "## Constraints & Preferences",
  "- Use fake LLM.",
  "",
  "## Progress",
  "### Done",
  "- Summary generated.",
  "",
  "### In Progress",
  "- (none)",
  "",
  "### Blocked",
  "- (none)",
  "",
  "## Key Decisions",
  "- Keep route local.",
  "",
  "## Next Steps",
  "- (none)",
  "",
  "## Critical Context",
  "- Test fixture.",
  "",
  "## Relevant Files",
  "- test/server/httpapi-exercise/scenarios/helpers.ts: scenario",
].join("\n")
