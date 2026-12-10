import { NodePath } from "@effect/platform-node"
import { Effect, Layer, Path, Schema, Context, Schedule } from "effect"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Global } from "@opencode-ai/core/global"
import { strictlyContains } from "@opencode-ai/core/util/path-node"
import * as Log from "@opencode-ai/core/util/log"
import { BoundedStreamOverflowError, FetchTargetError, guardedFetch, readBoundedBytes } from "@/util/network"

const skillConcurrency = 4
const fileConcurrency = 8
/** Cap both the index and each downloaded skill file; skill URLs come from (possibly remote) config. */
export const MAX_SKILL_BYTES = 2 * 1024 * 1024

/** A fetch failure that will never succeed on retry (SSRF rejection, 4xx, size cap, bad body). */
class PermanentFetchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PermanentFetchError"
  }
}

class IndexSkill extends Schema.Class<IndexSkill>("IndexSkill")({
  name: Schema.String,
  files: Schema.Array(Schema.String),
}) {}

class Index extends Schema.Class<Index>("Index")({
  skills: Schema.Array(IndexSkill),
}) {}

export interface Interface {
  readonly pull: (url: string) => Effect.Effect<string[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SkillDiscovery") {}

export const layer: Layer.Layer<Service, never, AppFileSystem.Service | Path.Path> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const log = Log.create({ service: "skill-discovery" })
    const fs = yield* AppFileSystem.Service
    const path = yield* Path.Path
    const cache = path.join(Global.Path.cache, "skills")

    // All fetches go through the SSRF guard and are byte-capped: skill URLs can
    // originate from untrusted (including remote well-known) config.
    const fetchBytes = async (url: string, what: string, maxBytes: number): Promise<Uint8Array> => {
      let res: Response
      try {
        res = await guardedFetch(url, what)
      } catch (error) {
        // Policy rejections from the guard (SSRF/scheme/private target) are
        // permanent — never retry them. Transport failures (connection
        // reset/refused) and DNS resolution failures stay retryable.
        if (error instanceof FetchTargetError) {
          throw new PermanentFetchError(`fetch guard rejected ${what} from ${url}: ${error.message}`)
        }
        throw error
      }
      if (!res.ok) {
        const err = `failed to fetch ${what} from ${url}: ${res.status}`
        // 408/429/5xx are transient; other 4xx (e.g. 404) are permanent.
        if (res.status === 408 || res.status === 429 || res.status >= 500) throw new Error(err)
        throw new PermanentFetchError(err)
      }
      if (!res.body) throw new PermanentFetchError(`missing response body for ${what} from ${url}`)
      try {
        return await readBoundedBytes(res, maxBytes, (size) =>
          size === undefined
            ? `Response size for ${what} from ${url} exceeds maximum allowed size of ${maxBytes} bytes`
            : `Response size for ${what} from ${url} (${size} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
        )
      } catch (error) {
        // Overflow is permanent (the size will not shrink on retry); stream
        // read failures stay retryable, matching the predicate in `retry`.
        if (error instanceof BoundedStreamOverflowError) throw new PermanentFetchError(error.message)
        throw error
      }
    }

    const retry = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.retry({
          while: (error) => !(error instanceof PermanentFetchError),
          times: 2,
          schedule: Schedule.exponential(200).pipe(Schedule.jittered),
        }),
      )

    const safePath = (base: string, target: string): string | null => {
      const dest = path.resolve(base, target)
      return strictlyContains(base, dest) ? dest : null
    }

    const download = Effect.fn("Discovery.download")(function* (url: string, dest: string) {
      if (yield* fs.exists(dest).pipe(Effect.orDie)) return true

      // tryPromise needs an explicit catch mapper: without one it wraps
      // thrown errors in UnknownError, and the retry predicate's
      // `instanceof PermanentFetchError` check would never match.
      return yield* retry(
        Effect.tryPromise({
          try: () => fetchBytes(url, "skill file", MAX_SKILL_BYTES),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      ).pipe(
        Effect.flatMap((body) => fs.writeWithDirs(dest, body)),
        Effect.as(true),
        Effect.catch((err) =>
          Effect.sync(() => {
            log.error("failed to download", { url, err })
            return false
          }),
        ),
      )
    })

    const pull = Effect.fn("Discovery.pull")(function* (url: string) {
      const base = url.endsWith("/") ? url : `${url}/`
      const index = new URL("index.json", base).href
      const host = base.slice(0, -1)

      log.info("fetching index", { url: index })

      const data = yield* retry(
        Effect.tryPromise({
          try: async () => {
            const body = await fetchBytes(index, "skill index", MAX_SKILL_BYTES)
            try {
              return Schema.decodeUnknownSync(Index)(JSON.parse(new TextDecoder().decode(body)))
            } catch (error) {
              throw new PermanentFetchError(
                `invalid skill index at ${index}: ${error instanceof Error ? error.message : String(error)}`,
              )
            }
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
      ).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            log.error("failed to fetch index", { url: index, err })
            return null
          }),
        ),
      )

      if (!data) return []

      const list = data.skills.filter((skill) => {
        if (!skill.files.includes("SKILL.md")) {
          log.warn("skill entry missing SKILL.md", { url: index, skill: skill.name })
          return false
        }
        return true
      })

      const dirs = yield* Effect.forEach(
        list,
        (skill) =>
          Effect.gen(function* () {
            const root = safePath(cache, skill.name)
            if (!root) {
              log.warn("path traversal blocked in skill name", { skill: skill.name })
              return null
            }

            if (skill.files.some((file) => !safePath(root, file))) {
              log.warn("path traversal blocked in file path", { skill: skill.name })
              return null
            }

            yield* Effect.forEach(
              skill.files,
              (file) => download(new URL(file, `${host}/${skill.name}/`).href, safePath(root, file)!),
              {
                concurrency: fileConcurrency,
              },
            )

            const md = path.join(root, "SKILL.md")
            return (yield* fs.exists(md).pipe(Effect.orDie)) ? root : null
          }),
        { concurrency: skillConcurrency },
      )

      return dirs.filter((dir): dir is string => dir !== null)
    })

    return Service.of({ pull })
  }),
)

export const defaultLayer: Layer.Layer<Service> = layer.pipe(
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(NodePath.layer),
)

export * as Discovery from "./discovery"
