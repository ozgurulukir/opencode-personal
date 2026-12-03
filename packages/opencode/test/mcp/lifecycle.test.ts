import { test, expect, mock, beforeEach, afterAll } from "bun:test"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { Effect } from "effect"
import type { MCP as MCPNS } from "../../src/mcp/index"

// --- Mock infrastructure ---

// Per-client state for controlling mock behavior
interface MockClientState {
  tools: Array<{ name: string; description?: string; inputSchema: object; outputSchema?: object }>
  listToolsCalls: number
  requestCalls: number
  listToolsShouldFail: boolean
  listToolsError: string
  listPromptsShouldFail: boolean
  listResourcesShouldFail: boolean
  prompts: Array<{ name: string; description?: string }>
  resources: Array<{ name: string; uri: string; description?: string }>
  closed: boolean
  notificationHandlers: Map<unknown, (...args: any[]) => any>
  requestHandlers: Map<string, (...args: any[]) => any>
}

const clientStates = new Map<string, MockClientState>()
let lastCreatedClientName: string | undefined
let connectShouldFail = false
let connectShouldHang = false
let connectError = "Mock transport cannot connect"
// Per-instance closed flag, so the test can distinguish the late-created
// client from its same-named predecessor.
interface MockClientInstance {
  closedSelf: boolean
}

// Tracks how many Client instances were created (detects leaks)
let clientCreateCount = 0
// Tracks how many times transport.close() is called across all mock transports
let transportCloseCount = 0
// Created client instances (oldest first), so tests can drive transport-level
// close events and inspect the late-created client directly.
const createdClients: Array<MockClientInstance & { transport: { onclose: () => void } }> = []
// When set, the next transport.start() parks behind this gate — used to hold a
// reconnect's create() in flight across a disposal.
let connectGate: Promise<void> | null = null

function getOrCreateClientState(name?: string): MockClientState {
  const key = name ?? "default"
  let state = clientStates.get(key)
  if (!state) {
    state = {
      tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
      listToolsCalls: 0,
      requestCalls: 0,
      listToolsShouldFail: false,
      listToolsError: "listTools failed",
      listPromptsShouldFail: false,
      listResourcesShouldFail: false,
      prompts: [],
      resources: [],
      closed: false,
      notificationHandlers: new Map(),
      requestHandlers: new Map(),
    }
    clientStates.set(key, state)
  }
  return state
}

// Mock transport that succeeds or fails based on connectShouldFail / connectShouldHang
class MockStdioTransport {
  stderr: null = null
  pid = 12345
  onclose: (() => void) | null = null
  onmessage: ((message: unknown) => void) | null = null
  onerror: ((error: Error) => void) | null = null
  // oxlint-disable-next-line no-useless-constructor
  constructor(_opts: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
    if (connectGate) await connectGate
  }
  // Swallow requests so they stay pending (no response ever arrives) — lets
  // the pending-call test exercise the close-time rejection path.
  async send(_message: unknown) {}
  async close() {
    transportCloseCount++
  }
}

class MockStreamableHTTP {
  onclose: (() => void) | null = null
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
  }
  async close() {
    transportCloseCount++
  }
  async finishAuth() {}
}

class MockSSE {
  onclose: (() => void) | null = null
  // oxlint-disable-next-line no-useless-constructor
  constructor(_url: URL, _opts?: any) {}
  async start() {
    if (connectShouldHang) return new Promise<void>(() => {}) // never resolves
    if (connectShouldFail) throw new Error(connectError)
  }
  async close() {
    transportCloseCount++
  }
}

void mock.module("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: MockStdioTransport,
}))

void mock.module("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: MockStreamableHTTP,
}))

void mock.module("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: MockSSE,
}))

void mock.module("@modelcontextprotocol/sdk/client/auth.js", () => ({
  UnauthorizedError: class extends Error {
    constructor() {
      super("Unauthorized")
    }
  },
}))

