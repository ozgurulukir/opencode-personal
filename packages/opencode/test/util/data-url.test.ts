import { describe, expect, test } from "bun:test"
import { decodeDataUrl } from "../../src/util/data-url"

describe("decodeDataUrl", () => {
  test("decodes base64 data URLs", () => {
    const body = '{\n  "ok": true\n}\n'
    const url = `data:text/plain;base64,${Buffer.from(body).toString("base64")}`
    expect(decodeDataUrl(url)).toBe(body)
  })

  test("decodes plain data URLs", () => {
    expect(decodeDataUrl("data:text/plain,hello%20world")).toBe("hello world")
  })

  test("falls back to the raw body on malformed percent-encoding", () => {
    // A trailing "%" and an invalid escape both throw URIError in
    // decodeURIComponent; the decoder must degrade instead of throwing inside
    // the message-creation path, which aborts the prompt turn.
    expect(decodeDataUrl("data:text/plain,50%")).toBe("50%")
    expect(decodeDataUrl("data:text/plain,%zz")).toBe("%zz")
    expect(decodeDataUrl("data:text/plain,a%2%b")).toBe("a%2%b")
  })
})
