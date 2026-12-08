import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { createUserMessage, type CreateUserMessageDeps } from "../../src/session/loop/create-user-message"
import { MessageID, SessionID } from "../../src/session/schema"
import { NamedError } from "@opencode-ai/core/util/error"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(CrossSpawnSpawner.defaultLayer)

// Agent.Info-shaped plain object; only the fields the loop reads are populated.
const agentFor = (name: string) => ({
  name,
  hidden: false,
  mode: "build",
  permission: [],
  model: { providerID: "test", modelID: "test-model" },
  variant: undefined,
})

// Hand-rolled stub deps: createUserMessage is a deps-object effect, so the
// test runs it directly against recorders instead of the full app layer.
// Only the fields the loop actually reads are populated on each stub.
function makeDeps(overrides: Record<string, unknown> = {}) {
  const published: { sessionID: string; error: unknown }[] = []
  const persisted: { message?: unknown; parts?: unknown[] } = {}

  const deps = {
    agents: {
      get: (name: string) => Effect.succeed(agentFor(name)),
      list: () => Effect.succeed([agentFor("build"), { ...agentFor("plan"), hidden: true }]),
      defaultAgent: () => Effect.succeed("build"),
    },
    bus: {
      publish: (_def: unknown, properties: { sessionID: string; error: unknown }) => {
        published.push(properties)
        return Effect.void
      },
    },
    provider: { getModel: () => Effect.succeed({ variants: {} }) },
    sync: { run: () => Effect.void },
    instruction: { clear: () => Effect.void },
    mcp: { readResource: () => Effect.succeed(undefined) },
    fsys: {
      isDir: () => Effect.succeed(false),
      readFile: () => Effect.fail(new Error("EACCES: permission denied")),
    },
    registry: { named: () => Effect.succeed({ read: { execute: () => Effect.die(new Error("not exercised")) } }) },
    lsp: {},
    plugin: { trigger: () => Effect.void },
    sessions: {
      updateMessage: (message: unknown) =>
        Effect.sync(() => {
          persisted.message = message
        }),
      updateParts: (parts: unknown[]) =>
        Effect.sync(() => {
          persisted.parts = parts
        }),
    },
    ...overrides,
  }
  return {
    published,
    persisted,
    // Structural stubs; the unit under test only touches the fields above.
    deps: deps as unknown as CreateUserMessageDeps,
  }
}

const baseInput = () => ({
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.ascending(),
  agent: "build",
  parts: [] as PromptPart[],
})

type PromptPart = {
  type: "file"
  mime: string
  filename?: string
  url: string
  source?: {
    type: "resource"
    clientName: string
    uri: string
    text: { start: number; end: number; value: string }
  }
}

describe("createUserMessage", () => {
  it.live("publishes an error and throws when the agent does not exist", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { published, deps } = makeDeps({
          agents: {
            get: () => Effect.succeed(undefined),
            list: () => Effect.succeed([agentFor("build")]),
          },
        })
        const exit = yield* createUserMessage(deps, { ...baseInput(), agent: "ghost" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        // The throw is a defect, so the failure channel is `never` and the
        // Exit type collapses to Success — read the cause through a cast.
        const cause = (exit as unknown as { cause: Cause.Cause<unknown> }).cause
        const error = Cause.squash(cause)
        expect(error).toBeInstanceOf(NamedError.Unknown)
        // NamedError carries the human message in data, not on Error.message.
        const data = (error as unknown as { data: { message: string } }).data
        expect(data.message).toContain(`Agent not found: "ghost"`)
        expect(data.message).toContain("Available agents: build")
        expect(published).toHaveLength(1)
        expect(published[0]!.sessionID).toBe(baseInput().sessionID)
      }),
    ),
  )

  it.live("degrades an unreadable binary attachment to a synthetic error part", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { published, persisted, deps } = makeDeps()
        const input = {
          ...baseInput(),
          parts: [
            {
              type: "file",
              mime: "application/octet-stream",
              url: "file:///tmp/does-not-exist.bin",
              filename: "missing.bin",
            } satisfies PromptPart,
          ],
        }
        const exit = yield* createUserMessage(deps, input).pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
        // Same contract as the text/directory branches: the standard error
        // event is published and a synthetic text part carries the failure.
        expect(published).toHaveLength(1)
        expect(published[0]!.sessionID).toBe(input.sessionID)
        const parts = persisted.parts as { type: string; synthetic?: boolean; text?: string }[]
        expect(parts).toHaveLength(2)
        expect(parts[1]!.type).toBe("text")
        expect(parts[1]!.synthetic).toBe(true)
        expect(parts[1]!.text).toContain(`Read tool failed to read /tmp/does-not-exist.bin`)
        expect(parts[1]!.text).toContain("EACCES")
      }),
    ),
  )

  it.live("degrades a missing MCP resource to a synthetic error part", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { persisted, deps } = makeDeps()
        const input = {
          ...baseInput(),
          parts: [
            {
              type: "file",
              mime: "text/plain",
              url: "",
              filename: "res.txt",
              source: { type: "resource", clientName: "srv", uri: "mem://doc", text: { start: 0, end: 0, value: "" } },
            } satisfies PromptPart,
          ],
        }
        const exit = yield* createUserMessage(deps, input).pipe(Effect.exit)
        expect(Exit.isSuccess(exit)).toBe(true)
        const parts = persisted.parts as { type: string; synthetic?: boolean; text?: string }[]
        const texts = parts.filter((p) => p.type === "text").map((p) => p.text)
        expect(texts.some((t) => t?.includes("Failed to read MCP resource res.txt: not found"))).toBe(true)
      }),
    ),
  )
})
