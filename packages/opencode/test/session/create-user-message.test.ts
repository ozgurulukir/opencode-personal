import { describe, expect, spyOn } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import * as Log from "@opencode-ai/core/util/log"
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
  type PersistedPart = { type: string; synthetic?: boolean; text?: string }
  const published: { sessionID: string; error: unknown }[] = []
  const persisted: { message?: unknown; parts?: PersistedPart[] } = {}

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
      updateParts: (parts: PersistedPart[]) =>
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
        expect(published[0].sessionID).toBe(baseInput().sessionID)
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
        expect(published[0].sessionID).toBe(input.sessionID)
        const parts = persisted.parts ?? []
        expect(parts).toHaveLength(2)
        expect(parts[1].type).toBe("text")
        expect(parts[1].synthetic).toBe(true)
        expect(parts[1].text).toContain(`Read tool failed to read /tmp/does-not-exist.bin`)
        expect(parts[1].text).toContain("EACCES")
      }),
    ),
  )

  it.live("expands a single-line selection to the enclosing LSP symbol using 1-based lines", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const captured: { offset?: number; limit?: number }[] = []
        const symbol = (startLine: number, endLine: number) => ({
          range: {
            start: { line: startLine, character: 0 },
            end: { line: endLine, character: 1 },
          },
        })
        const run = (start: number, symbols: unknown[]) =>
          Effect.gen(function* () {
            captured.length = 0
            const { deps } = makeDeps({
              lsp: { documentSymbol: () => Effect.succeed(symbols) },
              registry: {
                named: () =>
                  Effect.succeed({
                    read: {
                      execute: (args: { offset?: number; limit?: number }) => {
                        captured.push(args)
                        return Effect.succeed({ title: "", output: "ok", metadata: {} })
                      },
                    },
                  }),
              },
            })
            const input = {
              ...baseInput(),
              parts: [
                {
                  type: "file",
                  mime: "text/plain",
                  url: `file:///tmp/symbol.ts?start=${start}&end=${start}`,
                  filename: "symbol.ts",
                } satisfies PromptPart,
              ],
            }
            const exit = yield* createUserMessage(deps, input).pipe(Effect.exit)
            expect(Exit.isSuccess(exit)).toBe(true)
            return captured[0]
          })

        // Symbol on the first line (0-based line 0) must match selection line 1.
        const first = yield* run(1, [symbol(0, 4)])
        expect(first?.offset).toBe(1)
        expect(first?.limit).toBe(5)

        // Selection line 11 (1-based) is the symbol starting at 0-based line 10,
        // not the following symbol at 0-based line 11 listed first.
        const middle = yield* run(11, [symbol(11, 20), symbol(10, 15)])
        expect(middle?.offset).toBe(11)
        expect(middle?.limit).toBe(6)
      }),
    ),
  )

  it.live("expands a single-line selection into nested hierarchical LSP symbols", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const captured: { offset?: number; limit?: number }[] = []
        const symbol = (startLine: number, endLine: number, children?: unknown[]) => ({
          range: {
            start: { line: startLine, character: 0 },
            end: { line: endLine, character: 1 },
          },
          ...(children ? { children } : {}),
        })
        const run = (start: number, symbols: unknown[]) =>
          Effect.gen(function* () {
            captured.length = 0
            const { deps } = makeDeps({
              lsp: { documentSymbol: () => Effect.succeed(symbols) },
              registry: {
                named: () =>
                  Effect.succeed({
                    read: {
                      execute: (args: { offset?: number; limit?: number }) => {
                        captured.push(args)
                        return Effect.succeed({ title: "", output: "ok", metadata: {} })
                      },
                    },
                  }),
              },
            })
            const input = {
              ...baseInput(),
              parts: [
                {
                  type: "file",
                  mime: "text/plain",
                  url: `file:///tmp/symbol.ts?start=${start}&end=${start}`,
                  filename: "symbol.ts",
                } satisfies PromptPart,
              ],
            }
            const exit = yield* createUserMessage(deps, input).pipe(Effect.exit)
            expect(Exit.isSuccess(exit)).toBe(true)
            return captured[0]
          })

        // Selection on a nested child method line expands to the child range,
        // not the enclosing root.
        const nested = yield* run(8, [symbol(0, 20, [symbol(2, 5), symbol(7, 12)])])
        expect(nested?.offset).toBe(8)
        expect(nested?.limit).toBe(6)

        // Root and child share the start line: post-order means the child wins.
        const shared = yield* run(1, [symbol(0, 20, [symbol(0, 4)])])
        expect(shared?.offset).toBe(1)
        expect(shared?.limit).toBe(5)

        // Nesting beyond the depth bound falls back to the single line.
        let deep: unknown = symbol(3, 9)
        for (let i = 0; i < 40; i++) deep = symbol(0, 50, [deep])
        const bounded = yield* run(4, [deep])
        expect(bounded?.offset).toBe(4)
        expect(bounded?.limit).toBe(1)

        // Malformed nodes (nulls, non-array children, missing ranges) are
        // skipped without crashing; a valid nested location.range still wins.
        const malformed = yield* run(6, [
          null,
          "nope",
          { children: "nope" },
          {
            children: [
              null,
              {},
              { range: null },
              { location: { range: { start: { line: 5, character: 0 }, end: { line: 9, character: 1 } } } },
            ],
          },
        ])
        expect(malformed?.offset).toBe(6)
        expect(malformed?.limit).toBe(5)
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
        const parts = persisted.parts ?? []
        const texts = parts.filter((p) => p.type === "text").map((p) => p.text)
        expect(texts.some((t) => t?.includes("Failed to read MCP resource res.txt: not found"))).toBe(true)
      }),
    ),
  )

  it.live("warns and falls back to no variant when the agent variant is not exposed by the catalog", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        // create-user-message logs through the cached "session.prompt" logger;
        // Log.create returns that same instance, so spying on warn captures it
        // (mirrors the llm.test.ts warn-spy pattern for the LLM-side check).
        const promptLogger = Log.create({ service: "session.prompt" })
        const warnings: Array<{ message: unknown; extra?: Record<string, any> }> = []
        const warnSpy = spyOn(promptLogger, "warn").mockImplementation((message?: any, extra?: Record<string, any>) => {
          warnings.push({ message, extra })
        })
        const run = (variants: Record<string, unknown>) =>
          Effect.gen(function* () {
            const { persisted, deps } = makeDeps({
              agents: {
                get: () => Effect.succeed({ ...agentFor("build"), variant: "xhigh" }),
                list: () => Effect.succeed([agentFor("build")]),
                defaultAgent: () => Effect.succeed("build"),
              },
              provider: { getModel: () => Effect.succeed({ variants }) },
            })
            const exit = yield* createUserMessage(deps, baseInput()).pipe(Effect.exit)
            expect(Exit.isSuccess(exit)).toBe(true)
            return persisted.message as { model: { variant?: string } }
          })

        // Stale variant: catalog exposes only "high", so xhigh falls back to
        // no variant on the persisted user message and a warning is logged.
        const stale = yield* run({ high: { reasoningEffort: "high" } })
        warnSpy.mockRestore()
        expect(stale.model.variant).toBeUndefined()
        expect(
          warnings.some(
            (w) =>
              w.message === "agent variant not exposed by catalog" &&
              w.extra?.agent === "build" &&
              w.extra?.variant === "xhigh" &&
              Array.isArray(w.extra?.available) &&
              w.extra.available.includes("high"),
          ),
        ).toBe(true)

        // Control: an exposed variant is kept as-is.
        const exposed = yield* run({ xhigh: { reasoningEffort: "xhigh" } })
        expect(exposed.model.variant).toBe("xhigh")
      }),
    ),
  )
})
