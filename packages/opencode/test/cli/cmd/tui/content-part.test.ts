import { describe, expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantReasoning } from "@opencode-ai/sdk/v2"
import { contentPartFromV2 } from "@/cli/cmd/tui/routes/session/content-part.shared"

const assistant = (content: SessionMessageAssistant["content"]): SessionMessageAssistant => ({
  id: "msg_1",
  type: "assistant",
  agent: "build",
  model: { id: "m", providerID: "p", variant: "default" },
  time: { created: 1 },
  content,
})

describe("contentPartFromV2", () => {
  test("defaults reasoning text to an empty string when the projected row omits it", () => {
    // Older projected rows can omit `text`; V1 renderers call `.trim()` unconditionally.
    const item = { type: "reasoning", id: "r1" } as unknown as SessionMessageAssistantReasoning
    const part = contentPartFromV2(item, assistant([item]), 0)
    expect(part).toMatchObject({ type: "reasoning", text: "" })
  })

  test("keeps reasoning text when present", () => {
    const item: SessionMessageAssistantReasoning = { type: "reasoning", id: "r1", text: "think" }
    const part = contentPartFromV2(item, assistant([item]), 0)
    expect(part).toMatchObject({ type: "reasoning", text: "think" })
  })
})
