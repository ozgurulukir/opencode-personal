/**
 * End-to-end exerciser for the Effect HttpApi routes.
 *
 * The goal is not to be a normal unit test file. This is a route-coverage harness:
 * every public route should have a small scenario that proves the route decodes
 * requests, uses the right instance context, mutates storage when expected, and
 * returns the expected response shape.
 *
 * The script intentionally isolates `OPENCODE_DB` before importing modules that touch
 * storage. Scenarios may create/delete sessions and reset the database after each run,
 * so this must never point at a developer's real session database.
 *
 * DSL shape:
 * - `http.protected.get/post/...` starts a scenario for one OpenAPI route key.
 * - `.seeded(...)` creates typed per-scenario state using Effect helpers on `ctx`.
 * - `.at(...)` builds the request from that typed state.
 * - `.json(...)` / `.jsonEffect(...)` assert response shape and optional side effects.
 * - State resets after each scenario by default; `.preserveDatabase()` opts out.
 */
import { Effect } from "effect"
import { OpenApi } from "effect/unstable/httpapi"
import { TestLLMServer } from "../../lib/llm-server"
import { message } from "./assertions"
import { warmBackend } from "./backend"
import { cleanupExercisePaths, exerciseDatabasePath, exerciseGlobalRoot } from "./environment"
import { color, printHeader, printResults } from "./report"
import { coverageResult, parseOptions, routeKey, routeKeys, selectedScenarios } from "./routing"
import { runScenario } from "./runner"
import { runtime } from "./runtime"
import { experimentalControlScenarios } from "./scenarios/experimental-control"
import { globalProjectScenarios } from "./scenarios/global-project"
import { mcpPtyScenarios } from "./scenarios/mcp-pty"
import { permissionFileScenarios } from "./scenarios/permission-file"
import { sessionScenarios } from "./scenarios/session"
import { sessionActionsScenarios } from "./scenarios/session-actions"
import { sessionMessagesScenarios } from "./scenarios/session-messages"
import { sessionPromptsScenarios } from "./scenarios/session-prompts"
import { tuiScenarios } from "./scenarios/tui"
import { v2SessionScenarios } from "./scenarios/v2-session"
import { v2SessionActionsScenarios } from "./scenarios/v2-session-actions"
import { v2SessionCrudScenarios } from "./scenarios/v2-session-crud"
import { v2SessionMessagesScenarios } from "./scenarios/v2-session-messages"
import type { Scenario } from "./types"

void (await import("@opencode-ai/core/util/log")).init({ print: false })

const scenarios: Scenario[] = [
  ...globalProjectScenarios,
  ...permissionFileScenarios,
  ...mcpPtyScenarios,
  ...experimentalControlScenarios,
  ...v2SessionScenarios,
  ...v2SessionCrudScenarios,
  ...v2SessionMessagesScenarios,
  ...v2SessionActionsScenarios,
  ...sessionScenarios,
  ...sessionMessagesScenarios,
  ...sessionPromptsScenarios,
  ...sessionActionsScenarios,
  ...tuiScenarios,
]

const llmScenarios = new Set([
  "session.init",
  "session.prompt",
  "session.prompt_async",
  "session.command",
  "session.summarize",
  "v2.session.prompt",
  "v2.session.prompt_async",
  "v2.session.command",
  "v2.session.init",
  "v2.session.summarize",
])

const main = Effect.gen(function* () {
  yield* Effect.addFinalizer(() => cleanupExercisePaths)
  const options = parseOptions(Bun.argv.slice(2))
  const modules = yield* Effect.promise(() => runtime())
  const effectRoutes = routeKeys(OpenApi.fromApi(modules.PublicApi))
  const selected = selectedScenarios(options, scenarios)
  const missing = effectRoutes.filter((route) => !scenarios.some((scenario) => route === routeKey(scenario)))
  const extra = scenarios.filter((scenario) => !effectRoutes.includes(routeKey(scenario)))

  for (const scenario of scenarios) {
    if (scenario.kind === "active" && llmScenarios.has(scenario.name) && !scenario.project?.llm) {
      return yield* Effect.fail(new Error(`${scenario.name} must use TestLLMServer via .withLlm()`))
    }
  }

  printHeader(options, effectRoutes, selected, missing, extra, {
    database: exerciseDatabasePath,
    global: exerciseGlobalRoot,
  })

  // Pay the one-time backend handler build here, outside every scenario
  // timeout (#778), instead of inside the first scenario that runs.
  if (options.mode !== "coverage" && selected.some((scenario) => scenario.kind === "active"))
    yield* Effect.promise(() => warmBackend("effect"))

  const results =
    options.mode === "coverage"
      ? selected.map(coverageResult)
      : yield* Effect.forEach(
          selected,
          (scenario) =>
            Effect.gen(function* () {
              if (options.progress) console.log(`${color.dim}RUN ${routeKey(scenario)} ${scenario.name}${color.reset}`)
              return yield* runScenario(options)(scenario)
            }),
          { concurrency: 1 },
        )
  printResults(results, missing, extra)

  if (results.some((result) => result.status === "fail"))
    return yield* Effect.fail(new Error("one or more scenarios failed"))
  if (options.failOnSkip && results.some((result) => result.status === "skip"))
    return yield* Effect.fail(new Error("one or more scenarios are skipped"))
  if (options.failOnMissing && missing.length > 0)
    return yield* Effect.fail(new Error("one or more routes have no scenario"))
  return undefined
})

Effect.runPromise(main.pipe(Effect.provide(TestLLMServer.layer), Effect.scoped)).then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`${color.red}${message(error)}${color.reset}`)
    process.exit(1)
  },
)
