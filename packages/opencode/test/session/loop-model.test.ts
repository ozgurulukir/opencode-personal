import { describe, expect } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { Database } from "../../src/storage/db"
import { ProjectTable } from "../../src/project/project.sql"
import { SessionTable } from "../../src/session/session.sql"
import { ProjectID } from "../../src/project/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Provider } from "../../src/provider/provider"
import type { Bus } from "../../src/bus"
import type { Session } from "../../src/session/session"
import { MessageID, SessionID } from "../../src/session/schema"
import { getModel, currentModel, lastAssistant } from "../../src/session/loop/model"
import type { MessageV2 } from "../../src/session/message-v2"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(CrossSpawnSpawner.defaultLayer)

const providerID = ProviderID.make("test")
const modelID = ModelID.make("test-model")
const sessionID = SessionID.make("ses_model_unit")

const model = (id: string): Provider.Model =>
  ({
    id: ModelID.make(id),
    providerID,
    name: id,
    api: { id, url: "http://localhost:1/v1", npm: "@ai-sdk/openai-compatible" },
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

const message = (role: "user" | "assistant", id = MessageID.ascending()): MessageV2.WithParts => ({
  info:
    role === "user"
      ? ({
          id,
          sessionID,
          role,
          time: { created: 0 },
          agent: "build",
          model: { providerID, modelID },
          tools: {},
        } as unknown as MessageV2.User)
      : ({
          id,
          sessionID,
          role,
          time: { created: 0, completed: 1 },
          parentID: MessageID.ascending(),
          modelID,
          providerID,
          mode: "",
          agent: "build",
          path: { cwd: "/", root: "/" },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        } as unknown as MessageV2.Assistant),
  parts: [],
})

function seedSession(input: { id: SessionID; model?: { id: string; providerID: string; variant?: string } }) {
  const projectID = ProjectID.make(`prj_${input.id}`)
  Database.use((db) =>
    db
      .insert(ProjectTable)
      .values({ id: projectID, worktree: "/tmp", sandboxes: [] })
      .onConflictDoNothing()
      .run(),
  )
  Database.use((db) =>
    db
      .insert(SessionTable)
      .values({
        id: input.id,
        project_id: projectID,
        slug: `slug-${input.id}`,
        directory: "/tmp",
        title: "Seeded",
        version: "1.0.0",
        model: input.model,
      })
      .onConflictDoNothing()
      .run(),
  )
}

describe("session.loop.model.getModel", () => {
  it.live("returns the resolved model without publishing an error", () =>
    Effect.gen(function* () {
      const published: unknown[] = []
      const deps = {
        provider: { getModel: () => Effect.succeed(model("m1")) } as unknown as Provider.Interface,
        bus: {
          publish: (def: unknown, properties: unknown) => {
            published.push({ def, properties })
            return Effect.void
          },
        } as unknown as Bus.Interface,
      }
      const result = yield* getModel(deps, providerID, modelID, sessionID)
      expect(result.id).toBe(ModelID.make("m1"))
      expect(published).toEqual([])
    }),
  )

  it.live("publishes a session error with suggestions and re-fails when the model is missing", () =>
    Effect.gen(function* () {
      const published: { def: unknown; properties: { sessionID?: string; error?: unknown } }[] = []
      const deps = {
        provider: {
          getModel: () =>
            Effect.die(
              new Provider.ModelNotFoundError({
                providerID,
                modelID,
                suggestions: ["test-model", "other-model"],
              }),
            ),
        } as unknown as Provider.Interface,
        bus: {
          publish: (def: unknown, properties: { sessionID?: string; error?: unknown }) => {
            published.push({ def, properties })
            return Effect.void
          },
        } as unknown as Bus.Interface,
      }
      const exit = yield* getModel(deps, providerID, modelID, sessionID).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(published).toHaveLength(1)
      expect(published[0].properties.sessionID).toBe(sessionID)
      const error = published[0].properties.error as { name: string; data: { message: string } }
      expect(error.name).toBe("UnknownError")
      expect(error.data.message).toContain(`Model not found: ${providerID}/${modelID}.`)
      expect(error.data.message).toContain("Did you mean: test-model, other-model?")
    }),
  )

  it.live("omits the suggestion hint when the error carries none", () =>
    Effect.gen(function* () {
      const errors: { name: string; data: { message: string } }[] = []
      const deps = {
        provider: {
          getModel: () =>
            Effect.die(new Provider.ModelNotFoundError({ providerID, modelID })),
        } as unknown as Provider.Interface,
        bus: {
          publish: (_def: unknown, properties: { error?: unknown }) => {
            errors.push(properties.error as { name: string; data: { message: string } })
            return Effect.void
          },
        } as unknown as Bus.Interface,
      }
      yield* getModel(deps, providerID, modelID, sessionID).pipe(Effect.exit)
      expect(errors).toHaveLength(1)
      expect(errors[0].data.message).not.toContain("Did you mean")
    }),
  )

  it.live("does not publish for non ModelNotFound failures", () =>
    Effect.gen(function* () {
      let publishes = 0
      const deps = {
        provider: { getModel: () => Effect.die(new Error("network down")) } as unknown as Provider.Interface,
        bus: {
          publish: () => {
            publishes++
            return Effect.void
          },
        } as unknown as Bus.Interface,
      }
      const exit = yield* getModel(deps, providerID, modelID, sessionID).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(publishes).toBe(0)
    }),
  )
})

describe("session.loop.model.currentModel", () => {
  it.live("prefers the session row model and keeps a non-default variant", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const id = SessionID.make("ses_model_row_variant")
        seedSession({ id, model: { id: "row-model", providerID: "row-provider", variant: "high" } })
        const deps = {
          sessions: {
            findMessage: () => Effect.die("should not fall back to message search"),
          } as unknown as Session.Interface,
          provider: { defaultModel: () => Effect.die("should not fall back to default model") } as unknown as Provider.Interface,
        }
        const result = yield* currentModel(deps, id)
        expect(result.providerID).toBe(ProviderID.make("row-provider"))
        expect(result.modelID).toBe(ModelID.make("row-model"))
        expect("variant" in result && result.variant).toBe("high")
      }),
    ),
  )

  it.live("drops the variant when it is the default", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const id = SessionID.make("ses_model_row_default_variant")
        seedSession({ id, model: { id: "row-model", providerID: "row-provider", variant: "default" } })
        const deps = {
          sessions: { findMessage: () => Effect.die("unexpected") } as unknown as Session.Interface,
          provider: { defaultModel: () => Effect.die("unexpected") } as unknown as Provider.Interface,
        }
        const result = yield* currentModel(deps, id)
        expect(result).toEqual({ providerID: ProviderID.make("row-provider"), modelID: ModelID.make("row-model") })
        expect("variant" in result).toBe(false)
      }),
    ),
  )

  it.live("falls back to the newest user message model when the session row has none", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const id = SessionID.make("ses_model_message_fallback")
        seedSession({ id })
        const deps = {
          sessions: {
            findMessage: (_id: SessionID, predicate: (m: MessageV2.WithParts) => boolean) => {
              const msg = message("user")
              expect(predicate(msg)).toBe(true)
              expect(predicate(message("assistant"))).toBe(false)
              return Effect.succeed(Option.some(msg))
            },
          } as unknown as Session.Interface,
          provider: { defaultModel: () => Effect.die("unexpected") } as unknown as Provider.Interface,
        }
        const result = yield* currentModel(deps, id)
        expect(result).toEqual({ providerID, modelID })
      }),
    ),
  )

  it.live("falls back to the provider default model when no user message model exists", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const id = SessionID.make("ses_model_default_fallback")
        seedSession({ id })
        const deps = {
          sessions: {
            findMessage: () => Effect.succeed(Option.none()),
          } as unknown as Session.Interface,
          provider: {
            defaultModel: () => Effect.succeed({ providerID, modelID }),
          } as unknown as Provider.Interface,
        }
        const result = yield* currentModel(deps, id)
        expect(result).toEqual({ providerID, modelID })
      }),
    ),
  )

  it.live("ignores a non-user match from findMessage", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const id = SessionID.make("ses_model_non_user_match")
        seedSession({ id })
        const deps = {
          sessions: {
            findMessage: () => Effect.succeed(Option.some(message("assistant"))),
          } as unknown as Session.Interface,
          provider: {
            defaultModel: () => Effect.succeed({ providerID, modelID }),
          } as unknown as Provider.Interface,
        }
        const result = yield* currentModel(deps, id)
        expect(result).toEqual({ providerID, modelID })
      }),
    ),
  )
})

