import { Flag } from "@opencode-ai/core/flag/flag"
import { Cause, Duration, Effect, Layer } from "effect"
import type { InstanceContext } from "../../../src/project/instance"
import { TestLLMServer } from "../../lib/llm-server"
import type { Config } from "../../../src/config/config"
import { ModelID, ProviderID } from "../../../src/provider/schema"
import type { MessageV2 } from "../../../src/session/message-v2"
import { MessageID, PartID } from "../../../src/session/schema"
import { call, callAuthProbe } from "./backend"
import { original } from "./environment"
import { runtime } from "./runtime"
import type { ActiveScenario, Options, ProjectOptions, Result, Scenario, ScenarioContext, SeededContext } from "./types"

type Trace = (phase: string) => Effect.Effect<void>

export function runScenario(options: Options) {
  return (scenario: Scenario) => {
    if (scenario.kind === "todo") return Effect.succeed({ status: "skip", scenario } as Result)
    // Suspend construction so `started`/`lastPhase` initialize when the
    // effect runs, not when it is built (a reused or retried effect would
    // otherwise report stale elapsed/phase in timeout diagnostics).
    return Effect.suspend(() => {
      const started = performance.now()
      const lastPhase = { current: "start" }
      const trace: Trace = (phase) =>
        Effect.sync(() => {
          lastPhase.current = phase
          if (options.trace)
            console.log(`[trace] ${scenario.name}: ${phase} (+${Math.round(performance.now() - started)}ms)`)
        })
      return runActive(options, scenario, trace).pipe(
        Effect.timeoutOrElse({
          duration: options.scenarioTimeout,
          orElse: () =>
            Effect.die(
              new Error(
                `scenario timed out after ${Duration.format(options.scenarioTimeout)} ` +
                  `(last phase: ${lastPhase.current}, elapsed ${Math.round(performance.now() - started)}ms)`,
                ),
            ),
        }),
        Effect.as({ status: "pass", scenario } as Result),
        Effect.catchCause((cause) =>
          Effect.succeed({ status: "fail" as const, scenario, message: Cause.pretty(cause) }),
        ),
        Effect.scoped,
      )
    })
  }
}

function runActive(options: Options, scenario: ActiveScenario, trace: Trace) {
  if (options.mode === "auth") return runAuth(scenario, trace)

  return withContext(options, scenario, "shared", trace, (ctx) =>
    Effect.gen(function* () {
      yield* trace("effect request start")
      const effect = yield* call("effect", scenario, ctx)
      yield* trace(`effect response ${effect.status}`)
      yield* trace("effect expect start")
      yield* scenario.expect(ctx, ctx.state, effect)
      yield* trace("effect expect done")
    }),
  )
}

function runAuth(scenario: ActiveScenario, trace: Trace) {
  return Effect.gen(function* () {
    yield* trace("auth probe missing start")
    const effect = yield* callAuthProbe("effect", scenario, "missing")
    yield* trace(`auth probe missing response ${effect.status}`)
    if (scenario.auth === "protected") {
      if (effect.status !== 401) throw new Error(`effect auth expected 401, got ${effect.status}`)
      yield* trace("auth probe valid start")
      const effectAuthed = yield* callAuthProbe("effect", scenario, "valid")
      yield* trace(`auth probe valid response ${effectAuthed.status}`)
      if (effectAuthed.status === 401) throw new Error("effect auth rejected valid credentials")
      return
    }

    if (effect.status === 401) throw new Error("effect auth expected public access, got 401")
    if (effect.timedOut) throw new Error("effect auth expected public access, probe timed out")
  })
}

