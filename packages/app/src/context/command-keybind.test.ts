import { afterAll, describe, expect, test, mock } from "bun:test"
import { createRoot } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { dict as en } from "@/i18n/en"

let initCommand!: () => any
let catalogSeed: Record<string, any> = {}
const [settingsStore, setSettingsStore] = createStore({ keybinds: {} as Record<string, string> })

// Load the real modules under distinct specifiers so the mocks below preserve
// their other exports (Bun's mock.module leaks across test files).
const uiContextSpecifier = "@opencode-ai/ui/context?keybind-test-real"
const actualUiContext = await import(uiContextSpecifier)
const languageSpecifier = "@/context/language?keybind-test-real"
const actualLanguage = await import(languageSpecifier)
const settingsSpecifier = "@/context/settings?keybind-test-real"
const actualSettings = await import(settingsSpecifier)
const persistSpecifier = "@/utils/persist?keybind-test-real"
const actualPersist = await import(persistSpecifier)

void mock.module("@opencode-ai/ui/context", () => ({
  ...actualUiContext,
  createSimpleContext: (input: any) => {
    initCommand = input.init
    return { use: () => undefined, provider: () => undefined }
  },
}))
void mock.module("@opencode-ai/ui/context/dialog", () => ({
  DialogProvider: () => undefined,
  useDialog: () => ({ active: false }),
}))
void mock.module("@/context/language", () => ({
  ...actualLanguage,
  useLanguage: () => ({ t: (key: string) => en[key as keyof typeof en] ?? key }),
}))
void mock.module("@/context/settings", () => ({
  ...actualSettings,
  useSettings: () => ({
    keybinds: {
      get: (action: string) => settingsStore.keybinds[action],
      set: (action: string, keybind: string) => setSettingsStore("keybinds", action, keybind),
      resetAll: () => setSettingsStore("keybinds", reconcile({})),
    },
  }),
}))
void mock.module("@/utils/persist", () => ({
  ...actualPersist,
  persisted: (_target: unknown, store: [any, any]) => {
    const [state, setState] = store
    if (Object.keys(catalogSeed).length > 0) setState(catalogSeed)
    return [state, setState, null, () => true]
  },
}))

afterAll(() => {
  mock.restore()
})

// Cache-busting query ensures this module evaluates against the mocks above even
// when another test file imported the real command context earlier in the suite.
const commandSpecifier = "./command?keybind-test"
const { formatKeybind, matchKeybind, parseKeybind } = await import(commandSpecifier)

type CommandContext = ReturnType<typeof initCommand>

function mountCommand(options: any[]) {
  const command: CommandContext = createRoot(() => initCommand())
  createRoot(() => command.register(() => options))
  return command
}

describe("command keybind helpers", () => {
  test("parseKeybind handles aliases and multiple combos", () => {
    const keybinds = parseKeybind("control+option+k, mod+shift+comma")

    expect(keybinds).toHaveLength(2)
    expect(keybinds[0]).toEqual({
      key: "k",
      ctrl: true,
      meta: false,
      shift: false,
      alt: true,
    })
    expect(keybinds[1]?.shift).toBe(true)
    expect(keybinds[1]?.key).toBe("comma")
    expect(Boolean(keybinds[1]?.ctrl || keybinds[1]?.meta)).toBe(true)
  })

  test("parseKeybind treats none and empty as disabled", () => {
    expect(parseKeybind("none")).toEqual([])
    expect(parseKeybind("")).toEqual([])
  })

  test("matchKeybind normalizes punctuation keys", () => {
    const keybinds = parseKeybind("ctrl+comma, shift+plus, meta+space")

    expect(matchKeybind(keybinds, new KeyboardEvent("keydown", { key: ",", ctrlKey: true }))).toBe(true)
    expect(matchKeybind(keybinds, new KeyboardEvent("keydown", { key: "+", shiftKey: true }))).toBe(true)
    expect(matchKeybind(keybinds, new KeyboardEvent("keydown", { key: " ", metaKey: true }))).toBe(true)
    expect(matchKeybind(keybinds, new KeyboardEvent("keydown", { key: ",", ctrlKey: true, altKey: true }))).toBe(false)
  })

  test("matchKeybind supports bracket keys", () => {
    const keybinds = parseKeybind("mod+alt+[, mod+alt+]")
    const prev = keybinds[0]
    const next = keybinds[1]

    expect(
      matchKeybind(
        keybinds,
        new KeyboardEvent("keydown", { key: "[", ctrlKey: prev?.ctrl, metaKey: prev?.meta, altKey: true }),
      ),
    ).toBe(true)
    expect(
      matchKeybind(
        keybinds,
        new KeyboardEvent("keydown", { key: "]", ctrlKey: next?.ctrl, metaKey: next?.meta, altKey: true }),
      ),
    ).toBe(true)
  })

  test("formatKeybind returns human readable output", () => {
    const display = formatKeybind("ctrl+alt+arrowup")

    expect(display).toContain("↑")
    expect(display.includes("Ctrl") || display.includes("⌃")).toBe(true)
    expect(display.includes("Alt") || display.includes("⌥")).toBe(true)
    expect(formatKeybind("none")).toBe("")
  })

  test("formatKeybind prefers the first combo", () => {
    const display = formatKeybind("mod+k,mod+p")

    expect(display.includes("K") || display.includes("k")).toBe(true)
    expect(display.includes("P") || display.includes("p")).toBe(false)
  })
})

describe("command keybind(id)", () => {
  test("resolves registered options, suggested ids, palette, and overrides", () => {
    setSettingsStore("keybinds", reconcile({}))
    catalogSeed = {}
    const command = mountCommand([
      { id: "file.open", title: "Open", keybind: "mod+o" },
      { id: "session.new", title: "New", keybind: "mod+n", suggested: true },
    ])

    expect(command.keybind("command.palette")).toBe(formatKeybind("mod+shift+p"))
    expect(command.keybind("file.open")).toBe(formatKeybind("mod+o"))
    expect(command.keybind("session.new")).toBe(formatKeybind("mod+n"))
    expect(command.keybind("suggested.session.new")).toBe(formatKeybind("mod+n"))
    expect(command.keybind("unassigned.action")).toBe("")

    setSettingsStore("keybinds", "session.new", "ctrl+alt+n")
    expect(command.keybind("session.new")).toBe(formatKeybind("ctrl+alt+n"))
    expect(command.keybind("suggested.session.new")).toBe(formatKeybind("ctrl+alt+n"))

    setSettingsStore("keybinds", "command.palette", "mod+alt+p")
    expect(command.keybind("command.palette")).toBe(formatKeybind("mod+alt+p"))
  })

  test("falls back to the persisted catalog for unregistered ids", () => {
    setSettingsStore("keybinds", reconcile({}))
    catalogSeed = { "legacy.action": { title: "Legacy", keybind: "mod+shift+l" } }
    const command = mountCommand([{ id: "file.open", title: "Open", keybind: "mod+o" }])

    expect(command.keybind("file.open")).toBe(formatKeybind("mod+o"))
    expect(command.keybind("legacy.action")).toBe(formatKeybind("mod+shift+l"))

    setSettingsStore("keybinds", "legacy.action", "ctrl+alt+l")
    expect(command.keybind("legacy.action")).toBe(formatKeybind("ctrl+alt+l"))
  })
})