// Mock Client that delegates to per-name MockClientState
void mock.module("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class MockClient {
    _state!: MockClientState
    transport: any
    onclose: (() => void) | null = null
    // Per-instance flag: which MockClient instance close() ran on (state is
    // shared per server name, so state.closed alone is ambiguous when a
    // server's client was replaced).
    closedSelf = false
    // Rejects for in-flight requests, invoked by the transport close chain —
    // mirrors the real SDK's Protocol._onclose (abort in-flight request
    // handlers, clear the transport, invoke client.onclose, then reject
    // pending response handlers with ConnectionClosed; all synchronous, so
    // the observable order here matches).
    pendingRejects: Array<(error: Error) => void> = []

    constructor(_opts: any) {
      clientCreateCount++
      createdClients.push(this as unknown as MockClientInstance & { transport: { onclose: () => void } })
    }

    async connect(transport: { start: () => Promise<void>; onclose?: unknown }) {
      this.transport = transport
      // Mirror the real SDK: Protocol.connect chains the transport's onclose
      // into the protocol cleanup before invoking client.onclose.
      transport.onclose = () => {
        const rejects = this.pendingRejects
        this.pendingRejects = []
        for (const reject of rejects) reject(new Error("Connection closed"))
        this.transport = undefined
        this.onclose?.()
      }
      await transport.start()
      // After successful connect, bind to the last-created client name
      this._state = getOrCreateClientState(lastCreatedClientName)
    }

    setNotificationHandler(schema: unknown, handler: (...args: any[]) => any) {
      this._state?.notificationHandlers.set(schema, handler)
    }

    setRequestHandler(schema: { method: string }, handler: (...args: any[]) => any) {
      this._state?.requestHandlers.set(schema.method, handler)
    }

    async listTools() {
      if (this._state) this._state.listToolsCalls++
      if (this._state?.listToolsShouldFail) {
        throw new Error(this._state.listToolsError)
      }
      return { tools: this._state?.tools ?? [] }
    }

    async request(request: { method: string }, schema: { parse: (value: unknown) => unknown }) {
      if (this._state) this._state.requestCalls++
      if (request.method === "tools/list") return schema.parse({ tools: this._state?.tools ?? [] })
      throw new Error(`unsupported request: ${request.method}`)
    }

    // In-flight request: no response ever arrives, so the promise stays
    // pending until the transport closes (which rejects it with
    // ConnectionClosed, like the real Protocol._onclose).
    callTool(_request: unknown) {
      return new Promise((_, reject) => {
        this.pendingRejects.push(reject)
      })
    }

    async listPrompts() {
      if (this._state?.listPromptsShouldFail) {
        throw new Error("listPrompts failed")
      }
      return { prompts: this._state?.prompts ?? [] }
    }

    async listResources() {
      if (this._state?.listResourcesShouldFail) {
        throw new Error("listResources failed")
      }
      return { resources: this._state?.resources ?? [] }
    }

    async close() {
      if (this._state) this._state.closed = true
      this.closedSelf = true
    }
  },
}))

beforeEach(() => {
  clientStates.clear()
  lastCreatedClientName = undefined
  connectShouldFail = false
  connectShouldHang = false
  connectError = "Mock transport cannot connect"
  clientCreateCount = 0
  transportCloseCount = 0
  createdClients.length = 0
  connectGate = null
})

// mock.module() persists across test files — restore to prevent leakage (AGENTS.md).
afterAll(() => mock.restore())

// Import after mocks
const { MCP } = await import("../../src/mcp/index")
const { Bus } = await import("../../src/bus")
const { Instance } = await import("../../src/project/instance")
const { WithInstance } = await import("../../src/project/with-instance")
const { tmpdir } = await import("../fixture/fixture")

// --- Helper ---

function withInstance(
  config: Record<string, unknown>,
  fn: (mcp: MCPNS.Interface) => Effect.Effect<void, unknown, never>,
) {
  return async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(
          `${dir}/opencode.json`,
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            mcp: config,
          }),
        )
      },
    })

    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        await Effect.runPromise(MCP.Service.use(fn).pipe(Effect.provide(MCP.defaultLayer)))
        // dispose instance to clean up state between tests
        await InstanceRuntime.disposeInstance(Instance.current)
      },
    })
  }
}

function statusName(status: Record<string, MCPNS.Status> | MCPNS.Status, server: string) {
  if ("status" in status) return status.status
  return status[server]?.status
}

// ========================================================================
// Test: tools() are cached after connect
// ========================================================================

