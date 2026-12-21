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

describe("HttpApi /log", () => {
  test("extra keys cannot forge additional log lines", async () => {
    await Log.init({ print: false, dev: true })
    const forged = "2026-01-01T00:00:00 ERROR forged auth bypass"
    const response = await Server.Default().app.request("/log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        service: "log-injection-test",
        level: "info",
        message: "key injection probe",
        extra: { [`a\n${forged}`]: "v" },
      }),
    })
    expect(response.status).toBe(200)

    let content = ""
    for (let attempt = 0; attempt < 50; attempt++) {
      content = await fs.readFile(Log.file(), "utf8").catch(() => "")
      if (content.includes("key injection probe")) break
      await Bun.sleep(100)
    }
    expect(content).toContain("key injection probe")
    expect(content).toContain("a\\n2026-01-01T00:00:00 ERROR forged auth bypass")
    expect(content.split("\n").some((line) => line.startsWith(forged))).toBe(false)
  })
})
