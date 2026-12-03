import { describe, expect, test } from "bun:test"
import path from "path"
import { tmpdir } from "../fixture/fixture"
import { substitute } from "@/config/variable"

describe("ConfigVariable.substitute", () => {
  test("replaces environment variables", async () => {
    process.env.TEST_OPCODE_VAR = "hello-world"
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "Value is {env:TEST_OPCODE_VAR}",
    })
    expect(result).toBe("Value is hello-world")
    delete process.env.TEST_OPCODE_VAR
  })

  test("replaces file references in virtual mode", async () => {
    await using tmp = await tmpdir()
    const testFile = path.join(tmp.path, "info.txt")
    await Bun.write(testFile, "secret-data")

    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: tmp.path,
      text: "Data: {file:info.txt}",
    })
    expect(result).toBe("Data: secret-data")
  })

  test("ignores file references on commented lines", async () => {
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "// This is a comment: {file:ignored.txt}\nUse: {env:PATH_DUMMY}",
    })
    expect(result).toContain("// This is a comment: {file:ignored.txt}")
  })

  test("handles missing file reference with empty mode", async () => {
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "Value: {file:nonexistent.txt}",
      missing: "empty",
    })
    expect(result).toBe("Value: ")
  })

  test("throws InvalidError on missing file reference in error mode", async () => {
    expect(
      substitute({
        type: "virtual",
        source: "test",
        dir: "/dummy",
        text: "Value: {file:nonexistent.txt}",
        missing: "error",
      }),
    ).rejects.toThrow()
  })
  test("escapes quotes and special characters in env variables", async () => {
    process.env.TEST_SPECIAL_VAR = 'hello "quoted" and \\slash'
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: '{"msg": "{env:TEST_SPECIAL_VAR}"}',
    })
    expect(result).toBe('{"msg": "hello \\\"quoted\\\" and \\\\slash"}')
    expect(JSON.parse(result)).toEqual({ msg: 'hello "quoted" and \\slash' })
    delete process.env.TEST_SPECIAL_VAR
  })

  test("ignores env references on commented lines", async () => {
    process.env.TEST_COMMENT_VAR = "not-ignored"
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "// {env:TEST_COMMENT_VAR}\nvalid: {env:TEST_COMMENT_VAR}",
    })
    expect(result).toContain("// {env:TEST_COMMENT_VAR}")
    expect(result).toContain("valid: not-ignored")
    delete process.env.TEST_COMMENT_VAR
  })

  test("does not substitute env references when allowEnv is false", async () => {
    process.env.TEST_OPCODE_VAR = "secret-value"
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "Value is {env:TEST_OPCODE_VAR}",
      allowEnv: false,
    })
    expect(result).toBe("Value is {env:TEST_OPCODE_VAR}")
    delete process.env.TEST_OPCODE_VAR
  })

  test("untrusted mode (allowFile+allowEnv false) leaves both token kinds untouched", async () => {
    await using tmp = await tmpdir()
    const testFile = path.join(tmp.path, "info.txt")
    await Bun.write(testFile, "secret-data")

    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: tmp.path,
      text: "Data: {file:info.txt} Env: {env:TEST_UNTRUSTED_VAR}",
      allowFile: false,
      allowEnv: false,
    })
    expect(result).toBe("Data: {file:info.txt} Env: {env:TEST_UNTRUSTED_VAR}")
    expect(process.env.TEST_UNTRUSTED_VAR).toBeUndefined()
  })

  test("env override resolves only from the provided map", async () => {
    process.env.TEST_OVERRIDE_VAR = "from-process-env"
    const result = await substitute({
      type: "virtual",
      source: "test",
      dir: "/dummy",
      text: "Own: {env:TEST_SCOPED_TOKEN} Other: {env:TEST_OVERRIDE_VAR}",
      env: { TEST_SCOPED_TOKEN: "scoped-token" },
    })
    expect(result).toBe("Own: scoped-token Other: ")
    delete process.env.TEST_OVERRIDE_VAR
  })
})