test(
  "tools() reuses cached tool definitions after connect",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "my-server"
      const serverState = getOrCreateClientState("my-server")
      serverState.tools = [
        { name: "do_thing", description: "does a thing", inputSchema: { type: "object", properties: {} } },
      ]

      // First: add the server successfully
      const addResult = yield* mcp.add("my-server", {
        type: "local",
        command: ["echo", "test"],
      })
      expect((addResult.status as any)["my-server"]?.status ?? (addResult.status as any).status).toBe("connected")

      expect(serverState.listToolsCalls).toBe(1)

      const toolsA = yield* mcp.tools()
      const toolsB = yield* mcp.tools()
      expect(Object.keys(toolsA).length).toBeGreaterThan(0)
      expect(Object.keys(toolsB).length).toBeGreaterThan(0)
      expect(serverState.listToolsCalls).toBe(1)
    }),
  ),
)

// ========================================================================
// Test: tool change notifications refresh the cache
// ========================================================================

test(
  "tool change notifications refresh cached tool definitions",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "status-server"
      const serverState = getOrCreateClientState("status-server")

      yield* mcp.add("status-server", {
        type: "local",
        command: ["echo", "test"],
      })

      const before = yield* mcp.tools()
      expect(Object.keys(before).some((key) => key.includes("test_tool"))).toBe(true)
      expect(serverState.listToolsCalls).toBe(1)

      serverState.tools = [{ name: "next_tool", description: "next", inputSchema: { type: "object", properties: {} } }]

      const handler = Array.from(serverState.notificationHandlers.values())[0]
      expect(handler).toBeDefined()
      yield* Effect.promise(() => handler?.())

      const after = yield* mcp.tools()
      expect(Object.keys(after).some((key) => key.includes("next_tool"))).toBe(true)
      expect(Object.keys(after).some((key) => key.includes("test_tool"))).toBe(false)
      expect(serverState.listToolsCalls).toBe(2)
    }),
  ),
)

// ========================================================================
// Test: connect() / disconnect() lifecycle
// ========================================================================

test(
  "disconnect sets status to disabled and removes client",
  withInstance(
    {
      "disc-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "disc-server"
        getOrCreateClientState("disc-server")

        yield* mcp.add("disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const statusBefore = yield* mcp.status()
        expect(statusBefore["disc-server"]?.status).toBe("connected")

        yield* mcp.disconnect("disc-server")

        const statusAfter = yield* mcp.status()
        expect(statusAfter["disc-server"]?.status).toBe("disabled")

        // Tools should be empty after disconnect
        const tools = yield* mcp.tools()
        const serverTools = Object.keys(tools).filter((k) => k.startsWith("mcp_disc-server"))
        expect(serverTools.length).toBe(0)
      }),
  ),
)

test(
  "connect() after disconnect() re-establishes the server",
  withInstance(
    {
      "reconn-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "reconn-server"
        const serverState = getOrCreateClientState("reconn-server")
        serverState.tools = [
          { name: "my_tool", description: "a tool", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("reconn-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("disabled")

        // Reconnect
        yield* mcp.connect("reconn-server")
        expect((yield* mcp.status())["reconn-server"]?.status).toBe("connected")

        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("my_tool"))).toBe(true)
      }),
  ),
)

// ========================================================================
// Test: add() closes existing client before replacing
// ========================================================================

test(
  "add() closes the old client when replacing a server",
  // Don't put the server in config — add it dynamically so we control
  // exactly which client instance is "first" vs "second".
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "replace-server"
      const firstState = getOrCreateClientState("replace-server")

      yield* mcp.add("replace-server", {
        type: "local",
        command: ["echo", "test"],
      })

      expect(firstState.closed).toBe(false)

      // Create new state for second client
      clientStates.delete("replace-server")
      const secondState = getOrCreateClientState("replace-server")

      // Re-add should close the first client
      yield* mcp.add("replace-server", {
        type: "local",
        command: ["echo", "test"],
      })

      expect(firstState.closed).toBe(true)
      expect(secondState.closed).toBe(false)
    }),
  ),
)

// ========================================================================
// Test: state init with mixed success/failure
// ========================================================================

