import { describe, expect, spyOn } from "bun:test"
import path from "path"
import { Context, Effect, FileSystem, Layer, Ref } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import { NodeFileSystem } from "@effect/platform-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Global } from "@opencode-ai/core/global"
import { Config } from "@/config/config"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { SystemPrompt } from "@/session/system"
import { Instruction } from "@/session/instruction"
import { ToolRegistry } from "@/tool/registry"
import { ToolSchemaCache } from "@/session/loop/tool-schema-cache"
import { assemblePromptSuffix } from "@/session/loop/prompt-assembler"
import { ProviderTransform } from "@/provider/transform"
import { ModelID, ProviderID } from "@/provider/schema"
import { Plugin } from "@/plugin"
import { Question } from "@/question"
import { Todo } from "@/session/todo"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import { Provider } from "@/provider/provider"
import { Git } from "@/git"
import { LSP } from "@/lsp/lsp"
import { Bus } from "@/bus"
import { Format } from "@/format"
import { Ripgrep } from "@/file/ripgrep"
import * as Truncate from "@/tool/truncate"
import { Reference } from "@/reference/reference"
import { SearchService } from "@/search/search"
import { EmbeddingService } from "@/search/embedding"
import type { Agent as AgentType } from "@/agent/agent"
import type { Provider as ProviderType } from "@/provider/provider"
import type { Hooks } from "@opencode-ai/plugin"
import { TestConfig } from "../fixture/config"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { model as fixtureModel } from "../fixture/loop"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(CrossSpawnSpawner.defaultLayer, NodeFileSystem.layer))

const model = (apiId = "claude-sonnet-4", providerID = ProviderID.make("anthropic")): ProviderType.Model =>
  fixtureModel({
    id: ModelID.make(apiId),
    providerID,
    api: { id: apiId, url: "http://localhost:1/v1", npm: "@ai-sdk/anthropic" },
  })

const agent = (permission: Permission.Ruleset = Permission.fromConfig({ "*": "allow" })): AgentType.Info => ({
  name: "build",
  mode: "primary",
  permission,
  options: {},
})

const skills: Skill.Info[] = [
  { name: "alpha-skill", description: "Alpha.", location: "/tmp/alpha/SKILL.md", content: "# alpha" },
  { name: "zeta-skill", description: "Zeta.", location: "/tmp/zeta/SKILL.md", content: "# zeta" },
]

const write = (filepath: string, content: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(path.dirname(filepath), { recursive: true })
    yield* fs.writeFileString(filepath, content)
  })

const emptySkillLayer = Layer.succeed(
  Skill.Service,
  Skill.Service.of({
    get: () => Effect.succeed(undefined),
    all: () => Effect.succeed([]),
    allIncludingInvalid: () => Effect.succeed([]),
    dirs: () => Effect.succeed([]),
    available: () => Effect.succeed([]),
    markLoaded: () => Effect.void,
    matchBySemantics: () => Effect.succeed([]),
  }),
)
const systemPromptLayer = SystemPrompt.layer.pipe(Layer.provide(emptySkillLayer))

