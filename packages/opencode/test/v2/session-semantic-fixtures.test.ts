import { describe, expect, test } from "bun:test"
import * as DateTime from "effect/DateTime"
import { Schema } from "effect"
import { SessionID } from "../../src/session/schema"
import { EventV2 } from "../../src/v2/event"
import { Modelv2 } from "../../src/v2/model"
import { SessionEvent } from "../../src/v2/session-event"
import { SessionMessageUpdater } from "../../src/v2/session-message-updater"
import type { SessionMessage } from "../../src/v2/session-message"
import { scenarios, type FixtureEvent } from "@opencode-ai/sdk/test/session-semantic/fixtures"
import type { MessageSummary, PartSummary } from "@opencode-ai/sdk/test/session-semantic/summary"

/**
 * Server side of the shared semantic fixtures (#810).
 *
 * Decodes each canonical fixture event (`{id, type, data}` with epoch-millis
 * timestamp and plain-string branded ids) into a `SessionEvent.Event` and
 * feeds it through `SessionMessageUpdater.update` with the `memory()`
 * adapter. The projection is then reduced to semantic summaries
 * (`summarizeServer`) that must equal the scenario expectation — the same
 * expectation the client suite asserts against its Solid store.
 */

const COMMENT_NOTE = /^The user made the following comment regarding /

function decode(event: FixtureEvent): SessionEvent.Event {
  const data = { ...event.data } as Record<string, unknown>
  if (typeof data.sessionID === "string") data.sessionID = SessionID.make(data.sessionID)
  if (typeof data.timestamp === "number") data.timestamp = DateTime.makeUnsafe(data.timestamp)
  const model = data.model as Record<string, unknown> | undefined
  if (model && typeof model === "object") {
    data.model = {
      id: Modelv2.ID.make(String(model.id)),
      providerID: Modelv2.ProviderID.make(String(model.providerID)),
      variant: Modelv2.VariantID.make(typeof model.variant === "string" ? model.variant : "default"),
    }
  }
  const prompt = data.prompt as Record<string, unknown> | undefined
  if (prompt && typeof prompt === "object" && typeof prompt.text !== "string") {
    throw new Error(`fixture ${event.id}: prompted without prompt.text`)
  }
  return { id: EventV2.ID.make(event.id), type: event.type, data } as unknown as SessionEvent.Event
}

function toolPartSummary(item: Extract<SessionMessage.Assistant["content"][number], { type: "tool" }>): PartSummary {
  const state = item.state
  if (state.status === "pending") {
    return { type: "tool", id: item.id, name: item.name, state: "pending", raw: state.input }
  }
  if (state.status === "running") {
    return { type: "tool", id: item.id, name: item.name, state: "running", input: state.input }
  }
  if (state.status === "completed") {
    return {
      type: "tool",
      id: item.id,
      name: item.name,
      state: "completed",
      input: state.input,
      output: state.content
        .filter((c): c is Extract<(typeof state.content)[number], { type: "text" }> => c.type === "text")
        .map((c) => c.text)
        .join("\n"),
    }
  }
  return {
    type: "tool",
    id: item.id,
    name: item.name,
    state: "error",
    input: state.input,
    error: state.error.message,
  }
}

function summarizeServer(messages: SessionMessage.Message[]): MessageSummary[] {
  const out: MessageSummary[] = []
  for (const message of messages) {
    if (message.type === "user") {
      out.push({
        kind: "user",
        id: message.id,
        parts: [{ type: "text", text: message.text }],
      })
      continue
    }
    if (message.type === "assistant") {
      out.push({
        kind: "assistant",
        id: message.id,
        completed: message.time.completed !== undefined,
        ...(message.finish !== undefined ? { finish: message.finish } : {}),
        ...(message.error ? { error: message.error.message } : {}),
        parts: message.content.map((item) => {
          if (item.type === "text") return { type: "text", text: item.text } satisfies PartSummary
          if (item.type === "reasoning") return { type: "reasoning", id: item.id, text: item.text } satisfies PartSummary
          return toolPartSummary(item)
        }),
      })
      continue
    }
    if (message.type === "shell") {
      out.push({
        kind: "shell",
        id: message.id,
        callID: message.callID,
        command: message.command,
        output: message.output,
        completed: message.time.completed !== undefined,
        parts: [
          {
            type: "tool",
            id: message.callID,
            name: "bash",
            state: message.time.completed !== undefined ? "completed" : "running",
            ...(message.time.completed !== undefined ? { output: message.output } : {}),
          },
        ],
      })
      continue
    }
    if (message.type === "compaction") {
      out.push({
        kind: "compaction",
        id: message.id,
        reason: message.reason,
        summary: message.summary,
        ...(message.status !== undefined ? { status: message.status } : {}),
        ...(message.error !== undefined ? { error: message.error } : {}),
        parts: [{ type: "compaction" }],
      })
      continue
    }
    if (message.type === "synthetic") {
      // Comment notes fold onto the latest user summary (mirrors the client);
      // other synthetics stay as their own summary (client drops them — the
      // client suite filters these out, see summary.ts).
      if (COMMENT_NOTE.test(message.text)) {
        const user = [...out].reverse().find((item) => item.kind === "user")
        if (user) {
          user.parts.push({ type: "text", synthetic: true, text: message.text })
          continue
        }
      }
      out.push({ kind: "synthetic", id: message.id, text: message.text, parts: [] })
      continue
    }
    // agent-switched / model-switched rows are lifecycle markers outside the
    // fixture scope; surface them loudly if a fixture ever produces one.
    out.push({ kind: message.type, id: message.id, parts: [] })
  }
  return out
}

describe("shared semantic fixtures (server projector)", () => {
  for (const scenario of scenarios) {
    test(scenario.id, () => {
      const state: SessionMessageUpdater.MemoryState = { messages: [] }
      for (const event of scenario.events) {
        SessionMessageUpdater.update(SessionMessageUpdater.memory(state), decode(event))
      }
      expect(summarizeServer(state.messages)).toEqual(scenario.expect)
    })
  }

  test("every fixture event decodes against the SessionEvent schema", () => {
    // The canonical fixtures are JSON: epoch-millis timestamps and plain
    // branded ids. Decoding them through SessionEvent.All must succeed and
    // revive timestamp to DateTime — the shape the #736 shared core will
    // consume. (decode() above hands the updater already-decoded events.)
    for (const scenario of scenarios) {
      for (const event of scenario.events) {
        if (typeof event.data.timestamp !== "number") continue
        const raw = {
          id: event.id,
          type: event.type,
          data: { ...event.data },
        }
        const decoded = Schema.decodeUnknownSync(SessionEvent.All)(raw) as unknown as {
          data: { timestamp: unknown }
        }
        expect(DateTime.isDateTime(decoded.data.timestamp)).toBe(true)
      }
    }
  })
})
