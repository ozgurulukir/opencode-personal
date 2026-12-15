import { Schema } from "effect"
import z from "zod"
import { zod } from "@opencode-ai/core/effect-zod"

/**
 * Create a Schema-backed NamedError-shaped class.
 *
 * Drop-in replacement for `NamedError.create(tag, zodShape)` but backed by
 * `Schema.Struct` under the hood. The wire shape emitted by the derived
 * `.Schema` is still `{ name: tag, data: {...fields} }` so the generated
 * OpenAPI/SDK output is byte-identical to the original NamedError schema.
 *
 * Preserves the existing surface:
 *   - static `Schema` (Zod schema of the wire shape)
 *   - static `isInstance(x)`
 *   - instance `toObject()` returning `{ name, data }`
 *   - `new X({ ...data }, { cause })`
 */
type DataOf<F extends Schema.Struct.Fields> = [keyof F] extends [never]
  ? Record<string, unknown>
  : Schema.Schema.Type<Schema.Struct<F>>

export function namedSchemaError<Tag extends string, Fields extends Schema.Struct.Fields>(tag: Tag, fields: Fields) {
  // Wire shape matches the original NamedError output so the SDK stays stable.
  // Effect 4.2.1 encodes an empty Struct as `{"not":{"type":"null"}}`, which
  // the SDK generator turns into `unknown`; pre-migration it was a record
  // type (`{[key: string]: unknown}`), which consumers index into. An empty
  // Record encodes identically on the wire (`{}`) but stays record-shaped.
  // Decision: keep this widening intentionally. Empty error payloads have no
  // producers with extra fields, and permissive decode avoids rejecting
  // forward-compatible additions; tests pin both decode and wire behavior.
  // Compatibility cast: the runtime ternary below would widen `dataSchema`
  // to a union, polluting `Data` for non-empty errors; the conditional type
  // restores `Type<Struct<Fields>>` while empty-fields widening stays
  // wire-identical (`{}` both ways).
  const dataSchema = (Object.keys(fields).length === 0
    ? Schema.Record(Schema.String, Schema.Unknown)
    : Schema.Struct(fields)) as unknown as Schema.Codec<DataOf<Fields>, DataOf<Fields>>
  const wire = z
    .object({
      name: z.literal(tag),
      data: zod(dataSchema),
    })
    .meta({ ref: tag })

  // Effect Schema for the wire shape — used by HttpApi OpenAPI generation.
  const effectSchema = Schema.Struct({
    name: Schema.Literal(tag),
    data: dataSchema,
  }).annotate({ identifier: tag })

  type Data = DataOf<Fields>

  class NamedSchemaError extends Error {
    static readonly Schema = wire
    static readonly EffectSchema = effectSchema
    static readonly tag = tag
    public static isInstance(input: unknown): input is NamedSchemaError {
      return typeof input === "object" && input !== null && "name" in input && (input as { name: unknown }).name === tag
    }

    public override readonly name: Tag = tag
    public readonly data: Data

    constructor(data: Data, options?: ErrorOptions) {
      super(tag, options)
      this.data = data
    }

    toObject(): { name: Tag; data: Data } {
      return { name: tag, data: this.data }
    }
  }

  Object.defineProperty(NamedSchemaError, "name", { value: tag })

  return NamedSchemaError
}