function withContext<A, E>(
  options: Options,
  scenario: ActiveScenario,
  label: string,
  trace: Trace,
  use: (ctx: SeededContext<unknown>) => Effect.Effect<A, E>,
) {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      yield* trace(`${label} context acquire start`)
      const llm = scenario.project?.llm ? yield* TestLLMServer : undefined
      const project = scenario.project
      const dir = project
        ? yield* Effect.promise(async () => (await runtime()).tmpdir(projectOptions(project, llm?.url)))
        : undefined
      yield* trace(`${label} context acquire done`)
      return { dir, llm }
    }),
    (ctx) =>
      Effect.gen(function* () {
        yield* trace(`${label} tmpdir cleanup start`)
        yield* Effect.promise(async () => {
          await ctx.dir?.[Symbol.asyncDispose]()
        }).pipe(Effect.ignore)
        yield* trace(`${label} tmpdir cleanup done`)
      }),
  ).pipe(
    Effect.flatMap((context) =>
      Effect.gen(function* () {
        yield* trace(`${label} runtime start`)
        const modules = yield* Effect.promise(() => runtime())
        yield* trace(`${label} runtime done`)
        const path = context.dir?.path
        // Build AppLayer once per scenario (#778). Previously every
        // `Effect.provide(AppLayer)` below (instance load + each ctx.*
        // helper incl. settleAsyncRun's up-to-100 polls) rebuilt the full
        // layer graph. One built Context in the scenario scope is shared
        // via provideContext; isolation is unchanged — the layer is still
        // rebuilt per scenario, the tmpdir is fresh, and `reset` still
        // disposes instances + wipes the DB between scenarios.
        const scope = yield* Effect.scope
        const appCtx = yield* Layer.buildWithMemoMap(modules.AppLayer, Layer.makeMemoMapUnsafe(), scope)
        const instance: InstanceContext | undefined = path
          ? yield* trace(`${label} instance load start`).pipe(
              Effect.andThen(
                modules.InstanceStore.Service.use((store) => store.load({ directory: path })).pipe(
                  Effect.provideContext(appCtx),
                  Effect.catchCause((cause) =>
                    Effect.sleep("100 millis").pipe(
                      Effect.andThen(
                        modules.InstanceStore.Service.use((store) => store.load({ directory: path })).pipe(
                          Effect.provideContext(appCtx),
                        ),
                      ),
                      Effect.catchCause(() => Effect.failCause(cause)),
                    ),
                  ),
                ),
              ),
              Effect.tap(() => trace(`${label} instance load done`)),
            )
          : undefined
        const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          instance
            ? effect.pipe(Effect.provideService(modules.InstanceRef, instance), Effect.provideContext(appCtx))
            : effect.pipe(Effect.provideContext(appCtx))
        const directory = () => {
          if (!context.dir?.path) throw new Error("scenario needs a project directory")
          return context.dir.path
        }
        const llm = () => {
          if (!context.llm) throw new Error("scenario needs fake LLM")
          return context.llm
        }
        const base: ScenarioContext = {
          directory: context.dir?.path,
          headers: (extra) => ({
            ...(context.dir?.path ? { "x-opencode-directory": context.dir.path } : {}),
            ...extra,
          }),
          file: (name, content) =>
            Effect.promise(() => {
              return Bun.write(`${directory()}/${name}`, content)
            }).pipe(Effect.asVoid),
          session: (input) =>
            run(modules.Session.Service.use((svc) => svc.create({ title: input?.title, parentID: input?.parentID }))),
          sessionGet: (sessionID) =>
            run(modules.Session.Service.use((svc) => svc.get(sessionID))).pipe(
              Effect.catchCause(() => Effect.succeed(undefined)),
            ),
          project: () =>
            Effect.sync(() => {
              if (!instance) throw new Error("scenario needs a project directory")
              return instance.project
            }),
          message: (sessionID, input) =>
            Effect.gen(function* () {
              const info: MessageV2.User = {
                id: MessageID.ascending(),
                sessionID,
                role: "user",
                time: { created: Date.now() },
                agent: "build",
                model: {
                  providerID: ProviderID.opencode,
                  modelID: ModelID.make("test"),
                },
              }
              const part: MessageV2.TextPart = {
                id: PartID.ascending(),
                sessionID,
                messageID: info.id,
                type: "text",
                text: input?.text ?? "hello",
              }
              yield* run(
                modules.Session.Service.use((svc) =>
                  Effect.gen(function* () {
                    yield* svc.updateMessage(info)
                    yield* svc.updatePart(part)
                  }),
                ),
              )
              return { info, part }
            }),
          messages: (sessionID) => run(modules.Session.Service.use((svc) => svc.messages({ sessionID }))),
          todos: (sessionID, todos) => run(modules.Todo.Service.use((svc) => svc.update({ sessionID, todos }))),
          worktree: (input) => run(modules.Worktree.Service.use((svc) => svc.create(input))),
          worktreeRemove: (directory) =>
            run(modules.Worktree.Service.use((svc) => svc.remove({ directory })).pipe(Effect.ignore)),
          llmText: (value) => Effect.suspend(() => llm().text(value)),
          llmWait: (count) => Effect.suspend(() => llm().wait(count)),
          tuiRequest: (request) => Effect.sync(() => modules.Tui.submitTuiRequest(request)),
        }
        yield* trace(`${label} seed start`)
        const state = yield* scenario.seed(base)
        yield* trace(`${label} seed done`)
        yield* trace(`${label} use start`)
        const result = yield* use({ ...base, state })
        yield* trace(`${label} use done`)
        return result
      }).pipe(Effect.ensuring(context.llm ? context.llm.reset : Effect.void)),
    ),
    Effect.ensuring(scenario.reset ? resetState : Effect.void),
  )
}

function projectOptions(
  project: ProjectOptions,
  llmUrl: string | undefined,
): { git?: boolean; config?: Partial<Config.Info> } {
  if (!project.llm || !llmUrl) return { git: project.git, config: project.config }
  const fake = fakeLlmConfig(llmUrl)
  return {
    git: project.git,
    config: {
      ...fake,
      ...project.config,
      provider: {
        ...fake.provider,
        ...project.config?.provider,
      },
    },
  }
}

function fakeLlmConfig(url: string): Partial<Config.Info> {
  return {
    model: "test/test-model",
    small_model: "test/test-model",
    provider: {
      test: {
        name: "Test",
        id: "test",
        env: [],
        npm: "@ai-sdk/openai-compatible",
        models: {
          "test-model": {
            id: "test-model",
            name: "Test Model",
            attachment: false,
            reasoning: false,
            temperature: false,
            tool_call: true,
            release_date: "2025-01-01",
            limit: { context: 100000, output: 10000 },
            cost: { input: 0, output: 0 },
            options: {},
          },
        },
        options: {
          apiKey: "test-key",
          baseURL: url,
        },
      },
    },
  }
}

const resetState = Effect.promise(async () => {
  const modules = await runtime()
  Flag.OPENCODE_SERVER_PASSWORD = original.OPENCODE_SERVER_PASSWORD
  Flag.OPENCODE_SERVER_USERNAME = original.OPENCODE_SERVER_USERNAME
  await modules.disposeAllInstances()
  await modules.resetDatabase()
  await Bun.sleep(25)
})
