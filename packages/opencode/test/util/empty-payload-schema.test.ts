import { describe, expect, test } from "bun:test"
import { Schema } from "effect"

import { Event } from "../../src/server/event"
import { namedSchemaError } from "../../src/util/named-schema-error"

describe("empty payload schemas", () => {
  test("empty named errors decode as records and still encode to {}", () => {
    const EmptyError = namedSchemaError("EmptyError", {})
    const withExtra = { name: "EmptyError" as const, data: { unexpected: 42, nested: { ok: true } } }

    expect(Schema.decodeUnknownSync(EmptyError.EffectSchema)(withExtra)).toEqual(withExtra)
    expect(EmptyError.Schema.parse(withExtra)).toEqual(withExtra)

    const empty = { name: "EmptyError" as const, data: {} }
    expect(Schema.encodeSync(EmptyError.EffectSchema)(empty)).toEqual(empty)
    expect(JSON.stringify(Schema.encodeSync(EmptyError.EffectSchema)(empty))).toBe('{"name":"EmptyError","data":{}}')
  })

  test("server.connected and global.disposed accept arbitrary properties but encode to {}", () => {
    for (const definition of [Event.Connected, Event.Disposed]) {
      const withExtra = { unexpected: "value", nested: { ok: true } }

      expect(Schema.decodeUnknownSync(definition.properties)(withExtra)).toEqual(withExtra)
      expect(Schema.encodeSync(definition.properties)({})).toEqual({})
      expect(JSON.stringify(Schema.encodeSync(definition.properties)({}))).toBe("{}")
    }
  })
})
