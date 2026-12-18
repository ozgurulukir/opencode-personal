/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { ArgsProvider } from "../../../../src/cli/cmd/tui/context/args"
import { ExitProvider } from "../../../../src/cli/cmd/tui/context/exit"
import { KVProvider, useKV } from "../../../../src/cli/cmd/tui/context/kv"
import { ProjectProvider } from "../../../../src/cli/cmd/tui/context/project"
import { SDKProvider, type EventSource } from "../../../../src/cli/cmd/tui/context/sdk"
import type { GlobalEvent } from "@opencode-ai/sdk/v2"
import { SyncProvider, useSync } from "../../../../src/cli/cmd/tui/context/sync"

export const worktree = "/tmp/opencode"
export const directory = `${worktree}/packages/opencode`

export async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

export function json(data: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  })
}

export function eventSource(): EventSource {
  return { subscribe: async () => () => {} }
}

// Controllable event source: captures the subscribed handler so tests can push
// GlobalEvents through the sync store (handles batching + directory filtering).
export function controllableEventSource() {
  let handler: ((event: GlobalEvent) => void) | undefined
  const source: EventSource = {
    subscribe: async (h) => {
      handler = h
      return () => {
        handler = undefined
      }
    },
  }
  return {
    source,
    dispatch(event: Partial<GlobalEvent> & { payload: GlobalEvent["payload"] }) {
      if (!handler) throw new Error("eventSource not subscribed yet")
      handler({
        directory: directory,
        ...event,
      } as GlobalEvent)
    },
  }
}

type FetchHandler = (url: URL) => Response | Promise<Response> | undefined

export function createFetch(override?: FetchHandler, cwd = directory) {
  const session = [] as URL[]
  const fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === "/session" || url.pathname === "/api/session") session.push(url)

    const overridden = await override?.(url)
    if (overridden) return overridden

    // v2 session sub-resources (exact /api/session list is handled below)
    if (url.pathname.startsWith("/api/session/")) {
      if (url.pathname.endsWith("/todo") || url.pathname.endsWith("/diff")) return json([])
      if (url.pathname.endsWith("/messages")) return json({ items: [] })
      return json({})
    }

    switch (url.pathname) {
      case "/agent":
      case "/command":
      case "/experimental/workspace":
      case "/experimental/workspace/status":
      case "/formatter":
      case "/lsp":
        return json([])
      case "/config":
      case "/experimental/resource":
      case "/mcp":
      case "/provider/auth":
      case "/session/status":
      case "/api/session/status":
        return json({})
      case "/config/providers":
        return json({ providers: {}, default: {} })
      case "/experimental/console":
        return json({ consoleManagedProviders: [], switchableOrgCount: 0 })
      case "/path":
        return json({ home: "", state: "", config: "", worktree, directory: cwd })
      case "/project/current":
        return json({ id: "proj_test" })
      case "/provider":
        return json({ all: [], default: {}, connected: [] })
      case "/session":
        return json([])
      case "/api/session":
        return json({ items: [] })
      case "/vcs":
        return json({ branch: "main" })
    }

    throw new Error(`unexpected request: ${url.pathname}`)
  }) as typeof globalThis.fetch

  return { fetch, session }
}

type Ctx = { kv: ReturnType<typeof useKV>; sync: ReturnType<typeof useSync> }

export async function mount(override?: FetchHandler, events?: EventSource, cwd = directory) {
  const calls = createFetch(override, cwd)
  let sync!: ReturnType<typeof useSync>
  let kv!: ReturnType<typeof useKV>
  let done!: () => void
  const ready = new Promise<void>((resolve) => {
    done = resolve
  })

  function Probe() {
    const ctx: Ctx = { kv: useKV(), sync: useSync() }
    onMount(() => {
      sync = ctx.sync
      kv = ctx.kv
      done()
    })
    return <box />
  }

  const app = await testRender(() => (
    <ArgsProvider>
      <ExitProvider>
        <KVProvider>
          <SDKProvider url="http://test" directory={cwd} fetch={calls.fetch} events={events ?? eventSource()}>
            <ProjectProvider>
              <SyncProvider>
                <Probe />
              </SyncProvider>
            </ProjectProvider>
          </SDKProvider>
        </KVProvider>
      </ExitProvider>
    </ArgsProvider>
  ))

  await ready
  await wait(() => sync.status === "complete")
  return { app, kv, sync, session: calls.session }
}
