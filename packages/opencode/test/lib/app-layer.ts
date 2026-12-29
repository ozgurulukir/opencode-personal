// Shared Effect app-layer assembly for the session suites (#740).
//
// prompt.test.ts, prompt-primary-tools.test.ts, snapshot-tool-race.test.ts,
// and run-loop.characterization.test.ts each used to re-declare the same
// ~70-line Layer.provideMerge/mergeAll stack (plus verbatim MCP/LSP/summary
// stubs), so a service gaining a dependency meant fixing every copy. This
// module owns that wiring once; suites pass only their genuinely local
// choices: the LLM layer (real, the queue stub, or TestLLMServer) and the
// summary layer variant.
import { NodeFileSystem } from "@effect/platform-node"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Global } from "@opencode-ai/core/global"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ChildProcessSpawner } from "effect/process"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { Env } from "../../src/env"
import { Format } from "../../src/format"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"
import { LSP } from "../../src/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "../../src/provider/provider"
import { Reference } from "../../src/reference/reference"
import { Ripgrep } from "../../src/file/ripgrep"
import { SearchService } from "../../src/search/search"
import { EmbeddingService } from "../../src/search/embedding"
import { Session } from "../../src/session/session"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SystemPrompt } from "../../src/session/system"
import { Skill } from "../../src/skill"
import { Snapshot } from "../../src/snapshot"
import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { ToolRegistry } from "../../src/tool/registry"
import { Truncate } from "../../src/tool/truncate"
import { SyncEvent } from "../../src/sync"

// --- stubbed peripheral services (formerly duplicated per suite) ---------

export const summaryStub = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
    stats: () => Effect.succeed({ calls: 0, commits: 0, diffPairs: [] }),
  }),
)

export const mcpStub = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: () => Effect.succeed(undefined),
    startAuth: () => Effect.die("unexpected MCP auth in session tests"),
    authenticate: () => Effect.die("unexpected MCP auth in session tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in session tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

export const lspStub = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

export const searchStub = Layer.succeed(SearchService, {
  open: Effect.void,
  index: () => Effect.void,
  search: () => Effect.succeed([]),
  reset: Effect.void,
  delete: () => Effect.void,
})

export const embeddingStub = Layer.succeed(EmbeddingService, {
  embed: () => Effect.succeed([]),
  resolve: Effect.void,
  dimension: 384,
})

// --- shared composition ---------------------------------------------------

const statusLayer = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer), Layer.provide(SyncEvent.defaultLayer))
const runLayer = SessionRunState.layer.pipe(Layer.provide(statusLayer))

export interface AppLayerOptions {
  /** Layer providing LLM.Service (real, queue stub, …). */
  llm: Layer.Layer<any, any, any>
  /** Layer providing SessionSummary.Service. Defaults to the no-op stub. */
  summary?: Layer.Layer<any, any, any>
  /** Layer providing Snapshot.Service. Defaults to Snapshot.defaultLayer. */
  snapshot?: Layer.Layer<Snapshot.Service>
  /** Layer providing SessionRevert.Service. Defaults to SessionRevert.defaultLayer. */
  revert?: Layer.Layer<any, any, any>
  /** Layer providing ChildProcessSpawner. Defaults to CrossSpawnSpawner.defaultLayer. */
  spawner?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>
  /** Extra top-level layers merged alongside SessionPrompt (e.g. TestLLMServer). */
  extra?: Layer.Layer<any, any, any>[]
  /**
   * Provide the summary layer to SessionPrompt's own requirements too
   * (the prompt.test.ts shape). Off by default (snapshot-tool-race shape
   * provides summary inside the stack already).
   */
  provideSummary?: boolean
}

/**
 * The session-suite app layer: SessionPrompt wired over the real service
 * graph with stubbed MCP/LSP/Search/Embedding seams. Callers supply the LLM
 * and summary layers; everything else is identical across suites.
 */
export function appLayer(options: AppLayerOptions) {
  const summary = options.summary ?? summaryStub
  const infraLayer = Layer.mergeAll(NodeFileSystem.layer, options.spawner ?? CrossSpawnSpawner.defaultLayer)
  const deps = Layer.mergeAll(
    Session.defaultLayer,
    options.snapshot ?? Snapshot.defaultLayer,
    options.llm,
    Env.defaultLayer,
    AgentSvc.defaultLayer,
    Command.defaultLayer,
    Permission.defaultLayer,
    Plugin.defaultLayer,
    Config.defaultLayer,
    ProviderSvc.defaultLayer,
    lspStub,
    mcpStub,
    AppFileSystem.defaultLayer,
    statusLayer,
    SyncEvent.defaultLayer,
  ).pipe(Layer.provideMerge(infraLayer))
  const question = Question.layer.pipe(Layer.provideMerge(deps))
  const todo = Todo.layer.pipe(Layer.provideMerge(deps), Layer.provide(SyncEvent.defaultLayer))
  const registry = ToolRegistry.layer.pipe(
    Layer.provide(Skill.defaultLayer),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Global.defaultLayer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
    Layer.provide(Git.defaultLayer),
    Layer.provide(Reference.defaultLayer),
    Layer.provide(Ripgrep.defaultLayer),
    Layer.provide(Format.defaultLayer),
    Layer.provideMerge(todo),
    Layer.provideMerge(question),
    Layer.provideMerge(deps),
    Layer.provide(searchStub),
    Layer.provide(embeddingStub),
  )
  const trunc = Truncate.layer.pipe(Layer.provideMerge(deps))
  const proc = SessionProcessor.layer.pipe(
    Layer.provide(summary),
    Layer.provide(Image.defaultLayer),
    Layer.provideMerge(deps),
  )
  const compact = SessionCompaction.layer.pipe(Layer.provideMerge(proc), Layer.provideMerge(deps))
  const prompt = SessionPrompt.layer.pipe(
    Layer.provide(options.revert ?? SessionRevert.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(summary),
    Layer.provideMerge(runLayer),
    Layer.provideMerge(compact),
    Layer.provideMerge(proc),
    Layer.provideMerge(registry),
    Layer.provideMerge(trunc),
    Layer.provide(Instruction.defaultLayer),
    Layer.provide(SystemPrompt.defaultLayer),
    Layer.provideMerge(deps),
  )
  const layers = [prompt, ...(options.extra ?? [])] as Layer.Layer<any, any, any>[]
  const merged =
    layers.length > 1 ? Layer.mergeAll(layers[0]!, ...layers.slice(1)) : layers[0]!
  // Compatibility: Effect's Layer variance cannot express the union of the
  // fallible layers suites pass in (TestLLMServer, queue stubs) through
  // mergeAll/provideMerge without `any` plumbing at every seam. The runtime
  // composition is the verbatim stack the suites already prove; only the
  // static type is erased here, at this one test-only boundary.
  const composed = options.provideSummary === false ? merged : merged.pipe(Layer.provide(summary))
  // Cast through unknown: the erased Layer<any> is not directly assignable
  // to a concrete Layer<R,never> at the testEffect boundary.
  return composed as unknown as Layer.Layer<any, never, never>
}
