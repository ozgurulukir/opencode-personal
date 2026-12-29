/**
 * Instrumentation for incremental compaction head planning (#972 P2):
 * converting once and slicing by per-message offsets yields the exact same
 * token estimate and summarizer prompt as re-converting every dropped suffix.
 */
import { expect, test } from "bun:test"
import { Effect } from "effect"
import * as CompactionShared from "../../src/session/compaction.shared"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { Provider } from "@/provider/provider"
import { Token } from "@/util/token"

const model = {
  id: ModelID.make("test-model"),
  providerID: ProviderID.make("test"),
  name: "Test Model",
  api: {},
  capabilities: { toolcall: true, reasoning: false, attachment: false },
  limit: { context: 100000, output: 10000 },
  cost: { input: 0, output: 0 },
  options: {},
} as unknown as Provider.Model // minimal model shape for message conversion

function makeMessages(count: number): MessageV2.WithParts[] {
  const result: MessageV2.WithParts[] = []
  for (let i = 0; i < count; i++) {
    const id = MessageID.make(`msg_${String(i).padStart(3, "0")}`)
    const sessionID = "ses_test" as never
    if (i % 2 === 0) {
      result.push({
        info: {
          id,
          sessionID,
          role: "user",
          agent: "build",
          model: { providerID: model.providerID, modelID: model.id },
          time: { created: Date.now() },
        },
        parts: [
          { id: PartID.ascending(), messageID: id, sessionID, type: "text", text: `user prompt ${i} `.repeat(20) },
        ],
      })
    } else {
      result.push({
        info: {
          id,
          sessionID,
          role: "assistant",
          parentID: result[i - 1]!.info.id,
          mode: "build",
          agent: "build",
          path: { cwd: "", root: "" },
          cost: 0,
          tokens: { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          modelID: model.id,
          providerID: model.providerID,
          time: { created: Date.now() },
        },
        parts: [
          { id: PartID.ascending(), messageID: id, sessionID, type: "step-start" },
          {
            id: PartID.ascending(),
            messageID: id,
            sessionID,
            type: "tool",
            callID: `call-${i}`,
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "echo hi" },
              output: `tool output ${i}\n`.repeat(100),
              title: "done",
              metadata: {},
              time: { start: Date.now(), end: Date.now() },
            },
          },
          { id: PartID.ascending(), messageID: id, sessionID, type: "text", text: `assistant reply ${i}` },
        ],
      })
    }
  }
  return result
}

test("planHead incremental conversion matches repeated conversion with fewer conversions", async () => {
  const msgs = makeMessages(12)
  const chars = 4000
  const promptTokens = Token.estimate("Summarize the conversation so far.")
  const capacity = 600

  // Baseline: convert every suffix independently (current planHead behavior).
  let baselineConversions = 0
  const baseline = await Effect.runPromise(
    CompactionShared.planHead({
      head: msgs,
      promptTokens,
      summarizerCapacity: capacity,
      toolOutputMaxChars: chars,
      estimate: (head, toolOutputMaxChars) => {
        baselineConversions++
        return Effect.map(
          MessageV2.toModelMessagesEffect(head, model, { stripMedia: true, toolOutputMaxChars }),
          (converted) => Token.estimate(JSON.stringify(converted)),
        )
      },
    }),
  )

  // Incremental: convert once per toolOutputMaxChars and slice by offsets.
  let incrementalConversions = 0
  const converted = await Effect.runPromise(
    MessageV2.toModelMessagesWithOffsetsEffect(msgs, model, { stripMedia: true, toolOutputMaxChars: chars }),
  )
  const incremental = await Effect.runPromise(
    CompactionShared.planHead({
      head: msgs,
      promptTokens,
      summarizerCapacity: capacity,
      toolOutputMaxChars: chars,
      estimate: (head, toolOutputMaxChars) => {
        if (toolOutputMaxChars !== chars) {
          incrementalConversions++
          return Effect.map(
            MessageV2.toModelMessagesEffect(head, model, { stripMedia: true, toolOutputMaxChars }),
            (converted2) => Token.estimate(JSON.stringify(converted2)),
          )
        }
        return Effect.succeed(
          Token.estimate(JSON.stringify(converted.messages.slice(converted.offsets[msgs.length - head.length]!))),
        )
      },
    }),
  )

  expect(baseline.dropped).toBeGreaterThan(1)
  expect(incremental.dropped).toBe(baseline.dropped)
  expect(incremental.headTokens).toBe(baseline.headTokens)
  expect(incremental.toolOutputMaxChars).toBe(baseline.toolOutputMaxChars)
  expect(incremental.head.map((m) => m.info.id)).toEqual(baseline.head.map((m) => m.info.id))
  expect(baselineConversions).toBe(baseline.dropped + 1)
  expect(incrementalConversions).toBe(0)
})

test("toModelMessagesWithOffsetsEffect matches toModelMessagesEffect for every suffix", async () => {
  const msgs = makeMessages(8)
  const converted = await Effect.runPromise(
    MessageV2.toModelMessagesWithOffsetsEffect(msgs, model, { stripMedia: true, toolOutputMaxChars: 1000 }),
  )
  for (let drop = 0; drop < msgs.length; drop++) {
    const suffix = msgs.slice(drop)
    const direct = await Effect.runPromise(
      MessageV2.toModelMessagesEffect(suffix, model, { stripMedia: true, toolOutputMaxChars: 1000 }),
    )
    expect(converted.messages.slice(converted.offsets[drop])).toEqual(direct)
  }
})