describe("static prompt block caches", () => {
  describe("SystemPrompt.environment", () => {
    it.instance("reuses the block for the same model and day, and misses on model/day/instance change", () =>
      Effect.gen(function* () {
        const prompt = yield* SystemPrompt.Service
        const first = yield* prompt.environment(model())
        const second = yield* prompt.environment(model())
        expect(second).toBe(first)
        expect(first).toHaveLength(1)
        expect(first[0]).toContain("Today's date: " + new Date().toDateString())

        const otherModel = yield* prompt.environment(model("gpt-5"))
        expect(otherModel).not.toBe(first)
        expect(otherModel[0]).toContain("gpt-5")

        // Day boundary must produce a fresh block with the new date.
        let day = "Mon Jan 05 2026"
        const dateSpy = spyOn(Date.prototype, "toDateString").mockImplementation(() => day)
        try {
          const nextDay = yield* prompt.environment(model())
          expect(nextDay).not.toBe(first)
          expect(nextDay[0]).toContain(`Today's date: ${day}`)
          expect(yield* prompt.environment(model())).toBe(nextDay)
          day = "Tue Jan 06 2026"
          const dayAfter = yield* prompt.environment(model())
          expect(dayAfter).not.toBe(nextDay)
          expect(dayAfter[0]).toContain(`Today's date: ${day}`)
        } finally {
          dateSpy.mockRestore()
        }

        // Different instance directory must not reuse the old working directory line.
        const otherDir = yield* tmpdirScoped()
        const otherInstance = yield* prompt.environment(model()).pipe(provideInstance(otherDir))
        expect(otherInstance).not.toBe(first)
        expect(otherInstance[0]).toContain(`Working directory: ${otherDir}`)
      }).pipe(Effect.provide(systemPromptLayer)),
    )
  })

  describe("SystemPrompt.skills", () => {
    const makeSkillLayer = (counts: { available: number; match: number; loaded: Set<string> }) =>
      SystemPrompt.layer.pipe(
        Layer.provide(
          Layer.effect(
            Skill.Service,
            Effect.sync(() =>
              Skill.Service.of({
                get: (name) => Effect.succeed(skills.find((s) => s.name === name)),
                all: () => Effect.succeed(skills),
                allIncludingInvalid: () => Effect.succeed(skills),
                dirs: () => Effect.succeed([]),
                available: (a) =>
                  Effect.sync(() => {
                    counts.available++
                    return skills
                      .filter((s) => !a || Permission.evaluate("skill", s.name, a.permission).action !== "deny")
                      .toSorted((x, y) => x.name.localeCompare(y.name))
                  }),
                markLoaded: (name) =>
                  Effect.sync(() => {
                    counts.loaded.add(name)
                  }),
                matchBySemantics: (userMessage) =>
                  Effect.sync(() => {
                    counts.match++
                    return userMessage.includes("zeta") ? [skills[1], skills[0]] : [skills[0]]
                  }),
              }),
            ),
          ),
        ),
      )

    it.instance("caches the fallback catalog by permission and leaves auto-match per call", () =>
      Effect.gen(function* () {
        const counts = { available: 0, match: 0, loaded: new Set<string>() }
        const layer = makeSkillLayer(counts)
        yield* Effect.gen(function* () {
          const prompt = yield* SystemPrompt.Service
          const first = yield* prompt.skills(agent())
          const second = yield* prompt.skills(agent())
          expect(first).toBe(second)
          expect(counts.available).toBe(1)
          expect(first).toContain("<name>alpha-skill</name>")
          expect(first!.indexOf("<name>alpha-skill</name>")).toBeLessThan(first!.indexOf("<name>zeta-skill</name>"))

          // Different permission fingerprint misses.
          const denied = agent(Permission.fromConfig({ "*": "allow", skill: { "alpha-skill": "deny" } }))
          const restricted = yield* prompt.skills(denied)
          expect(counts.available).toBe(2)
          expect(restricted).not.toContain("<name>alpha-skill</name>")
          expect(restricted).toContain("<name>zeta-skill</name>")
          expect(yield* prompt.skills(denied)).toBe(restricted)
          expect(counts.available).toBe(2)

          // Disabled skill permission returns undefined without calling available.
          expect(yield* prompt.skills(agent(Permission.fromConfig({ skill: "deny" })))).toBeUndefined()
          expect(counts.available).toBe(2)

          // Auto-match runs for every distinct user message; fallback stays cached.
          const auto1 = yield* prompt.skills(agent(), "find zeta", { autoMatch: true, count: 2, threshold: 0 })
          const auto2 = yield* prompt.skills(agent(), "other", { autoMatch: true, count: 2, threshold: 0 })
          expect(counts.match).toBe(2)
          expect(counts.available).toBe(2)
          expect(auto1!.indexOf("<name>zeta-skill</name>")).toBeLessThan(auto1!.indexOf("<name>alpha-skill</name>"))
          expect(auto2).not.toBe(auto1)
          expect(yield* prompt.skills(agent())).toBe(first)
          expect(counts.available).toBe(2)
        }).pipe(Effect.provide(layer))
      }),
    )
  })

  describe("Instruction.system", () => {
    class RealFs extends Context.Service<RealFs, AppFileSystem.Interface>()("@test/RealFs") {}
    type FsCounts = { existsSafe: number; findUp: number; globUp: number; glob: number; stat: number; read: number }
    const countingFsLayer = (counts: FsCounts) =>
      Effect.gen(function* () {
        const real = yield* RealFs
        return AppFileSystem.Service.of({
          ...real,
          existsSafe: (p) =>
            Effect.gen(function* () {
              counts.existsSafe++
              return yield* real.existsSafe(p)
            }),
          findUp: (...args) =>
            Effect.gen(function* () {
              counts.findUp++
              return yield* real.findUp(...args)
            }),
          globUp: (...args) =>
            Effect.gen(function* () {
              counts.globUp++
              return yield* real.globUp(...args)
            }),
          glob: (...args) =>
            Effect.gen(function* () {
              counts.glob++
              return yield* real.glob(...args)
            }),
          stat: (...args) =>
            Effect.gen(function* () {
              counts.stat++
              return yield* real.stat(...args)
            }),
          readFileString: (...args) =>
            Effect.gen(function* () {
              counts.read++
              return yield* real.readFileString(...args)
            }),
        })
      })

    const makeInstructionLayer = (
      counts: FsCounts,
      config: Config.Interface,
      dir: string,
      http?: Layer.Layer<HttpClient.HttpClient>,
    ) => {
      const realFs = Layer.effect(RealFs, AppFileSystem.Service).pipe(Layer.provide(AppFileSystem.defaultLayer))
      return Instruction.layer.pipe(
        Layer.provide(Layer.effect(AppFileSystem.Service, countingFsLayer(counts))),
        Layer.provide(realFs),
        Layer.provide(Layer.succeed(Config.Service, config)),
        Layer.provide(Global.layerWith({ home: dir, config: dir })),
        Layer.provide(http ?? FetchHttpClient.layer),
      )
    }

    it.instance("reuses path discovery and rendered blocks while preserving stat-based edit visibility", () =>
      Effect.gen(function* () {
        const counts: FsCounts = { existsSafe: 0, findUp: 0, globUp: 0, glob: 0, stat: 0, read: 0 }
        const dir = yield* tmpdirScoped()
        const filepath = path.join(dir, "AGENTS.md")
        yield* write(filepath, "# Version 1")
        const cfgRef = yield* Ref.make<Config.Info>({})
        const config = TestConfig.make({
          get: () => Ref.get(cfgRef),
          invalidate: () => Ref.update(cfgRef, (c) => ({ ...c })),
        })
        const layer = makeInstructionLayer(counts, config, dir)

        yield* Effect.gen(function* () {
          const svc = yield* Instruction.Service
          const first = yield* svc.system()
          expect(first).toEqual([`<instructions source="${filepath}">\n# Version 1\n</instructions>`])
          expect(counts.findUp).toBe(1)
          expect(counts.existsSafe).toBe(1)
          expect(counts.read).toBe(1)

          const second = yield* svc.system()
          expect(second).toBe(first)
          expect(counts.findUp).toBe(1)
          expect(counts.existsSafe).toBe(1)
          expect(counts.read).toBe(1)
          // Per-step stat is preserved so file edits stay visible (one stat
          // for the cached path on the second call; the first also stats via findUp).
          const statsBefore = counts.stat
          yield* svc.system()
          expect(counts.stat).toBe(statsBefore + 1)

          // Edit with a bumped mtime: rendered output updates.
          const nfs = yield* Effect.promise(() => import("node:fs/promises"))
          yield* write(filepath, "# Version 2")
          const info = yield* Effect.promise(() => nfs.stat(filepath))
          yield* Effect.promise(() =>
            nfs.utimes(filepath, new Date(info.mtimeMs + 2000), new Date(info.mtimeMs + 2000)),
          )
          const third = yield* svc.system()
          expect(third).toEqual([`<instructions source="${filepath}">\n# Version 2\n</instructions>`])
          expect(counts.findUp).toBe(1)
          expect(counts.read).toBe(2)

          // New config instruction path is bounded by TTL / config revision:
          // invisible until invalidate.
          const extra = path.join(dir, "EXTRA.md")
          yield* write(extra, "# Extra")
          expect(yield* svc.system()).toBe(third)
          expect(counts.globUp).toBe(0)

          yield* Ref.update(cfgRef, (c) => ({ ...c, instructions: ["EXTRA.md"] }))
          yield* config.invalidate()
          const fourth = yield* svc.system()
          expect(counts.globUp).toBe(1)
          expect(fourth).toEqual([
            `<instructions source="${filepath}">\n# Version 2\n</instructions>`,
            `<instructions source="${extra}">\n# Extra\n</instructions>`,
          ])
        }).pipe(Effect.provide(layer), provideInstance(dir))
      }),
    )

    it.instance("re-discovers new files after path TTL expires", () =>
      Effect.gen(function* () {
        const counts: FsCounts = { existsSafe: 0, findUp: 0, globUp: 0, glob: 0, stat: 0, read: 0 }
        const dir = yield* tmpdirScoped()
        const stable = {}
        const layer = makeInstructionLayer(counts, TestConfig.make({ get: () => Effect.succeed(stable) }), dir)
        yield* Effect.gen(function* () {
          const svc = yield* Instruction.Service
          const first = yield* svc.system()
          expect(first).toEqual([])
          // Two FILES names (AGENTS.md, CLAUDE.md) probed once each on discovery.
          expect(counts.findUp).toBe(2)

          const agents = path.join(dir, "AGENTS.md")
          yield* write(agents, "# V1")
          expect(yield* svc.system()).toBe(first)
          expect(counts.findUp).toBe(2)

          const now = Date.now
          Date.now = () => now() + 61_000
          try {
            const second = yield* svc.system()
            expect(counts.findUp).toBe(3)
            expect(second).toEqual([`<instructions source="${agents}">\n# V1\n</instructions>`])
          } finally {
            Date.now = now
          }
        }).pipe(Effect.provide(layer), provideInstance(dir))
      }),
    )

    it.instance("preserves local-before-remote order, dedupe, and remote TTL with cached assembly", () =>
      Effect.gen(function* () {
        const counts: FsCounts = { existsSafe: 0, findUp: 0, globUp: 0, glob: 0, stat: 0, read: 0 }
        const fetches = yield* Ref.make(0)
        const url = "https://example.com/AGENTS.md"
        const http = Layer.effect(
          HttpClient.HttpClient,
          Effect.sync(() =>
            HttpClient.make((request) =>
              Effect.gen(function* () {
                yield* Ref.update(fetches, (n) => n + 1)
                return HttpClientResponse.fromWeb(request, new Response("# Shared", { status: 200 }))
              }),
            ),
          ),
        )
        const dir = yield* tmpdirScoped()
        const local = path.join(dir, "AGENTS.md")
        yield* write(local, "# Shared")
        const stable = { instructions: [url] }
        const config = TestConfig.make({ get: () => Effect.succeed(stable) })
        const layer = makeInstructionLayer(counts, config, dir, http)

        yield* Effect.gen(function* () {
          const svc = yield* Instruction.Service
          const first = yield* svc.system()
          const second = yield* svc.system()
          expect(second).toBe(first)
          expect(first).toEqual([`<instructions source="${local}">\n# Shared\n</instructions>`])
          expect(yield* Ref.get(fetches)).toBe(1)
          expect(counts.findUp).toBe(1)
        }).pipe(Effect.provide(layer), provideInstance(dir))
      }),
    )
  })

  describe("ToolRegistry.tools", () => {
    const searchMocks = Layer.mergeAll(
      Layer.succeed(SearchService, {
        open: Effect.void,
        index: () => Effect.void,
        search: () => Effect.succeed([]),
        reset: Effect.void,
        delete: () => Effect.void,
      }),
      Layer.succeed(EmbeddingService, {
        embed: () => Effect.succeed([]),
        resolve: Effect.void,
        dimension: 384,
      }),
    )

    class RealAgent extends Context.Service<RealAgent, Agent.Interface>()("@test/RealAgent") {}
    class RealSkill extends Context.Service<RealSkill, Skill.Interface>()("@test/RealSkill") {}
    class RealPlugin extends Context.Service<RealPlugin, Plugin.Interface>()("@test/RealPlugin") {}

    const makeRegistryLayer = (
      counts: { agentsList: number; available: number; definitions: number },
      hooks: Hooks[] = [],
    ) =>
      Effect.gen(function* () {
        const cfgRef = yield* Ref.make<Config.Info>({})
        const config = TestConfig.make({
          get: () => Ref.get(cfgRef),
          directories: () => Effect.succeed([]),
          invalidate: () => Ref.update(cfgRef, (c) => ({ ...c })),
        })
        const configLayer = Layer.succeed(Config.Service, config)

        const baseLayers = Layer.mergeAll(
          configLayer,
          searchMocks,
          AppFileSystem.defaultLayer,
          Global.defaultLayer,
          Bus.layer,
          FetchHttpClient.layer,
          CrossSpawnSpawner.defaultLayer,
          Ripgrep.defaultLayer,
          // Plugin.layer imports the server routes, which reference ToolRegistry;
          // break the layer cycle for this test harness.
          Layer.mock(ToolRegistry.Service, {}),
        )
        const realAgent = Layer.effect(RealAgent, Agent.Service).pipe(
          Layer.provide(Agent.defaultLayer),
          Layer.provide(baseLayers),
        )
        const realSkill = Layer.effect(RealSkill, Skill.Service).pipe(
          Layer.provide(Skill.defaultLayer),
          Layer.provide(baseLayers),
        )
        const realPlugin = Layer.effect(RealPlugin, Plugin.Service).pipe(
          Layer.provide(Plugin.layer),
          Layer.provide(baseLayers),
        )

        const registryLayer = ToolRegistry.layer
          .pipe(
            Layer.provide(configLayer),
            Layer.provide(
              Layer.effect(
                Agent.Service,
                Effect.gen(function* () {
                  const real = yield* RealAgent
                  return Agent.Service.of({
                    ...real,
                    list: () =>
                      Effect.gen(function* () {
                        counts.agentsList++
                        return yield* real.list()
                      }),
                  })
                }),
              ),
            ),
            Layer.provide(
              Layer.effect(
                Skill.Service,
                Effect.gen(function* () {
                  const real = yield* RealSkill
                  return Skill.Service.of({
                    ...real,
                    available: (a) =>
                      Effect.gen(function* () {
                        counts.available++
                        return yield* real.available(a)
                      }),
                  })
                }),
              ),
            ),
            Layer.provide(
              Layer.effect(
                Plugin.Service,
                Effect.gen(function* () {
                  const real = yield* RealPlugin
                  return Plugin.Service.of({
                    ...real,
                    list: () => (hooks.length ? Effect.succeed(hooks) : real.list()),
                    trigger: (name, input, output) =>
                      Effect.gen(function* () {
                        if (name === "tool.definition") counts.definitions++
                        for (const hook of hooks) {
                          const fn: unknown = Reflect.get(hook, name)
                          if (typeof fn === "function") yield* Effect.promise(() => Promise.resolve(fn(input, output)))
                        }
                        return yield* real.trigger(name, input, output)
                      }),
                  })
                }),
              ),
            ),
          )
          .pipe(
            Layer.provide(Question.defaultLayer),
            Layer.provide(Todo.defaultLayer),
            Layer.provide(Session.defaultLayer),
            Layer.provide(Provider.defaultLayer),
            Layer.provide(Git.defaultLayer),
            Layer.provide(Reference.defaultLayer),
            Layer.provide(LSP.defaultLayer),
            Layer.provide(Instruction.defaultLayer),
            Layer.provide(AppFileSystem.defaultLayer),
            Layer.provide(Global.defaultLayer),
            Layer.provide(Bus.layer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Format.defaultLayer),
            Layer.provide(CrossSpawnSpawner.defaultLayer),
            Layer.provide(Ripgrep.defaultLayer),
            Layer.provide(Truncate.defaultLayer),
            Layer.provide(searchMocks),
            Layer.provide(realAgent),
            Layer.provide(realSkill),
            Layer.provide(realPlugin),
          )
        return { registryLayer, config }
      })

    it.instance("caches pre-hook metadata while running tool.definition hooks on every call", () =>
      Effect.gen(function* () {
        const counts = { agentsList: 0, available: 0, definitions: 0 }
        const { registryLayer, config } = yield* makeRegistryLayer(counts)

        yield* Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          const input = {
            providerID: ProviderID.make("anthropic"),
            modelID: ModelID.make("claude-sonnet-4"),
            agent: agent(),
          }
          const first = yield* registry.tools(input)
          const firstDefinitions = counts.definitions
          expect(firstDefinitions).toBeGreaterThan(0)
          expect(counts.agentsList).toBe(1)
          expect(counts.available).toBe(1)

          const second = yield* registry.tools(input)
          expect(second.map((t) => t.description)).toEqual(first.map((t) => t.description))
          expect(counts.agentsList).toBe(1)
          expect(counts.available).toBe(1)
          // Plugin hook must still run for every tool on every call.
          expect(counts.definitions).toBe(firstDefinitions * 2)

          // Config revision invalidation rebuilds the pre-hook metadata.
          yield* config.invalidate()
          yield* registry.tools(input)
          expect(counts.agentsList).toBe(2)
          expect(counts.available).toBe(2)

          // Different agent permission or model misses too.
          yield* registry.tools({ ...input, agent: agent(Permission.fromConfig({ "*": "allow", skill: "deny" })) })
          expect(counts.available).toBe(3)
          yield* registry.tools({ ...input, modelID: ModelID.make("gpt-5") })
          expect(counts.agentsList).toBe(4)
        }).pipe(Effect.provide(registryLayer))
      }),
    )

    it.instance("keeps in-place tool.definition mutations off the shared Tool.Def", () =>
      Effect.gen(function* () {
        const counts = { agentsList: 0, available: 0, definitions: 0 }
        const hook: Hooks = {
          "tool.definition": (_input, output) => {
            Object.assign(output.parameters, { __hooked: true })
            return Promise.resolve()
          },
        }
        const { registryLayer } = yield* makeRegistryLayer(counts, [hook])
        yield* Effect.gen(function* () {
          const registry = yield* ToolRegistry.Service
          const input = {
            providerID: ProviderID.make("anthropic"),
            modelID: ModelID.make("claude-sonnet-4"),
            agent: agent(),
          }
          const original = (yield* registry.all()).find((t) => t.id === "read")!
          const first = yield* registry.tools(input)
          const hooked = first.find((t) => t.id === "read")!
          expect(hooked.parameters).not.toBe(original.parameters)
          expect(Reflect.get(hooked.parameters, "__hooked")).toBe(true)
          expect(Reflect.get(original.parameters, "__hooked")).toBeUndefined()
          const second = yield* registry.tools(input)
          expect(second.find((t) => t.id === "read")!.parameters).not.toBe(hooked.parameters)
        }).pipe(Effect.provide(registryLayer))
      }),
    )
  })

  describe("ToolSchemaCache", () => {
    it.instance("reuses transformed schemas by identity and misses on model/schema/instance change", () =>
      Effect.gen(function* () {
        const cached = yield* ToolSchemaCache.make()
        let calls = 0
        const source = { type: "object" as const, properties: { q: { type: "string" as const } } }
        const generate = () => {
          calls++
          return source
        }

        const first = yield* cached("registry", model(), "echo", source, generate)
        expect(first).toEqual(ProviderTransform.schema(model(), source))
        expect(calls).toBe(1)
        const second = yield* cached("registry", model(), "echo", source, generate)
        expect(second).toBe(first)
        expect(calls).toBe(1)

        // Model-dependent transform must not be shared across models.
        yield* cached("registry", model("gemini-2.0-flash"), "echo", source, generate)
        expect(calls).toBe(2)

        // Replaced parameters (e.g. by a tool.definition hook) produce a new key.
        const replaced = { type: "object" as const, properties: { q: { type: "number" as const } } }
        const next = yield* cached("registry", model(), "echo", replaced, () => replaced)
        expect(next).not.toBe(first)
        expect(calls).toBe(2)

        // Bounded LRU (256 entries) and per-instance isolation.
        for (let i = 0; i < 300; i++) {
          yield* cached("mcp", model(), `tool-${i}`, { id: i }, () => ({ type: "object", properties: {} }))
        }
        const otherDir = yield* tmpdirScoped()
        yield* cached("registry", model(), "echo", source, generate).pipe(provideInstance(otherDir))
        expect(calls).toBe(3)
      }),
    )
  })

  describe("golden prompt assembly", () => {
    it.instance("suffix and instruction message stay byte-identical across repeated steps", () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped()
        yield* write(path.join(dir, "AGENTS.md"), "# Project Rules")
        const config = TestConfig.make()
        const layer = Layer.mergeAll(
          Instruction.layer.pipe(
            Layer.provide(Layer.succeed(Config.Service, config)),
            Layer.provide(AppFileSystem.defaultLayer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(Global.layerWith({ home: dir, config: dir })),
          ),
          systemPromptLayer,
        )
        yield* Effect.gen(function* () {
          const instruction = yield* Instruction.Service
          const sys = yield* SystemPrompt.Service
          const env = yield* sys.environment(model())
          const sk = yield* sys.skills(agent())
          const firstInstructions = yield* instruction.system()
          const firstSuffix = assemblePromptSuffix({
            env,
            skills: sk,
            modelHasToolcall: true,
            formatType: "json_schema",
            lastUserSystem: "extra system",
          })
          const secondInstructions = yield* instruction.system()
          const secondSuffix = assemblePromptSuffix({
            env: yield* sys.environment(model()),
            skills: yield* sys.skills(agent()),
            modelHasToolcall: true,
            formatType: "json_schema",
            lastUserSystem: "extra system",
          })
          expect(secondSuffix).toBe(firstSuffix)
          expect(secondInstructions.join("\n\n")).toBe(firstInstructions.join("\n\n"))
          expect(firstInstructions).toEqual([
            `<instructions source="${path.join(dir, "AGENTS.md")}">\n# Project Rules\n</instructions>`,
          ])
          expect(firstSuffix).toContain("<environment>")
          expect(firstSuffix).toContain("<skills>")
          expect(firstSuffix).toContain("extra system")
          expect(firstSuffix.indexOf("<environment>")).toBeLessThan(firstSuffix.indexOf("<skills>"))
        }).pipe(Effect.provide(layer), provideInstance(dir))
      }),
    )
  })
})
