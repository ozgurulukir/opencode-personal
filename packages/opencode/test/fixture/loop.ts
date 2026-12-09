import type { Agent } from "../../src/agent/agent"
import type { Provider } from "../../src/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"

export const providerID = ProviderID.make("test")
export const modelID = ModelID.make("test-model")

const baseModel = (): Provider.Model =>
  ({
    id: modelID,
    providerID,
    name: "Test Model",
    api: { id: "test-model", url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
    status: "active",
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: { text: true, audio: false, image: false, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 100_000, output: 10_000 },
    options: {},
    headers: {},
    release_date: "2025-01-01",
  }) as Provider.Model

/**
 * Shared loop-test model factory. String form derives id/name/api.id from the
 * argument (loop-model/loop-title call sites); object form spreads overrides
 * over the defaults (loop-predict call sites).
 */
export function model(input: string | Partial<Provider.Model> = {}): Provider.Model {
  const base = baseModel()
  if (typeof input === "string")
    return {
      ...base,
      id: ModelID.make(input),
      name: input,
      api: { ...base.api, id: input },
    } as Provider.Model
  return { ...base, ...input } as Provider.Model
}

/** Default `build` agent used by loop-tools tests. */
export const agent = (overrides: Partial<Agent.Info> = {}): Agent.Info =>
  ({
    name: "build",
    mode: "primary",
    permission: [{ permission: "edit", pattern: "*", action: "allow" }],
    options: {},
    ...overrides,
  }) as Agent.Info

/** Title-generation agent used by loop-title and loop-predict tests. */
export const titleAgent = (overrides: Partial<Agent.Info> = {}): Agent.Info =>
  ({ name: "title", mode: "subagent", permission: [], options: {}, ...overrides }) as Agent.Info

/** Positional-name agent used by loop-reminders tests. */
export const agentInfo = (name: string): Agent.Info =>
  ({ name, mode: "primary", permission: [], options: {} }) as Agent.Info

export type AssistantMessageOptions = {
  parts?: MessageV2.Part[]
  parentID?: MessageID
  /** Omit `completed` from the message time when null (running assistant). */
  completed?: number | null
  /** Sets both `mode` and `agent`; defaults to mode "" / agent "build". */
  agent?: string
}

/**
 * Message factories bound to one session ID. Every loop test file uses its
 * own session ID and several assertions compare against it, so the factories
 * close over the caller's ID instead of sharing a global one.
 */
export function loopMessages(sessionID: SessionID) {
  const textPart = (messageID: MessageID, text: string, synthetic?: boolean): MessageV2.TextPart => ({
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "text",
    text,
    ...(synthetic === undefined ? {} : { synthetic }),
  })

  const userMessage = (parts: MessageV2.Part[], id = MessageID.ascending()): MessageV2.WithParts => ({
    info: {
      id,
      sessionID,
      role: "user",
      time: { created: 0 },
      agent: "build",
      model: { providerID, modelID },
      tools: {},
    } as unknown as MessageV2.User,
    parts,
  })

  const assistantMessage = (options: AssistantMessageOptions = {}): MessageV2.WithParts => ({
    info: {
      id: MessageID.ascending(),
      sessionID,
      role: "assistant",
      time: { created: 0, ...(options.completed === null ? {} : { completed: options.completed ?? 1 }) },
      parentID: options.parentID ?? MessageID.ascending(),
      modelID,
      providerID,
      mode: options.agent ?? "",
      agent: options.agent ?? "build",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } as unknown as MessageV2.Assistant,
    parts: options.parts ?? [],
  })

  return { textPart, userMessage, assistantMessage }
}