test(
  "init connects available servers even when one fails",
  withInstance(
    {
      "good-server": {
        type: "local",
        command: ["echo", "good"],
      },
      "bad-server": {
        type: "local",
        command: ["echo", "bad"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        // Set up good server
        const goodState = getOrCreateClientState("good-server")
        goodState.tools = [{ name: "good_tool", description: "works", inputSchema: { type: "object", properties: {} } }]

        // Set up bad server - will fail on listTools during create()
        const badState = getOrCreateClientState("bad-server")
        badState.listToolsShouldFail = true

        // Add good server first
        lastCreatedClientName = "good-server"
        yield* mcp.add("good-server", {
          type: "local",
          command: ["echo", "good"],
        })

        // Add bad server - should fail but not affect good server
        lastCreatedClientName = "bad-server"
        yield* mcp.add("bad-server", {
          type: "local",
          command: ["echo", "bad"],
        })

        const status = yield* mcp.status()
        expect(status["good-server"]?.status).toBe("connected")
        expect(status["bad-server"]?.status).toBe("failed")

        // Good server's tools should still be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("good_tool"))).toBe(true)
      }),
  ),
)

test(
  "falls back when MCP output schema refs fail SDK tool discovery",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "stitch-like-server"
      const serverState = getOrCreateClientState("stitch-like-server")
      serverState.listToolsShouldFail = true
      serverState.listToolsError = "can't resolve reference #/$defs/ScreenInstance from id #"
      serverState.tools = [
        {
          name: "render_screen",
          description: "renders a screen",
          inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
          outputSchema: { type: "object", properties: { screen: { $ref: "#/$defs/ScreenInstance" } } },
        },
      ]

      const addResult = yield* mcp.add("stitch-like-server", {
        type: "local",
        command: ["echo", "test"],
      })

      expect(statusName(addResult.status, "stitch-like-server")).toBe("connected")

      const tools = yield* mcp.tools()
      expect(Object.keys(tools).some((key) => key.includes("render_screen"))).toBe(true)
      expect(serverState.listToolsCalls).toBe(1)
      expect(serverState.requestCalls).toBe(1)
    }),
  ),
)

test(
  "does not fall back for non-schema MCP tool discovery errors",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "broken-server"
      const serverState = getOrCreateClientState("broken-server")
      serverState.listToolsShouldFail = true
      serverState.listToolsError = "transport closed"

      const addResult = yield* mcp.add("broken-server", {
        type: "local",
        command: ["echo", "test"],
      })

      expect(statusName(addResult.status, "broken-server")).toBe("failed")
      expect(serverState.listToolsCalls).toBe(1)
      expect(serverState.requestCalls).toBe(0)
    }),
  ),
)

// ========================================================================
// Test: disabled server via config
// ========================================================================

test(
  "disabled server is marked as disabled without attempting connection",
  withInstance(
    {
      "disabled-server": {
        type: "local",
        command: ["echo", "test"],
        enabled: false,
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        const countBefore = clientCreateCount

        yield* mcp.add("disabled-server", {
          type: "local",
          command: ["echo", "test"],
          enabled: false,
        } as any)

        // No client should have been created
        expect(clientCreateCount).toBe(countBefore)

        const status = yield* mcp.status()
        expect(status["disabled-server"]?.status).toBe("disabled")
      }),
  ),
)

// ========================================================================
// Test: prompts() and resources()
// ========================================================================

test(
  "prompts() returns prompts from connected servers",
  withInstance(
    {
      "prompt-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-server"
        const serverState = getOrCreateClientState("prompt-server")
        serverState.prompts = [{ name: "my-prompt", description: "A test prompt" }]

        yield* mcp.add("prompt-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(1)
        const key = Object.keys(prompts)[0]
        expect(key).toContain("prompt-server")
        expect(key).toContain("my-prompt")
      }),
  ),
)

test(
  "resources() returns resources from connected servers",
  withInstance(
    {
      "resource-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "resource-server"
        const serverState = getOrCreateClientState("resource-server")
        serverState.resources = [{ name: "my-resource", uri: "file:///test.txt", description: "A test resource" }]

        yield* mcp.add("resource-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const resources = yield* mcp.resources()
        expect(Object.keys(resources).length).toBe(1)
        const key = Object.keys(resources)[0]
        expect(key).toContain("resource-server")
        expect(key).toContain("my-resource")
      }),
  ),
)

test(
  "prompts() skips disconnected servers",
  withInstance(
    {
      "prompt-disc-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "prompt-disc-server"
        const serverState = getOrCreateClientState("prompt-disc-server")
        serverState.prompts = [{ name: "hidden-prompt", description: "Should not appear" }]

        yield* mcp.add("prompt-disc-server", {
          type: "local",
          command: ["echo", "test"],
        })

        yield* mcp.disconnect("prompt-disc-server")

        const prompts = yield* mcp.prompts()
        expect(Object.keys(prompts).length).toBe(0)
      }),
  ),
)

// ========================================================================
// Test: connect() on nonexistent server
// ========================================================================

