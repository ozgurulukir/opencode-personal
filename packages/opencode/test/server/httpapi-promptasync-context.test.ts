// Regression coverage for issue #26526's claim that promptAsync's
// Effect.forkIn loses the request's InstanceRef/WorkspaceRef. It does not —
// forkIn preserves Context.Reference values via standard fiber inheritance.
//
// The companion claim that the prompt handler "captures and provides"
// those services is true and load-bearing: the prompt work runs detached
// from the request fiber (its own runtime), so only the explicit
// Effect.provideService calls carry the context across.

import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Layer, Scope } from "effect"
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { mkdir } from "node:fs/promises"
import { registerAdapter } from "../../src/control-plane/adapters"
import type { WorkspaceAdapter } from "../../src/control-plane/types"
import { Workspace } from "../../src/control-plane/workspace"
import { InstanceRef, WorkspaceRef } from "../../src/effect/instance-ref"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceLayer } from "../../src/project/instance-layer"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { instanceRouterMiddleware } from "../../src/server/routes/instance/httpapi/middleware/instance-context"
import { workspaceRouterMiddleware } from "../../src/server/routes/instance/httpapi/middleware/workspace-routing"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const originalWorkspaces = Flag.OPENCODE_EXPERIMENTAL_WORKSPACES
    yield* Effect.promise(() => resetDatabase())
    Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = true
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        Flag.OPENCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
        await disposeAllInstances()
        await resetDatabase()
      }),
    )
  }),
)

const workspaceLayer = Workspace.defaultLayer.pipe(
  Layer.provide(InstanceStore.defaultLayer),
  Layer.provide(InstanceBootstrap.defaultLayer),
)

const it = testEffect(
  Layer.mergeAll(
    testStateLayer,
    NodeHttpServer.layerTest,
    NodeServices.layer,
    InstanceLayer.layer,
    Project.defaultLayer,
    workspaceLayer,
  ),
)

const instanceContextTestLayer = instanceRouterMiddleware
  .combine(workspaceRouterMiddleware)
  .layer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))

const localAdapter = (directory: string): WorkspaceAdapter => ({
  name: "Local Test",
  description: "Create a local test workspace",
  configure: (info) => ({ ...info, name: "local-test", directory }),
  create: async () => {
    await mkdir(directory, { recursive: true })
  },
  async remove() {},
  target: () => ({ type: "local" as const, directory }),
})

const setupWorkspace = (kind: string) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped({ git: true })
    yield* Project.use.fromDirectory(dir)
    const projectID = yield* Project.Service.use((svc) => svc.fromDirectory(dir).pipe(Effect.map((p) => p.project.id)))
    registerAdapter(projectID, kind, localAdapter(dir))
    const workspace = yield* Workspace.Service.use((svc) =>
      svc.create({ type: kind, branch: null, extra: null, projectID }),
    )
    return { dir, workspace }
  })

type Capture = { directory?: string; workspaceID?: string }

const captureInstance = Effect.gen(function* () {
  const instance = yield* InstanceRef
  const workspaceID = yield* WorkspaceRef
  return { directory: instance?.directory, workspaceID } satisfies Capture
})

