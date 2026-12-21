import { afterEach, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import * as Log from "@opencode-ai/core/util/log"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances } from "../fixture/fixture"

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

async function postLog(payload: Record<string, unknown>) {
  return Server.Default().app.request("/log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
}

async function readLog(marker: string) {
  let content = ""
  for (let attempt = 0; attempt < 50; attempt++) {
    content = await fs.readFile(Log.file(), "utf8").catch(() => "")
    if (content.includes(marker)) break
    await Bun.sleep(100)
  }
  expect(content).toContain(marker)
  return content
}

// Raw control/unicode separators must not survive: the only raw control allowed
// in a log line is the "\n" terminator the logger itself appends.
const rawControl = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/

describe("HttpApi /log", () => {
  test("extra keys cannot forge additional log lines", async () => {
    await Log.init({ print: false, dev: true })
    const forged = "2026-01-01T00:00:00 ERROR forged auth bypass"
    const response = await postLog({
      service: "log-injection-test",
      level: "info",
      message: "key injection probe",
      extra: { [`a\n${forged}`]: "v" },
    })
    expect(response.status).toBe(200)

    const content = await readLog("key injection probe")
    expect(content).toContain("a\\n2026-01-01T00:00:00 ERROR forged auth bypass")
    expect(content.split("\n").some((line) => line.startsWith(forged))).toBe(false)
    expect(rawControl.test(content)).toBe(false)
  })

  test("string values cannot inject ANSI escapes and keys cannot forge lines via CR", async () => {
    await Log.init({ print: false, dev: true })
    const forged = "2026-01-01T00:00:00 ERROR forged auth bypass"
    const response = await postLog({
      service: "log-injection-ansi-test",
      level: "info",
      message: "ansi probe",
      extra: {
        [`a\r${forged}`]: "v",
        color: "\x1b[31mred\x1b[0m",
      },
    })
    expect(response.status).toBe(200)

    const content = await readLog("ansi probe")
    expect(content).toContain(`a\\n${forged}=v`)
    expect(content).toContain("color=\\x1b[31mred\\x1b[0m")
    expect(content).not.toContain("\x1b")
    expect(content).not.toContain("\r")
    expect(content.split("\n").some((line) => line.startsWith(forged))).toBe(false)
    expect(rawControl.test(content)).toBe(false)
  })

  test("unicode line separators cannot forge additional log lines", async () => {
    await Log.init({ print: false, dev: true })
    const forged = "2026-01-01T00:00:00 ERROR forged auth bypass"
    const response = await postLog({
      service: "log-injection-unicode-test",
      level: "info",
      message: `unicode probe\u2028${forged} tail\u0085${forged}`,
      extra: {
        [`key\u2028${forged}`]: `val\u0085${forged}`,
        [`key2\u0085${forged}`]: `val2\u2029${forged}`,
      },
    })
    expect(response.status).toBe(200)

    const content = await readLog("unicode probe")
    expect(content).toContain(`unicode probe\\x2028${forged} tail\\x85${forged}`)
    expect(content).toContain(`key\\x2028${forged}=val\\x85${forged}`)
    expect(content).toContain(`key2\\x85${forged}=val2\\x2029${forged}`)
    expect(content).not.toContain("\u2028")
    expect(content).not.toContain("\u2029")
    expect(content).not.toContain("\u0085")
    // Consumers splitting on unicode line boundaries (e.g. Python splitlines)
    // must still see a single log line, not forged lines.
    const lines = content.split(/[\r\n\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/)
    expect(lines.some((line) => line.startsWith(forged))).toBe(false)
    expect(rawControl.test(content)).toBe(false)
  })
})