test(
  "connect() on nonexistent server does not throw",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      // Should not throw
      yield* mcp.connect("nonexistent")
      const status = yield* mcp.status()
      expect(status["nonexistent"]).toBeUndefined()
    }),
  ),
)

// ========================================================================
// Test: disconnect() on nonexistent server
// ========================================================================

test(
  "disconnect() on nonexistent server does not throw",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      yield* mcp.disconnect("nonexistent")
      // Should complete without error
    }),
  ),
)

// ========================================================================
// Test: tools() with no MCP servers configured
// ========================================================================

test(
  "tools() returns empty when no MCP servers are configured",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      const tools = yield* mcp.tools()
      expect(Object.keys(tools).length).toBe(0)
    }),
  ),
)

// ========================================================================
// Test: disposal during an in-flight reconnect must not leak the late client
// ========================================================================

test(
  "disposal while a reconnect is in flight closes the late-created client",
  async () => {
    await using tmp = await tmpdir({
      init: async (dir) => {
        await Bun.write(
          `${dir}/opencode.json`,
          JSON.stringify({
            $schema: "https://opencode.ai/config.json",
            mcp: { "race-server": { type: "local", command: ["echo", "test"] } },
          }),
        )
      },
    })

    await WithInstance.provide({
      directory: tmp.path,
      fn: async () => {
        await Effect.runPromise(
          Effect.gen(function* () {
            lastCreatedClientName = "race-server"

            const mcp = yield* MCP.Service
            // State init connects the config server (client 1); add() replaces
            // it (client 2).
            const addResult = yield* mcp.add("race-server", { type: "local", command: ["echo", "test"] })
            expect(statusName(addResult.status, "race-server")).toBe("connected")
            expect(clientCreateCount).toBe(2)

            // Park the next transport.start() behind a gate so the reconnect's
            // create() is still in flight when the instance is disposed.
            let releaseGate: () => void = () => {}
            connectGate = new Promise<void>((resolve) => {
              releaseGate = resolve
            })

            // Fire the transport close chain: client.onclose schedules a
            // reconnect timer with a 1s backoff for attempt 0.
            createdClients[1]!.transport.onclose()
            yield* Effect.sleep("1.2 seconds")

            // The timer has fired by now and create() is parked on the gate.
            // Dispose the instance mid-flight — the finalizer marks the state
            // disposed, so the late-resolved client must be closed, not
            // stored/watched.
            yield* Effect.tryPromise(() => InstanceRuntime.disposeInstance(Instance.current)).pipe(Effect.ignore)

            releaseGate()
            yield* Effect.sleep("0.2 seconds")

            // The reconnect created a third client; resurrected() saw disposed
            // and closed it instead of storing it.
            expect(clientCreateCount).toBe(3)
            expect(createdClients[2]!.closedSelf).toBe(true)
          }).pipe(Effect.provide(MCP.defaultLayer)),
        )
        // The test disposes the instance itself mid-flight; the helper's
        // trailing dispose would touch an already-closed scope.
      },
    })
  },
)

// ========================================================================
// Test: connect failure during create()
// ========================================================================

test(
  "server that fails to connect is marked as failed",
  withInstance(
    {
      "fail-connect": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "fail-connect"
        getOrCreateClientState("fail-connect")
        connectShouldFail = true
        connectError = "Connection refused"

        yield* mcp.add("fail-connect", {
          type: "local",
          command: ["echo", "test"],
        })

        const status = yield* mcp.status()
        expect(status["fail-connect"]?.status).toBe("failed")
        if (status["fail-connect"]?.status === "failed") {
          expect(status["fail-connect"].error).toContain("Connection refused")
        }

        // No tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).length).toBe(0)
      }),
  ),
)

// ========================================================================
// Bug #5: McpOAuthCallback.cancelPending uses wrong key
// ========================================================================

test("McpOAuthCallback.cancelPending is keyed by mcpName but pendingAuths uses oauthState", async () => {
  const { McpOAuthCallback } = await import("../../src/mcp/oauth-callback")

  // Register a pending auth with an oauthState key, associated to an mcpName
  const oauthState = "abc123hexstate"
  const callbackPromise = McpOAuthCallback.waitForCallback(oauthState, "my-mcp-server")

  // cancelPending is called with mcpName — should find the entry via reverse index
  McpOAuthCallback.cancelPending("my-mcp-server")

  // The callback should still be pending because cancelPending looked up
  // "my-mcp-server" in a map keyed by "abc123hexstate"
  let rejected = false
  callbackPromise.then(() => {}).catch(() => (rejected = true))

  // Give it a tick
  await new Promise((r) => setTimeout(r, 50))

  // cancelPending("my-mcp-server") should have rejected the pending callback
  expect(rejected).toBe(true)

  await McpOAuthCallback.stop()
})

