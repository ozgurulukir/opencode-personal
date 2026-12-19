import { describe, expect, test } from "bun:test"
import { Schema, SchemaGetter } from "effect"
import { optionalOmitUndefined } from "@opencode-ai/core/schema"
import { zod } from "@opencode-ai/core/effect-zod"

describe("schema", () => {
  describe("optionalOmitUndefined", () => {
    const Person = Schema.Struct({
      name: Schema.String,
      age: optionalOmitUndefined(Schema.Number),
    })

    test("decodes object with value present", () => {
      const decoded = Schema.decodeSync(Person)({ name: "Alice", age: 30 })
      expect(decoded).toEqual({ name: "Alice", age: 30 })
    })

    test("decodes object when key is omitted", () => {
      const decoded = Schema.decodeSync(Person)({ name: "Bob" })
      expect(decoded).toEqual({ name: "Bob" })
    })

    test("encodes object with value present", () => {
      const encoded = Schema.encodeSync(Person)({ name: "Alice", age: 30 })
      expect(encoded).toEqual({ name: "Alice", age: 30 })
    })

    test("encodes object when key is omitted", () => {
      const encoded = Schema.encodeSync(Person)({ name: "Bob" })
      expect(encoded).toEqual({ name: "Bob" })
    })

    test("encodes object when key is explicitly undefined by omitting the key", () => {
      const encoded = Schema.encodeSync(Person)({ name: "Charlie", age: undefined })
      expect(encoded).toEqual({ name: "Charlie" })
      expect("age" in encoded).toBe(false)
      expect(JSON.stringify(encoded)).toBe('{"name":"Charlie"}')
    })

    test("preserves Zod schema conversion via ZodOverride annotation", () => {
      const zodSchema = zod(Person)
      expect(zodSchema.safeParse({ name: "Alice", age: 30 }).success).toBe(true)
      expect(zodSchema.safeParse({ name: "Bob" }).success).toBe(true)
      expect(zodSchema.safeParse({ name: "Charlie", age: undefined }).success).toBe(true)
      expect(zodSchema.safeParse({ name: "Dave", age: "invalid" }).success).toBe(false)
    })

    // A wrapped transform must run exactly once per direction: `decodeTo`
    // re-enters the inner parser after the link transformation, so wrapping
    // the same schema on both sides would apply it twice (#887).
    const Transform = Schema.Number.pipe(
      Schema.decodeTo(Schema.Number, {
        decode: SchemaGetter.transform((n) => n + 1),
        encode: SchemaGetter.transform((n) => n * 10),
      }),
    )

    test("applies a wrapped transform exactly once in each direction", () => {
      const schema = Schema.Struct({ value: optionalOmitUndefined(Transform) })
      expect(Schema.decodeSync(schema)({ value: 7 })).toEqual({ value: 8 })
      expect(Schema.encodeSync(schema)({ value: 7 })).toEqual({ value: 70 })
    })

    test("applies transforms nested inside the wrapped schema exactly once", () => {
      const schema = Schema.Struct({
        value: optionalOmitUndefined(Schema.Struct({ inner: Transform, list: Schema.Array(Transform) })),
      })
      const input = { value: { inner: 3, list: [1, 2] } }
      expect(Schema.decodeSync(schema)(input)).toEqual({ value: { inner: 4, list: [2, 3] } })
      expect(Schema.encodeSync(schema)(input)).toEqual({ value: { inner: 30, list: [10, 20] } })
    })

    test("encodes undefined from a wrapped transform as an omitted key", () => {
      const schema = Schema.Struct({ value: optionalOmitUndefined(Transform) })
      const encoded = Schema.encodeSync(schema)({ value: undefined })
      expect(encoded).toEqual({})
      expect("value" in encoded).toBe(false)
    })

    test("rejects an explicit undefined on decode", () => {
      const schema = Schema.Struct({ value: optionalOmitUndefined(Transform) })
      expect(() => Schema.decodeSync(schema)({ value: undefined })).toThrow()
    })

    test("preserves the Zod override when the wrapped schema has a transform", () => {
      const schema = Schema.Struct({ value: optionalOmitUndefined(Transform) })
      const zodSchema = zod(schema)
      expect(zodSchema.safeParse({ value: 7 }).success).toBe(true)
      expect(zodSchema.safeParse({}).success).toBe(true)
      expect(zodSchema.safeParse({ value: "invalid" }).success).toBe(false)
    })
  })
})
