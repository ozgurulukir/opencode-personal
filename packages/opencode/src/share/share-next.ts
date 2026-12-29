import type * as SDK from "@opencode-ai/sdk/v2"
import { Effect, Exit, Layer, Option, Schema, Scope, Context, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Account } from "@/account/account"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { Session } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import type { SessionID } from "@/session/schema"
import { SessionEvent } from "@/v2/session-event"
import { Database } from "@/storage/db"
import { eq } from "drizzle-orm"
import { Config } from "@/config/config"
import * as Log from "@opencode-ai/core/util/log"
import { SessionShareTable } from "./share.sql"

const log = Log.create({ service: "share-next" })
const isEnvDisabled = () =>
  process.env["OPENCODE_DISABLE_SHARE"] === "true" || process.env["OPENCODE_DISABLE_SHARE"] === "1"

// Bounded retry cadence for a failed flush: one attempt per delay entry. When
// attempts are exhausted the payload stays queued and the next lifecycle event
// schedules a fresh cycle. Exported so tests can wait out the retry window.
export const RETRY_DELAYS_MS = [1_000, 2_000]
export const RETRY_DELAYS_TOTAL_MS = RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)

export type Api = {
  create: string
  sync: (shareID: string) => string
  remove: (shareID: string) => string
  data: (shareID: string) => string
}

export type Req = {
  headers: Record<string, string>
  api: Api
  baseUrl: string
}

export class MissingTokenError extends Schema.TaggedError<MissingTokenError>()("ShareNextMissingTokenError", {
  message: Schema.String,
}) {}

const ShareSchema = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  secret: Schema.String,
})
export type Share = typeof ShareSchema.Type

type State = {
  queue: Map<SessionID, Map<string, Data>>
  scope: Scope.Closeable
  shared: Map<SessionID, Share | null>
  syncing: Set<SessionID>
  pendingSync: Set<SessionID>
  flushing: Set<SessionID>
  watching: boolean
}

type Data =
  | {
      type: "session"
      data: SDK.Session
    }
  | {
      type: "message"
      data: SDK.Message
    }
  | {
      type: "part"
      data: SDK.Part
    }
  | {
      type: "session_diff"
      data: SDK.SnapshotFileDiff[]
    }
  | {
      type: "model"
      data: SDK.Model[]
    }