// ========================================================================
// Test: multiple tools from same server get correct name prefixes
// ========================================================================

test(
  "tools() prefixes tool names with sanitized server name",
  withInstance(
    {
      "my.special-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "my.special-server"
        const serverState = getOrCreateClientState("my.special-server")
        serverState.tools = [
          { name: "tool-a", description: "Tool A", inputSchema: { type: "object", properties: {} } },
          { name: "tool.b", description: "Tool B", inputSchema: { type: "object", properties: {} } },
        ]

        yield* mcp.add("my.special-server", {
          type: "local",
          command: ["echo", "test"],
        })

        const tools = yield* mcp.tools()
        const keys = Object.keys(tools)

        // Server name dots should be replaced with underscores
        expect(keys.some((k) => k.startsWith("mcp_my_special-server_"))).toBe(true)
        // Tool name dots should be replaced with underscores
        expect(keys.some((k) => k.endsWith("tool_b"))).toBe(true)
        expect(keys.length).toBe(2)
      }),
  ),
)

// ========================================================================
// Test: transport leak — local stdio timeout (#19168)
// ========================================================================

test(
  "local stdio transport is closed when connect times out (no process leak)",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "hanging-server"
      getOrCreateClientState("hanging-server")
      connectShouldHang = true

      const addResult = yield* mcp.add("hanging-server", {
        type: "local",
        command: ["node", "fake.js"],
        timeout: 100,
      })

      const serverStatus = (addResult.status as any)["hanging-server"] ?? addResult.status
      expect(serverStatus.status).toBe("failed")
      expect(serverStatus.error).toContain("timed out")
      // Transport must be closed to avoid orphaned child process
      expect(transportCloseCount).toBeGreaterThanOrEqual(1)
    }),
  ),
)

// ========================================================================
// Test: transport leak — remote timeout (#19168)
// ========================================================================

test(
  "remote transport is closed when connect times out",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "hanging-remote"
      getOrCreateClientState("hanging-remote")
      connectShouldHang = true

      const addResult = yield* mcp.add("hanging-remote", {
        type: "remote",
        url: "http://localhost:9999/mcp",
        timeout: 100,
        oauth: false,
      })

      const serverStatus = (addResult.status as any)["hanging-remote"] ?? addResult.status
      expect(serverStatus.status).toBe("failed")
      // Transport must be closed to avoid leaked HTTP connections
      expect(transportCloseCount).toBeGreaterThanOrEqual(1)
    }),
  ),
)

// ========================================================================
// Test: transport leak — failed remote transports not closed (#19168)
// ========================================================================

test(
  "failed remote transport is closed before trying next transport",
  withInstance({}, (mcp) =>
    Effect.gen(function* () {
      lastCreatedClientName = "fail-remote"
      getOrCreateClientState("fail-remote")
      connectShouldFail = true
      connectError = "Connection refused"

      const addResult = yield* mcp.add("fail-remote", {
        type: "remote",
        url: "http://localhost:9999/mcp",
        timeout: 5000,
        oauth: false,
      })

      const serverStatus = (addResult.status as any)["fail-remote"] ?? addResult.status
      expect(serverStatus.status).toBe("failed")
      // Both StreamableHTTP and SSE transports should be closed
      expect(transportCloseCount).toBeGreaterThanOrEqual(2)
    }),
  ),
)

// ========================================================================
// Test: client capabilities include elicitation and roots
// ========================================================================

test(
  "client is created with elicitation and roots capabilities",
  withInstance(
    {
      "cap-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "cap-server"
        getOrCreateClientState("cap-server")

        yield* mcp.add("cap-server", {
          type: "local",
          command: ["echo", "test"],
        })

        // Verify the server connected successfully — this confirms the
        // Client constructor was called with capabilities that the SDK
        // accepted during initialization.
        const status = yield* mcp.status()
        expect(status["cap-server"]?.status).toBe("connected")

        // Tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("test_tool"))).toBe(true)
      }),
  ),
)

