/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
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
import { DialogSelect } from "../../../../src/cli/cmd/tui/ui/dialog-select"
import { ToastProvider } from "../../../../src/cli/cmd/tui/ui/toast"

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

async function mountDialogSelect(current: { providerID: string; modelID: string } | undefined) {
  const previous = Global.Path.state
  const tmp = await tmpdir()
  Global.Path.state = tmp.path
  await Bun.write(`${tmp.path}/kv.json`, "{}")

  // The keymap is bound to a renderer, so capture one from a probe render,
  // build the keymap from it, then render the dialog under test.
  let renderer!: ReturnType<typeof useRenderer>
  const probe = await testRender(() => {
    renderer = useRenderer()
    return <box />
  })
  const keymap = createDefaultOpenTuiKeymap(renderer)
  await probe.dispose()

  const app = await testRender(
    () => (
      <OpencodeKeymapProvider keymap={keymap}>
        <KVProvider>
          <ToastProvider>
            <TuiConfigProvider config={tuiConfig()}>
              <ThemeProvider mode="dark">
                <DialogProvider>
                  <DialogSelect
                    title="Select model"
                    options={[
                      { title: "Model A", value: { providerID: "opencode", modelID: "model-a" } },
                      { title: "Model B", value: { providerID: "opencode", modelID: "model-b" } },
                    ]}
                    current={current}
                  />
                </DialogProvider>
              </ThemeProvider>
            </TuiConfigProvider>
          </ToastProvider>
        </KVProvider>
      </OpencodeKeymapProvider>
    ),
    { width: 80, height: 24 },
  )

  return {
    app,
    async frame() {
      const deadline = Date.now() + 5000
      let text = ""
      while (Date.now() < deadline) {
        await app.renderOnce()
        text = app.captureCharFrame()
        if (text.includes("Model B")) return text
        await Bun.sleep(10)
      }
      return text
    },
    async dispose() {
      await app.dispose()
      Global.Path.state = previous
      await tmp[Symbol.asyncDispose]()
    },
  }
}

describe("dialog-select", () => {
  test("mounts with an object current value and marks that option current", async () => {
    const mounted = await mountDialogSelect({ providerID: "opencode", modelID: "model-b" })
    try {
      const frame = await mounted.frame()
      expect(frame).toContain("Model A")
      expect(frame).toContain("Model B")
      expect(frame).toContain("●")
    } finally {
      await mounted.dispose()
    }
  })

  test("mounts without a current value", async () => {
    const mounted = await mountDialogSelect(undefined)
    try {
      const frame = await mounted.frame()
      expect(frame).toContain("Model A")
      expect(frame).toContain("Model B")
      expect(frame).not.toContain("●")
    } finally {
      await mounted.dispose()
    }
  })
})