describe("session.loop.model.lastAssistant", () => {
  it.live("returns the newest non-user message", () =>
    Effect.gen(function* () {
      const expected = message("assistant")
      const deps = {
        sessions: {
          findMessage: (_id: SessionID, predicate: (m: MessageV2.WithParts) => boolean) => {
            expect(predicate(message("user"))).toBe(false)
            expect(predicate(expected)).toBe(true)
            return Effect.succeed(Option.some(expected))
          },
          messages: () => Effect.die("should not read messages after a match"),
        } as unknown as Session.Interface,
      }
      const result = yield* lastAssistant(deps, sessionID)
      expect(result).toBe(expected)
    }),
  )

  it.live("falls back to a single-message read when findMessage misses", () =>
    Effect.gen(function* () {
      const expected = message("assistant")
      const limits: (number | undefined)[] = []
      const deps = {
        sessions: {
          findMessage: () => Effect.succeed(Option.none()),
          messages: (input: { sessionID: SessionID; limit?: number }) => {
            limits.push(input.limit)
            return Effect.succeed([expected])
          },
        } as unknown as Session.Interface,
      }
      const result = yield* lastAssistant(deps, sessionID)
      expect(result).toBe(expected)
      expect(limits).toEqual([1])
    }),
  )

  it.live("throws when the session has no messages at all", () =>
    Effect.gen(function* () {
      const deps = {
        sessions: {
          findMessage: () => Effect.succeed(Option.none()),
          messages: () => Effect.succeed([]),
        } as unknown as Session.Interface,
      }
      const exit = yield* lastAssistant(deps, sessionID).pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )
})