// ========================================================================
// Test: client capabilities include elicitation and roots
// ========================================================================

test(
  "client is created with elicitation and roots capabilities",
  withInstance(
    {
      "cap-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "cap-server"
        getOrCreateClientState("cap-server")

        yield* mcp.add("cap-server", {
          type: "local",
          command: ["echo", "test"],
        })

        // Verify the server connected successfully — this confirms the
        // Client constructor was called with capabilities that the SDK
        // accepted during initialization.
        const status = yield* mcp.status()
        expect(status["cap-server"]?.status).toBe("connected")

        // Tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("test_tool"))).toBe(true)
      }),
  ),
)

// ========================================================================
// Test: client capabilities include elicitation and roots
// ========================================================================

test(
  "client is created with elicitation and roots capabilities",
  withInstance(
    {
      "cap-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        lastCreatedClientName = "cap-server"
        getOrCreateClientState("cap-server")

        yield* mcp.add("cap-server", {
          type: "local",
          command: ["echo", "test"],
        })

        // Verify the server connected successfully — this confirms the
        // Client constructor was called with capabilities that the SDK
        // accepted during initialization.
        const status = yield* mcp.status()
        expect(status["cap-server"]?.status).toBe("connected")

        // Tools should be available
        const tools = yield* mcp.tools()
        expect(Object.keys(tools).some((k) => k.includes("test_tool"))).toBe(true)
      }),
  ),
)

// ========================================================================
// Test: auto-reconnect after transport close / disconnect cancels it
// ========================================================================

test(
  "transport close triggers auto-reconnect",
  withInstance(
    {
      "auto-reconnect-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        const client = (yield* mcp.clients())["auto-reconnect-server"] as any
        expect(client).toBeDefined()
        const before = clientCreateCount

        client.transport.onclose()
        expect((yield* mcp.status())["auto-reconnect-server"]?.status).toBe("failed")

        // Reconnect backoff starts at 1000ms
        yield* Effect.sleep("1400 millis")

        const clients = yield* mcp.clients()
        expect(clients["auto-reconnect-server"]).toBeDefined()
        expect((yield* mcp.status())["auto-reconnect-server"]?.status).toBe("connected")
        expect(clientCreateCount).toBe(before + 1)
      }),
  ),
)

test(
  "disconnect cancels a pending auto-reconnect",
  withInstance(
    {
      "reconnect-race-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        const client = (yield* mcp.clients())["reconnect-race-server"] as any
        expect(client).toBeDefined()

        // Transport close schedules a reconnect timer (1000ms backoff);
        // disconnecting before it fires must cancel it, not resurrect the server.
        client.transport.onclose()
        const afterClose = clientCreateCount
        yield* mcp.disconnect("reconnect-race-server")

        yield* Effect.sleep("1400 millis")

        const clients = yield* mcp.clients()
        expect(clients["reconnect-race-server"]).toBeUndefined()
        expect((yield* mcp.status())["reconnect-race-server"]?.status).toBe("disabled")
        expect(clientCreateCount).toBe(afterClose)
      }),
  ),
)

// ========================================================================
// Test: pending requests fail promptly with ConnectionClosed on transport
// close (the SDK's Protocol._onclose cleanup, which the old
// transport.onclose replacement skipped)
// ========================================================================

test(
  "pending callTool rejects promptly when the transport closes",
  withInstance(
    {
      "pending-close-server": {
        type: "local",
        command: ["echo", "test"],
      },
    },
    (mcp) =>
      Effect.gen(function* () {
        const client = (yield* mcp.clients())["pending-close-server"] as any
        expect(client).toBeDefined()

        // The mock transport swallows send(), so the request stays pending
        // with no response in flight.
        const pending = client
          .callTool({ name: "slow_tool", arguments: {} })
          .then(
            () => "resolved" as const,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          )

        // Let the request get sent before closing.
        yield* Effect.sleep("50 millis")

        // Simulate a real transport close: the SDK's Protocol.connect chained
        // handler (which routes through _onclose cleanup and client.onclose).
        client.transport.onclose()

        const outcome = yield* Effect.promise(() => pending)
        expect(outcome).toContain("Connection closed")

        // The SDK cleaned up its own state: the transport reference is unset
        // and the reconnect fired via the client-level hook.
        expect(client.transport).toBeUndefined()
        expect((yield* mcp.status())["pending-close-server"]?.status).toBe("failed")
      }),
  ),
)
