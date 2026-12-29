import { Effect, type Scope } from "effect"
import { ProviderTransform } from "@/provider/transform"
import { InstanceState } from "@/effect/instance-state"
import type { CachedToolSchema } from "./tools"

const MAX_ENTRIES = 256

/**
 * Per-instance, bounded cache of model-transformed tool JSON schemas.
 * Keyed by source schema object identity (revision) rather than a full
 * JSON.stringify of the source schema, so cache hits avoid both source
 * schema generation and key serialization. Replacing a tool's parameters
 * (e.g. via a tool.definition hook) or MCP tool definitions produces a new
 * identity and therefore a fresh transform. An `undefined` identity skips
 * the cache entirely, for paths where plugins may mutate a schema in place.
 */
export const make = (): Effect.Effect<CachedToolSchema, never, Scope.Scope> =>
  Effect.gen(function* () {
    const cache = yield* InstanceState.makeCache<string, Record<string, any>>(MAX_ENTRIES)
    const revisions = new WeakMap<object, number>()
    let revision = 0
    const revisionOf = (identity: object) => {
      let current = revisions.get(identity)
      if (current === undefined) {
        current = ++revision
        revisions.set(identity, current)
      }
      return current
    }

    return (source, model, toolID, schemaIdentity, getSchema) =>
      Effect.gen(function* () {
        if (!schemaIdentity) return ProviderTransform.schema(model, getSchema())
        const key = `${source}:${model.providerID}:${model.api.id}:${toolID}:${revisionOf(schemaIdentity)}`
        const instanceCache = yield* InstanceState.get(cache)
        const hit = instanceCache.get(key)
        if (hit) return hit
        const transformed = ProviderTransform.schema(model, getSchema())
        instanceCache.set(key, transformed)
        return transformed
      })
  })

export * as ToolSchemaCache from "./tool-schema-cache"