export interface Interface {
  readonly init: () => Effect.Effect<void, unknown>
  readonly url: () => Effect.Effect<string, Account.AccountError | MissingTokenError>
  readonly request: () => Effect.Effect<Req, Account.AccountError | MissingTokenError>
  readonly create: (sessionID: SessionID) => Effect.Effect<Share, unknown>
  readonly remove: (sessionID: SessionID) => Effect.Effect<void, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ShareNext") {}

const db = <T>(fn: (d: Parameters<typeof Database.use>[0] extends (trx: infer D) => any ? D : never) => T) =>
  Effect.sync(() => Database.use(fn as (trx: Database.TxOrDb) => Database.NotPromise<T>))

function api(resource: string): Api {
  return {
    create: `/api/${resource}`,
    sync: (shareID) => `/api/${resource}/${shareID}/sync`,
    remove: (shareID) => `/api/${resource}/${shareID}`,
    data: (shareID) => `/api/${resource}/${shareID}/data`,
  }
}

const legacyApi = api("share")
const consoleApi = api("shares")

function key(item: Data) {
  switch (item.type) {
    case "session":
      return "session"
    case "message":
      return `message/${item.data.id}`
    case "part":
      return `part/${item.data.messageID}/${item.data.id}`
    case "session_diff":
      return "session_diff"
    case "model":
      return "model"
  }
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const account = yield* Account.Service
    const bus = yield* Bus.Service
    const cfg = yield* Config.Service
    const http = yield* HttpClient.HttpClient
    const httpOk = HttpClient.filterStatusOk(http)
    const provider = yield* Provider.Service
    const session = yield* Session.Service

    const isDisabled = Effect.gen(function* () {
      return isEnvDisabled() || (yield* cfg.get()).share === "disabled"
    })

    function schedule(sessionID: SessionID, scope: Scope.Closeable) {
      return flush(sessionID).pipe(
        Effect.delay(1000),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("share flush failed", { sessionID, cause })
          }),
        ),
        Effect.forkIn(scope),
      )
    }

    function sync(sessionID: SessionID, data: Data[]): Effect.Effect<void> {
      return Effect.gen(function* () {
        if (yield* isDisabled) return
        const share = yield* getCached(sessionID)
        if (!share) return

        const s = yield* InstanceState.get(state)
        const existing = s.queue.get(sessionID)
        if (existing) {
          for (const item of data) {
            existing.set(key(item), item)
          }
          // An entry can sit unflushed after the bounded retries of a previous
          // cycle ran out, so merged data must also schedule a flush when no
          // cycle is running. When one is, its retry loop re-reads the entry.
          if (!s.flushing.has(sessionID)) yield* schedule(sessionID, s.scope)
          return
        }

        const next = new Map(data.map((item) => [key(item), item]))
        s.queue.set(sessionID, next)
        yield* schedule(sessionID, s.scope)
      })
    }

    const syncMessages = Effect.fn("ShareNext.syncMessages")(function* (sessionID: SessionID) {
      // Unshared sessions must not pay for a full hydrated history read on
      // every lifecycle/stream event. getCached DB-loads the share row on a
      // cache miss, create() refreshes the cache entry, and remove() deletes it.
      if (yield* isDisabled) return
      const share = yield* getCached(sessionID)
      if (!share) return

      const s = yield* InstanceState.get(state)
      if (s.syncing.has(sessionID)) {
        s.pendingSync.add(sessionID)
        return
      }

      s.syncing.add(sessionID)
      yield* Effect.gen(function* () {
        while (true) {
          const messages = yield* session.messages({ sessionID })
          for (const item of messages) {
            yield* sync(sessionID, [{ type: "message", data: item.info }])
            yield* sync(
              sessionID,
              item.parts.map((part) => ({ type: "part" as const, data: part })),
            )
            if (item.info.role !== "user") continue
            const model = yield* provider.getModel(item.info.model.providerID, item.info.model.modelID)
            yield* sync(sessionID, [{ type: "model", data: [model] }])
          }
          if (!s.pendingSync.delete(sessionID)) return
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            s.syncing.delete(sessionID)
            s.pendingSync.delete(sessionID)
          }),
        ),
      )
    })

    const state: InstanceState.InstanceState<State> = yield* InstanceState.make<State>(
      Effect.fn("ShareNext.state")(function* (_ctx) {
        const cache: State = {
          queue: new Map(),
          scope: yield* Scope.make(),
          shared: new Map(),
          syncing: new Set(),
          pendingSync: new Set(),
          flushing: new Set(),
          watching: false,
        }

        yield* Effect.addFinalizer(() =>
          Scope.close(cache.scope, Exit.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                cache.queue.clear()
                cache.shared.clear()
                cache.syncing.clear()
                cache.pendingSync.clear()
                cache.flushing.clear()
                cache.watching = false
              }),
            ),
          ),
        )

        return cache
      }),
    )

    // Disabled instances install no watchers at all. create() (and init() on a
    // later boot with sharing enabled) calls this to install them lazily, so
    // toggling config at runtime followed by create() still recovers.
    const ensureWatchers = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const s = yield* InstanceState.get(state)
        if (s.watching) return
        if (yield* isDisabled) return
        // Claim before the first suspension so concurrent init()/create()
        // cannot install duplicate subscriptions on the same scope.
        s.watching = true

        const watch = <D extends { type: string }>(
          def: D,
          fn: (evt: { properties: any }) => Effect.Effect<void, unknown>,
        ) =>
          bus.subscribe(def as never).pipe(
            Stream.runForEach((evt) =>
              fn(evt).pipe(
                Effect.catchCause((cause) =>
                  Effect.sync(() => {
                    log.error("share subscriber failed", { type: def.type, cause })
                  }),
                ),
              ),
            ),
            Effect.forkIn(s.scope),
          )

        let installed = false
        yield* Effect.gen(function* () {
          yield* watch(SessionEvent.Updated.Sync, (evt) =>
            Effect.gen(function* () {
              const sessionID = evt.properties.sessionID ?? evt.properties.info?.id
              if (!sessionID) return
              if (yield* isDisabled) return
              if (!(yield* getCached(sessionID))) return
              const info = yield* session.get(sessionID)
              yield* sync(sessionID, [{ type: "session", data: info }])
            }),
          )
          for (const def of [
            SessionEvent.Prompted.Sync,
            SessionEvent.Synthetic.Sync,
            SessionEvent.Shell.Started.Sync,
            SessionEvent.Shell.Ended.Sync,
            SessionEvent.Step.Started.Sync,
            SessionEvent.Step.Ended.Sync,
            SessionEvent.Step.Failed.Sync,
            SessionEvent.Text.Ended.Sync,
            SessionEvent.Reasoning.Ended.Sync,
            SessionEvent.Tool.Success.Sync,
            SessionEvent.Tool.Failed.Sync,
            SessionEvent.Compaction.Ended.Sync,
          ]) {
            yield* watch(def, (evt) => syncMessages(evt.properties.sessionID))
          }
          yield* watch(SessionEvent.DiffUpdated.Sync, (evt) =>
            sync(evt.properties.sessionID, [{ type: "session_diff", data: evt.properties.diff }]),
          )
          yield* watch(SessionEvent.Deleted.Sync, (evt) => remove(evt.properties.sessionID))
          installed = true
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!installed) s.watching = false
            }),
          ),
        )
      })

    const request = Effect.fn("ShareNext.request")(function* () {
      const headers: Record<string, string> = {}
      const active = yield* account.active()
      if (Option.isNone(active) || !active.value.active_org_id) {
        const baseUrl = (yield* cfg.get()).enterprise?.url ?? "https://opncd.ai"
        return { headers, api: legacyApi, baseUrl } satisfies Req
      }

      const token = yield* account.token(active.value.id)
      if (Option.isNone(token)) {
        return yield* new MissingTokenError({ message: "No active account token available for sharing" })
      }

      headers.authorization = `Bearer ${token.value}`
      headers["x-org-id"] = active.value.active_org_id
      return { headers, api: consoleApi, baseUrl: active.value.url } satisfies Req
    })

    const get = Effect.fnUntraced(function* (sessionID: SessionID) {
      const row = yield* db((db) =>
        db.select().from(SessionShareTable).where(eq(SessionShareTable.session_id, sessionID)).get(),
      )
      if (!row) return
      return { id: row.id, secret: row.secret, url: row.url } satisfies Share
    })

    const getCached = Effect.fnUntraced(function* (sessionID: SessionID) {
      const s = yield* InstanceState.get(state)
      if (s.shared.has(sessionID)) {
        const cached = s.shared.get(sessionID)
        return cached === null ? undefined : cached
      }

      const share = yield* get(sessionID)
      s.shared.set(sessionID, share ?? null)
      return share
    })

    const flush = Effect.fn("ShareNext.flush")(function* (sessionID: SessionID) {
      if (yield* isDisabled) return
      const s = yield* InstanceState.get(state)
      if (s.flushing.has(sessionID)) return
      s.flushing.add(sessionID)
      yield* Effect.gen(function* () {
        let failures = 0
        while (true) {
          const queued = s.queue.get(sessionID)
          if (!queued) return

          // Resolve everything the POST needs before detaching, so a failure
          // in the lookups cannot strand a detached payload without a retry.
          const share = yield* getCached(sessionID)
          if (!share) {
            s.queue.delete(sessionID)
            return
          }
          const req = yield* request()

          // Detach before posting so a concurrent sync() starts a fresh batch
          // instead of mutating the payload being sent.
          s.queue.delete(sessionID)
          const outcome = yield* HttpClientRequest.post(`${req.baseUrl}${req.api.sync(share.id)}`).pipe(
            HttpClientRequest.setHeaders(req.headers),
            HttpClientRequest.bodyJson({ secret: share.secret, data: Array.from(queued.values()) }),
            Effect.flatMap((r) => http.execute(r)),
            // A hung share server must not pin the flushing guard forever:
            // time the attempt out so it takes the retry path instead.
            Effect.timeout("30 seconds"),
            Effect.exit,
          )

          // Delivered: return so follow-up batches keep the delayed coalescing
          // cadence of the sync() fork instead of being posted immediately.
          if (Exit.isSuccess(outcome) && outcome.value.status >= 200 && outcome.value.status < 300) return

          if (Exit.isSuccess(outcome)) {
            log.warn("failed to sync share", { sessionID, shareID: share.id, status: outcome.value.status })
          } else {
            log.error("share flush failed", { sessionID, shareID: share.id, cause: outcome.cause })
          }

          // Keep the failed payload: fold it back under any newer batch (newer
          // keys win) so a later successful flush still delivers it.
          const current = s.queue.get(sessionID)
          if (current) {
            for (const [itemKey, item] of queued) {
              if (!current.has(itemKey)) current.set(itemKey, item)
            }
          } else {
            s.queue.set(sessionID, queued)
          }

          if (failures >= RETRY_DELAYS_MS.length) {
            log.warn("share flush retries exhausted, payload left queued", { sessionID, shareID: share.id })
            return
          }
          yield* Effect.sleep(RETRY_DELAYS_MS[failures])
          failures++
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            s.flushing.delete(sessionID)
          }),
        ),
      )
    })

    const full = Effect.fn("ShareNext.full")(function* (sessionID: SessionID) {
      if (yield* isDisabled) return
      log.info("full sync", { sessionID })
      const info = yield* session.get(sessionID)
      const diffs = yield* session.diff(sessionID)
      const messages = yield* Effect.sync(() => Array.from(MessageV2.stream(sessionID)))
      const models = yield* Effect.forEach(
        Array.from(
          new Map(
            messages
              .filter((msg) => msg.info.role === "user")
              .map((msg) => (msg.info as SDK.UserMessage).model)
              .map((item) => [`${item.providerID}/${item.modelID}`, item] as const),
          ).values(),
        ),
        (item) => provider.getModel(ProviderID.make(item.providerID), ModelID.make(item.modelID)),
        { concurrency: 8 },
      )

      yield* sync(sessionID, [
        { type: "session", data: info },
        ...messages.map((item) => ({ type: "message" as const, data: item.info })),
        ...messages.flatMap((item) => item.parts.map((part) => ({ type: "part" as const, data: part }))),
        { type: "session_diff", data: diffs },
        { type: "model", data: models },
      ])
    })

    const init = Effect.fn("ShareNext.init")(function* () {
      yield* ensureWatchers()
    })

    const url = Effect.fn("ShareNext.url")(function* () {
      return (yield* request()).baseUrl
    })

    const create = Effect.fn("ShareNext.create")(function* (sessionID: SessionID) {
      if (yield* isDisabled) return { id: "", url: "", secret: "" }
      log.info("creating share", { sessionID })
      const req = yield* request()
      const result = yield* HttpClientRequest.post(`${req.baseUrl}${req.api.create}`).pipe(
        HttpClientRequest.setHeaders(req.headers),
        HttpClientRequest.bodyJson({ sessionID }),
        Effect.flatMap((r) => httpOk.execute(r)),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ShareSchema)),
      )
      yield* db((db) =>
        db
          .insert(SessionShareTable)
          .values({ session_id: sessionID, id: result.id, secret: result.secret, url: result.url })
          .onConflictDoUpdate({
            target: SessionShareTable.session_id,
            set: { id: result.id, secret: result.secret, url: result.url },
          })
          .run(),
      )
      const s = yield* InstanceState.get(state)
      s.shared.set(sessionID, result)
      yield* ensureWatchers()
      yield* full(sessionID).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("share full sync failed", { sessionID, cause })
          }),
        ),
        Effect.forkIn(s.scope),
      )
      return result
    })

    const remove = Effect.fn("ShareNext.remove")(function* (sessionID: SessionID) {
      log.info("removing share", { sessionID })
      const s = yield* InstanceState.get(state)
      const share = yield* getCached(sessionID)
      if (!share) {
        s.shared.delete(sessionID)
        s.queue.delete(sessionID)
        return
      }

      if (!(yield* isDisabled)) {
        const req = yield* request()
        const res = yield* HttpClientRequest.delete(`${req.baseUrl}${req.api.remove(share.id)}`).pipe(
          HttpClientRequest.setHeaders(req.headers),
          HttpClientRequest.bodyJson({ secret: share.secret }),
          Effect.flatMap((r) => http.execute(r)),
        )
        if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
          return yield* Effect.fail(new Error(`Failed to remove share: ${res.status}`))
        }
      }

      yield* db((db) => db.delete(SessionShareTable).where(eq(SessionShareTable.session_id, sessionID)).run())
      s.shared.delete(sessionID)
      s.queue.delete(sessionID)
    })

    return Service.of({ init, url, request, create, remove })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.layer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Provider.defaultLayer),
  Layer.provide(Session.defaultLayer),
)

export * as ShareNext from "./share-next"
