/** @jsxImportSource @opentui/solid */
import { describe, expect, spyOn, test } from "bun:test"
import { InputRenderable, TextAttributes, type Renderable } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { createBindingLookup } from "@opentui/keymap/extras"
import { Global } from "@opencode-ai/core/global"
import { tmpdir } from "../../../fixture/fixture"
import { TuiConfig } from "../../../../src/cli/cmd/tui/config/tui"
import { TuiKeybind } from "../../../../src/cli/cmd/tui/config/keybind"
import { KVProvider } from "../../../../src/cli/cmd/tui/context/kv"
import { ThemeProvider } from "../../../../src/cli/cmd/tui/context/theme"
import { TuiConfigProvider } from "../../../../src/cli/cmd/tui/context/tui-config"
import { OpencodeKeymapProvider } from "../../../../src/cli/cmd/tui/keymap"
import { DialogProvider } from "../../../../src/cli/cmd/tui/ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../../../../src/cli/cmd/tui/ui/dialog-select"
import { ToastProvider } from "../../../../src/cli/cmd/tui/ui/toast"

type TestSetup = Awaited<ReturnType<typeof testRender>>

function tuiConfig(): TuiConfig.Resolved {
  const info = TuiConfig.Info.parse({})
  return {
    ...info,
    keybinds: createBindingLookup(TuiKeybind.toBindingConfig(TuiKeybind.Keybinds.parse({})), {
      commandMap: TuiKeybind.CommandMap,
      bindingDefaults: TuiKeybind.bindingDefaults(),
    }),
    leader_timeout: info.leader_timeout ?? 2000,
  }
}

function lineFor(frame: string, title: string) {
  const line = frame.split("\n").find((row) => row.includes(title))
  if (!line) throw new Error(`Option "${title}" not found in frame`)
  return line
}

function titleSpan(setup: TestSetup, title: string) {
  const span = setup
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes(title))
  if (!span) throw new Error(`Option "${title}" not found in captured spans`)
  return span
}

function findInput(root: Renderable): InputRenderable | undefined {
  if (root instanceof InputRenderable) return root
  for (const child of root.getChildren()) {
    const found = findInput(child)
    if (found) return found
  }
  return undefined
}

async function mountDialogSelect<T>(
  options: DialogSelectOption<T>[],
  current?: T,
  onMove?: (option: DialogSelectOption<T>) => void,
) {
  const previous = Global.Path.state
  const tmp = await tmpdir()
  Global.Path.state = tmp.path
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  const renderers: ReturnType<typeof useRenderer>[] = []
  let app: TestSetup | undefined
  let mounted = false
  const cleanup = async () => {
    try {
      if (app) await app.dispose().catch(() => undefined)
      for (const renderer of renderers) {
        if (!renderer.isDestroyed) {
          renderer.destroy()
          await renderer.closed.catch(() => undefined)
        }
      }
    } finally {
      Global.Path.state = previous
      await tmp[Symbol.asyncDispose]()
    }
  }

  try {
    // The keymap is bound to a renderer, so capture one from a probe render,
    // build the keymap from it, then render the dialog under test.
    let renderer!: ReturnType<typeof useRenderer>
    const probe = await testRender(() => {
      renderer = useRenderer()
      renderers.push(renderer)
      return <box />
    })
    const keymap = createDefaultOpenTuiKeymap(renderer)
    await probe.dispose()

    app = await testRender(
      () => {
        renderers.push(useRenderer())
        return (
          <OpencodeKeymapProvider keymap={keymap}>
            <KVProvider>
              <ToastProvider>
                <TuiConfigProvider config={tuiConfig()}>
                  <ThemeProvider mode="dark">
                    <DialogProvider>
                      <DialogSelect title="Select model" options={options} current={current} onMove={onMove} />
                    </DialogProvider>
                  </ThemeProvider>
                </TuiConfigProvider>
              </ToastProvider>
            </KVProvider>
          </OpencodeKeymapProvider>
        )
      },
      { width: 80, height: 24 },
    )

    const settled = app
    const waitFor = options[options.length - 1]?.title ?? ""
    mounted = true
    return {
      app: settled,
      async frame() {
        const deadline = Date.now() + 5000
        let text = ""
        while (Date.now() < deadline) {
          await settled.renderOnce()
          text = settled.captureCharFrame()
          if (text.includes(waitFor)) return text
          await Bun.sleep(10)
        }
        throw new Error(`Timed out after 5s waiting for "${waitFor}" in dialog frame:\n${text}`)
      },
      async dispose() {
        await cleanup()
      },
    }
  } finally {
    if (!mounted) await cleanup()
  }
}

