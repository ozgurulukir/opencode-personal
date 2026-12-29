/**
 * Instrumentation for snapshot step overhead (#972 P1):
 * exclude-path caching removes per-track `rev-parse`, `diffFull` caches by
 * immutable (from,to) tree pair and short-circuits `from === to`, and `git gc`
 * cleanup does not run while a prompt is active.
 */
import { afterEach, expect, test } from "bun:test"
import { $ } from "bun"
import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { Context, Effect, Layer, type Scope } from "effect"
import fs from "fs/promises"
import path from "path"
import { Config } from "@/config/config"
import { Bus } from "@/bus"
import { SyncEvent } from "@/sync"
import { SessionStatus } from "@/session/status"
import { SessionID } from "@/session/schema"
import { Snapshot } from "../../src/snapshot"
import { disposeAllInstances, provideInstance, tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
})

async function bootstrap() {
  return tmpdir({
    git: true,
    init: async (dir) => {
      await fs.writeFile(path.join(dir, "a.txt"), "A\n")
      await $`git add .`.cwd(dir).quiet()
      await $`git commit -m init`.cwd(dir).quiet()
    },
  })
}

function run<A>(
  dir: string,
  body: (snapshot: Snapshot.Interface, status: SessionStatus.Interface) => Effect.Effect<A, Error>,
  cmds: string[],
) {
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      return ChildProcessSpawner.make(
        Effect.fnUntraced(function* (command) {
          const std = ChildProcess.isStandardCommand(command) ? command : undefined
          if (std?.command === "git") cmds.push(std.args.join(" "))
          return yield* real.spawn(command)
        }),
      )
    }),
  ).pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))
  const statusLayer = SessionStatus.layer.pipe(Layer.provide(Bus.layer), Layer.provide(SyncEvent.defaultLayer))
  // One layer instance per run so InstanceState (exclude/diff caches) persists
  // across multiple operations inside `body`, matching production lifetime.
  const snapshotLayer: Layer.Layer<Snapshot.Service> = Snapshot.layer.pipe(
    Layer.provide(spawner),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(statusLayer),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      const status = yield* SessionStatus.Service
      return yield* body(snapshot, status)
    }).pipe(provideInstance(dir), Effect.provide(Layer.mergeAll(snapshotLayer, statusLayer))),
  )
}

// Baseline vs after for an unchanged worktree step:
//   before: `git rev-parse` (excludes) + `git diff-files` + `git ls-files`
//           + rewrite of snapshot info/exclude = 3 git spawns + 1 write
//   after:  `git diff-files` + `git ls-files` = 2 git spawns, 0 writes
// `write-tree` was already skipped via lastHash. finish-step additionally
// skips `diffNames` when completedSnapshot === ctx.snapshot.
test("unchanged track skips rev-parse and write-tree", async () => {
  await using tmp = await bootstrap()
  const cmds: string[] = []
  await run(
    tmp.path,
    (s) =>
      Effect.gen(function* () {
        const first = yield* s.track()
        expect(first).toBeTruthy()
        cmds.length = 0
        const second = yield* s.track()
        expect(second).toBe(first)
        expect(cmds.some((cmd) => cmd.includes("rev-parse"))).toBe(false)
        expect(cmds.some((cmd) => cmd.includes("write-tree"))).toBe(false)
        // Only diff-files and ls-files to check for candidate changes.
        expect(cmds).toHaveLength(2)
      }),
    cmds,
  )
})

test("diffFull caches repeated pairs and short-circuits equal trees", async () => {
  await using tmp = await bootstrap()
  const cmds: string[] = []
  await run(
    tmp.path,
    (s) =>
      Effect.gen(function* () {
        const before = yield* s.track()
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "a.txt"), "A\nchanged\n"))
        const after = yield* s.track()
        expect(before).not.toBe(after)

        cmds.length = 0
        const a = yield* s.diffFull(before!, after!)
        const b = yield* s.diffFull(before!, after!)
        expect(a).toEqual(b)
        expect(a.length).toBe(1)
        expect(cmds.filter((cmd) => cmd.includes("--name-status"))).toHaveLength(1)
        expect(cmds.filter((cmd) => cmd.includes("cat-file --batch"))).toHaveLength(1)

        cmds.length = 0
        const same = yield* s.diffFull(before!, before!)
        expect(same).toEqual([])
        expect(cmds).toHaveLength(0)
      }),
    cmds,
  )
})

test("cleanup skips git gc while a prompt is active", async () => {
  await using tmp = await bootstrap()
  const cmds: string[] = []
  const sid = SessionID.make("ses_active_prompt")
  await run(
    tmp.path,
    (s, status) =>
      Effect.gen(function* () {
        yield* s.track()
        yield* status.set(sid, { type: "busy" })
        cmds.length = 0
        yield* s.cleanup()
        expect(cmds.some((cmd) => cmd.includes("gc"))).toBe(false)
        yield* status.set(sid, { type: "idle" })
        yield* s.cleanup()
        expect(cmds.some((cmd) => cmd.includes("gc"))).toBe(true)
      }),
    cmds,
  )
})

test("production defaultLayer composition keeps the active-prompt guard", async () => {
  await using tmp = await bootstrap()
  const cmds: string[] = []
  const sid = SessionID.make("ses_prod_active_prompt")
  // Intercept CrossSpawnSpawner.defaultLayer in a fresh memoMap so we can
  // observe git commands while running Snapshot.defaultLayer verbatim.
  const recordingLayer = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const real = yield* CrossSpawnSpawner.make
      return ChildProcessSpawner.make(
        Effect.fnUntraced(function* (command) {
          const std = ChildProcess.isStandardCommand(command) ? command : undefined
          if (std?.command === "git") cmds.push(std.args.join(" "))
          return yield* real.spawn(command)
        }),
      )
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer), Layer.provide(NodePath.layer))
  const base = Layer.makeMemoMapUnsafe()
  const memoMap = Object.assign(Object.create(base) as Layer.MemoMap, {
    get: <RIn, E, ROut>(layer: Layer.Layer<ROut, E, RIn>, scope: Scope.Scope) => {
      if (layer === CrossSpawnSpawner.defaultLayer) {
        // Same service tag; only the implementation is swapped for command recording.
        return Layer.buildWithMemoMap(recordingLayer, base, scope) as unknown as
          | Effect.Effect<Context.Context<ROut>, E, RIn>
          | undefined
      }
      return base.get(layer, scope)
    },
  })
  // Mirrors AppLayer / httpapi server: siblings built with one shared memoMap.
  const prodLayer = Layer.mergeAll(Snapshot.defaultLayer, SessionStatus.defaultLayer)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* Layer.buildWithMemoMap(prodLayer, memoMap, yield* Effect.scope)
        return yield* Effect.gen(function* () {
          const snapshot = yield* Snapshot.Service
          const status = yield* SessionStatus.Service
          yield* snapshot.track()
          yield* status.set(sid, { type: "busy" })
          cmds.length = 0
          yield* snapshot.cleanup()
          expect(cmds.some((cmd) => cmd.includes("gc"))).toBe(false)
          yield* status.set(sid, { type: "idle" })
          yield* snapshot.cleanup()
          expect(cmds.some((cmd) => cmd.includes("gc"))).toBe(true)
        }).pipe(provideInstance(tmp.path), Effect.provideContext(ctx))
      }),
    ),
  )
})