describe("HttpApi handler context inheritance", () => {
  // Mirrors handlers/session.ts:281 promptAsync. The forked fiber inherits
  // the request's Context — including InstanceRef and WorkspaceRef provided
  // by InstanceContextMiddleware — without any explicit re-provide.
  it.live("Effect.forkIn preserves InstanceRef/WorkspaceRef across the fork", () =>
    Effect.gen(function* () {
      const { dir, workspace } = yield* setupWorkspace("local-fork")
      const capture = yield* Deferred.make<Capture>()

      yield* HttpRouter.add(
        "POST",
        "/fork-probe",
        Effect.gen(function* () {
          const scope = yield* Scope.Scope
          yield* Effect.gen(function* () {
            yield* Deferred.succeed(capture, yield* captureInstance)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          return HttpServerResponse.empty({ status: 204 })
        }),
      ).pipe(Layer.provide(instanceContextTestLayer), HttpRouter.serve, Layer.build)

      const response = yield* HttpClient.post(
        `/fork-probe?directory=${encodeURIComponent(dir)}&workspace=${encodeURIComponent(workspace.id)}`,
      )
      expect(response.status).toBe(204)

      const observed = yield* Deferred.await(capture).pipe(Effect.timeout("2 seconds"))
      expect(observed.directory).toBe(dir)
      expect(observed.workspaceID).toBe(workspace.id)
    }),
  )

  // Mirrors handlers/session.ts prompt: the handler reads InstanceRef/
  // WorkspaceRef in the request fiber and re-provides them to the prompt
  // Effect it runs — the work itself executes detached from the request
  // fiber (promptSvc.loop), so the provides are what carry the instance
  // context across. This test locks in that a detached runtime run does not
  // inherit the request context, and that the explicit provides restore it.
  // (The original Stream.fromEffect mirror is gone: prod streams a
  // precomputed Stream.make body, and β107 no longer runs Stream.fromEffect
  // bodies under HttpServerResponse.stream at all.)
  it.live("prompt Effect needs explicit provides — detached runs do not inherit request context", () =>
    Effect.gen(function* () {
      const { dir, workspace } = yield* setupWorkspace("local-stream")
      const withoutCapture = yield* Deferred.make<Capture>()
      const withCapture = yield* Deferred.make<Capture>()

      const captureWork = (target: Deferred.Deferred<Capture>) =>
        Effect.gen(function* () {
          // A detached fiber without the provides fails the InstanceRef /
          // WorkspaceRef lookup; swallow the defect and record "no context"
          // so the assertion below can tell the two variants apart.
          const captured = yield* captureInstance.pipe(
            Effect.catchCause(() => Effect.succeed({} satisfies Capture)),
          )
          yield* Deferred.succeed(target, captured)
        })

      // Run the work on a fresh runtime, the way the prompt loop does —
      // no request fiber context rides along.
      const runDetached = (work: Effect.Effect<void>) =>
        Effect.promise(() => Effect.runPromise(work).then(() => undefined, () => undefined))

      yield* HttpRouter.add(
        "POST",
        "/stream-probe",
        (request) =>
          Effect.gen(function* () {
            const provided = new URL(request.url, "http://localhost").searchParams.get("provided") === "1"
            if (!provided) {
              yield* runDetached(captureWork(withoutCapture))
            } else {
              const instance = yield* InstanceRef
              const workspaceID = yield* WorkspaceRef
              yield* runDetached(
                captureWork(withCapture).pipe(
                  Effect.provideService(InstanceRef, instance),
                  Effect.provideService(WorkspaceRef, workspaceID),
                ),
              )
            }
            return HttpServerResponse.empty({ status: 204 })
          }),
      ).pipe(Layer.provide(instanceContextTestLayer), HttpRouter.serve, Layer.build)

      const queryString = `directory=${encodeURIComponent(dir)}&workspace=${encodeURIComponent(workspace.id)}`
      const withoutResponse = yield* HttpClient.post(`/stream-probe?${queryString}`)
      expect(withoutResponse.status).toBe(204)
      const withResponse = yield* HttpClient.post(`/stream-probe?${queryString}&provided=1`)
      expect(withResponse.status).toBe(204)

      const without = yield* Deferred.await(withoutCapture).pipe(Effect.timeout("2 seconds"))
      expect(without.directory).toBeUndefined()
      expect(without.workspaceID).toBeUndefined()

      const withProvide = yield* Deferred.await(withCapture).pipe(Effect.timeout("2 seconds"))
      expect(withProvide.directory).toBe(dir)
      expect(withProvide.workspaceID).toBe(workspace.id)
    }),
  )
})