const modelOptions: DialogSelectOption<{ providerID: string; modelID: string }>[] = [
  { title: "Model A", value: { providerID: "opencode", modelID: "model-a" } },
  { title: "Model B", value: { providerID: "opencode", modelID: "model-b" } },
]

describe("dialog-select", () => {
  test("mounts with an object current value and marks that option current", async () => {
    const mounted = await mountDialogSelect(modelOptions, { providerID: "opencode", modelID: "model-b" })
    try {
      const frame = await mounted.frame()
      expect(lineFor(frame, "Model B")).toContain("●")
      expect(lineFor(frame, "Model A")).not.toContain("●")
    } finally {
      await mounted.dispose()
    }
  })

  test("mounts without a current value", async () => {
    const mounted = await mountDialogSelect(modelOptions)
    try {
      const frame = await mounted.frame()
      expect(frame).toContain("Model A")
      expect(frame).toContain("Model B")
      expect(frame).not.toContain("●")
    } finally {
      await mounted.dispose()
    }
  })

  test("does not mark an option whose value is undefined when no current is passed", async () => {
    const options: DialogSelectOption<unknown>[] = [
      { title: "Model A", value: undefined },
      { title: "Model B", value: { providerID: "opencode", modelID: "model-b" } },
    ]
    const mounted = await mountDialogSelect(options)
    try {
      const frame = await mounted.frame()
      expect(frame).not.toContain("●")
    } finally {
      await mounted.dispose()
    }
  })

  test("marks and selects an option when current is a falsy defined value", async () => {
    const options: DialogSelectOption<string>[] = [
      { title: "Fallback", value: "fallback" },
      { title: "Empty", value: "" },
    ]
    const mounted = await mountDialogSelect(options, "")
    try {
      const frame = await mounted.frame()
      expect(lineFor(frame, "Empty")).toContain("●")
      expect(lineFor(frame, "Fallback")).not.toContain("●")
      expect(titleSpan(mounted.app, "Empty").attributes & TextAttributes.BOLD).toBeTruthy()
      expect(titleSpan(mounted.app, "Fallback").attributes & TextAttributes.BOLD).toBe(0)
    } finally {
      await mounted.dispose()
    }
  })

  test("cancels pending deferred timers on dispose", async () => {
    // DialogSelect schedules a 0ms deferred moveTo and a 1ms input focus timer.
    const setTimeoutSpy = spyOn(globalThis, "setTimeout")
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout")
    const pendingTimers = () => {
      const cleared = new Set<unknown>(clearTimeoutSpy.mock.calls.map(([handle]) => handle))
      return setTimeoutSpy.mock.calls
        .map(([, delay], index) => (delay === 0 || delay === 1 ? setTimeoutSpy.mock.results[index]?.value : undefined))
        .filter((handle) => handle !== undefined && !cleared.has(handle))
    }

    try {
      const moves: string[] = []
      const mounted = await mountDialogSelect(modelOptions, { providerID: "opencode", modelID: "model-b" }, (option) =>
        moves.push(option.title),
      )
      try {
        // Render frames so the initial deferred moveTo fires and exercises the positive path.
        const frame = await mounted.frame()
        expect(frame).toContain("Model B")
        expect(moves).toEqual(["Model B"])
        expect(pendingTimers().length).toBe(2)

        // Changing the filter queues another deferred moveTo right before disposal.
        const input = findInput(mounted.app.renderer.root)
        if (!(input instanceof InputRenderable)) throw new Error("Filter input not found in dialog frame")
        input.value = "Model A"
        expect(moves).toEqual(["Model B"])

        await mounted.dispose()
        expect(pendingTimers().length).toBe(0)
        await Bun.sleep(20)
        expect(moves).toEqual(["Model B"])
      } finally {
        await mounted.dispose()
      }
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })
})
