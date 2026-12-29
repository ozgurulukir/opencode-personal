import { NodeFileSystem } from "@effect/platform-node"
import { beforeEach, describe, expect } from "bun:test"
import { Effect, Exit, Layer, Option } from "effect"
import * as DateTime from "effect/DateTime"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"

import { AccessToken, AccountID, OrgID, RefreshToken } from "../../src/account/schema"
import { Account } from "../../src/account/account"
import { AccountRepo } from "../../src/account/repo"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Bus } from "../../src/bus"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "../../src/session/schema"
import { SessionEvent } from "../../src/v2/session-event"
import { RETRY_DELAYS_MS, RETRY_DELAYS_TOTAL_MS, ShareNext } from "@/share/share-next"
import { SessionShareTable } from "../../src/share/share.sql"
import { Database } from "@/storage/db"
import { eq } from "drizzle-orm"
import { provideTmpdirInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"

const env = Layer.mergeAll(
  Session.defaultLayer,
  AccountRepo.layer,
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
)
const it = testEffect(env)

const json = (req: Parameters<typeof HttpClientResponse.fromWeb>[0], body: unknown, status = 200) =>
  HttpClientResponse.fromWeb(
    req,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  )

const none = HttpClient.make(() => Effect.die("unexpected http call"))

function live(client: HttpClient.HttpClient) {
  const http = Layer.succeed(HttpClient.HttpClient, client)
  return ShareNext.layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(Account.layer.pipe(Layer.provide(AccountRepo.layer), Layer.provide(http))),
    Layer.provide(Config.defaultLayer),
    Layer.provide(http),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Session.defaultLayer),
  )
}

function countingBusLayer(count: { subscribes: number }) {
  return Layer.effect(
    Bus.Service,
    Bus.Service.use((real) =>
      Effect.succeed(
        Bus.Service.of({
          ...real,
          subscribe: (def) => {
            count.subscribes++
            return real.subscribe(def)
          },
        }),
      ),
    ),
  ).pipe(Layer.provide(Bus.layer))
}

function wired(
  client: HttpClient.HttpClient,
  sessionLayer: Layer.Layer<Session.Service> = Session.defaultLayer,
  busLayer: Layer.Layer<Bus.Service> = Bus.layer,
) {
  const http = Layer.succeed(HttpClient.HttpClient, client)
  return Layer.mergeAll(
    busLayer,
    ShareNext.layer,
    sessionLayer,
    AccountRepo.layer,
    NodeFileSystem.layer,
    CrossSpawnSpawner.defaultLayer,
  ).pipe(
    Layer.provide(busLayer),
    Layer.provide(Account.layer.pipe(Layer.provide(AccountRepo.layer), Layer.provide(http))),
    // provideMerge so the test body shares ShareNext's Config instance and can
    // toggle `share` at runtime via cfg.update().
    Layer.provideMerge(Config.defaultLayer),
    Layer.provide(http),
    Layer.provide(Provider.defaultLayer),
    // Feed the (possibly tracking) session layer to ShareNext itself; the
    // mergeAll membership above only exposes it to the test body.
    Layer.provide(sessionLayer),
  )
}

function trackingSessionLayer(count: { messages: number }) {
  return Layer.effect(
    Session.Service,
    Session.Service.use((real) =>
      Effect.succeed(
        Session.Service.of({
          ...real,
          messages: (input) => {
            count.messages++
            return real.messages(input)
          },
        }),
      ),
    ),
  ).pipe(Layer.provide(Session.defaultLayer))
}

function noToken(client: HttpClient.HttpClient) {
  const http = Layer.succeed(HttpClient.HttpClient, client)
  const account = Layer.mock(Account.Service, {
    active: () =>
      Effect.succeed(
        Option.some(
          new Account.Info({
            id: AccountID.make("account-1"),
            email: "user@example.com",
            url: "https://control.example.com",
            active_org_id: OrgID.make("org-1"),
          }),
        ),
      ),
    token: () => Effect.succeed(Option.none()),
  })
  return ShareNext.layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(account),
    Layer.provide(Config.defaultLayer),
    Layer.provide(http),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Session.defaultLayer),
  )
}

const share = (id: SessionID) =>
  Database.use((db) => db.select().from(SessionShareTable).where(eq(SessionShareTable.session_id, id)).get())

const seed = (url: string, org?: string) =>
  AccountRepo.Service.use((repo) =>
    repo.persistAccount({
      id: AccountID.make("account-1"),
      email: "user@example.com",
      url,
      accessToken: AccessToken.make("st_test_token"),
      refreshToken: RefreshToken.make("rt_test_token"),
      expiry: Date.now() + 10 * 60_000,
      orgID: org ? Option.some(OrgID.make(org)) : Option.none(),
    }),
  )

beforeEach(async () => {
  await resetDatabase()
})

describe("ShareNext", () => {
  const lifecycleEvents = () => [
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
  ]

  const publishLifecycle = (sessionID: SessionID, def: { type: string }) =>
    Bus.Service.use((bus) =>
      bus.publish(def as never, {
        sessionID,
        timestamp: DateTime.makeUnsafe(Date.now()),
      } as never),
    )

  it.live("with share disabled, no share work runs for lifecycle, update, or diff events", () =>
    provideTmpdirInstance(
      () => {
        const count = { messages: 0 }
        const seen: HttpClientRequest.HttpClientRequest[] = []
        const client = HttpClient.make((req) => {
          seen.push(req)
          return Effect.succeed(json(req, { ok: true }))
        })
        return Effect.gen(function* () {
          const shareNext = yield* ShareNext.Service
          const bus = yield* Bus.Service
          const session = yield* Session.Service
          const info = yield* session.create({ title: "disabled share" })
          yield* shareNext.init()
          // Let watcher subscriptions establish before publishing, otherwise
          // events are dropped before handlers ever see them.
          yield* Effect.sleep(300)

          for (const def of lifecycleEvents()) {
            yield* publishLifecycle(info.id, def)
          }
          yield* bus.publish(SessionEvent.Updated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            info: { title: "renamed" },
          })
          yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            diff: [],
          })
          yield* Effect.sleep(1_200)

          expect(count.messages).toBe(0)
          expect(seen).toHaveLength(0)
          expect(share(info.id)).toBeUndefined()

          // Explicit share/create is also blocked by configuration.
          const created = yield* shareNext.create(info.id)
          expect(created).toEqual({ id: "", url: "", secret: "" })
          expect(seen).toHaveLength(0)
          expect(share(info.id)).toBeUndefined()
        }).pipe(Effect.provide(wired(client, trackingSessionLayer(count))))
      },
      { config: { share: "disabled", enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("share disabled installs zero watchers", () =>
    provideTmpdirInstance(
      () => {
        const count = { messages: 0, subscribes: 0 }
        const client = HttpClient.make(() => Effect.die("unexpected http call"))
        return Effect.gen(function* () {
          const shareNext = yield* ShareNext.Service
          yield* shareNext.init()
          yield* Effect.sleep(300)
          expect(count.subscribes).toBe(0)
        }).pipe(Effect.provide(wired(client, trackingSessionLayer(count), countingBusLayer(count))))
      },
      { config: { share: "disabled", enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("OPENCODE_DISABLE_SHARE installs zero watchers", () =>
    provideTmpdirInstance(
      () => {
        const previous = process.env["OPENCODE_DISABLE_SHARE"]
        process.env["OPENCODE_DISABLE_SHARE"] = "true"
        return Effect.gen(function* () {
          const count = { messages: 0, subscribes: 0 }
          const client = HttpClient.make(() => Effect.die("unexpected http call"))
          return yield* Effect.gen(function* () {
            const shareNext = yield* ShareNext.Service
            yield* shareNext.init()
            yield* Effect.sleep(300)
            expect(count.subscribes).toBe(0)
          }).pipe(Effect.provide(wired(client, trackingSessionLayer(count), countingBusLayer(count))))
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previous === undefined) delete process.env["OPENCODE_DISABLE_SHARE"]
              else process.env["OPENCODE_DISABLE_SHARE"] = previous
            }),
          ),
        )
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("unshared sessions use cached share state and skip full history reads", () =>
    provideTmpdirInstance(
      () => {
        const count = { messages: 0 }
        const seen: HttpClientRequest.HttpClientRequest[] = []
        const client = HttpClient.make((req) => {
          seen.push(req)
          return Effect.succeed(json(req, { ok: true }))
        })
        return Effect.gen(function* () {
          const shareNext = yield* ShareNext.Service
          const session = yield* Session.Service
          const info = yield* session.create({ title: "unshared" })
          yield* shareNext.init()
          // Let watcher subscriptions establish before publishing, otherwise
          // events are dropped before handlers ever see them.
          yield* Effect.sleep(300)

          for (const def of lifecycleEvents()) {
            yield* publishLifecycle(info.id, def)
          }
          yield* Effect.sleep(300)

          expect(count.messages).toBe(0)
          expect(seen).toHaveLength(0)
          expect(share(info.id)).toBeUndefined()
        }).pipe(Effect.provide(wired(client, trackingSessionLayer(count))))
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("request uses legacy share API without active org account", () =>
    provideTmpdirInstance(
      () =>
        ShareNext.Service.use((svc) =>
          Effect.gen(function* () {
            const req = yield* svc.request()

            expect(req.api.create).toBe("/api/share")
            expect(req.api.sync("shr_123")).toBe("/api/share/shr_123/sync")
            expect(req.api.remove("shr_123")).toBe("/api/share/shr_123")
            expect(req.api.data("shr_123")).toBe("/api/share/shr_123/data")
            expect(req.baseUrl).toBe("https://legacy-share.example.com")
            expect(req.headers).toEqual({})
          }),
        ).pipe(Effect.provide(live(none))),
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("request uses default URL when no enterprise config", () =>
    provideTmpdirInstance(() =>
      ShareNext.Service.use((svc) =>
        Effect.gen(function* () {
          const req = yield* svc.request()

          expect(req.baseUrl).toBe("https://opncd.ai")
          expect(req.api.create).toBe("/api/share")
          expect(req.headers).toEqual({})
        }),
      ).pipe(Effect.provide(live(none))),
    ),
  )

  it.live("request uses org share API with auth headers when account is active", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* seed("https://control.example.com", "org-1")

        const req = yield* ShareNext.Service.use((svc) => svc.request()).pipe(Effect.provide(live(none)))

        expect(req.api.create).toBe("/api/shares")
        expect(req.api.sync("shr_123")).toBe("/api/shares/shr_123/sync")
        expect(req.api.remove("shr_123")).toBe("/api/shares/shr_123")
        expect(req.api.data("shr_123")).toBe("/api/shares/shr_123/data")
        expect(req.baseUrl).toBe("https://control.example.com")
        expect(req.headers).toEqual({
          authorization: "Bearer st_test_token",
          "x-org-id": "org-1",
        })
      }),
    ),
  )

  it.live("create posts share, persists it, and returns the result", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service.use((svc) => svc.create({ title: "test" }))
          const seen: HttpClientRequest.HttpClientRequest[] = []
          const client = HttpClient.make((req) => {
            seen.push(req)
            if (req.url.endsWith("/api/share")) {
              return Effect.succeed(
                json(req, {
                  id: "shr_abc",
                  url: "https://legacy-share.example.com/share/abc",
                  secret: "sec_123",
                }),
              )
            }
            return Effect.succeed(json(req, { ok: true }))
          })

          const result = yield* ShareNext.Service.use((svc) => svc.create(session.id)).pipe(
            Effect.provide(live(client)),
          )

          expect(result.id).toBe("shr_abc")
          expect(result.url).toBe("https://legacy-share.example.com/share/abc")
          expect(result.secret).toBe("sec_123")

          const row = share(session.id)
          expect(row?.id).toBe("shr_abc")
          expect(row?.url).toBe("https://legacy-share.example.com/share/abc")
          expect(row?.secret).toBe("sec_123")

          expect(seen).toHaveLength(1)
          expect(seen[0].method).toBe("POST")
          expect(seen[0].url).toBe("https://legacy-share.example.com/api/share")
        }),
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("remove deletes the persisted share and calls the delete endpoint", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service.use((svc) => svc.create({ title: "test" }))
          const seen: HttpClientRequest.HttpClientRequest[] = []
          const client = HttpClient.make((req) => {
            seen.push(req)
            if (req.method === "POST") {
              return Effect.succeed(
                json(req, {
                  id: "shr_abc",
                  url: "https://legacy-share.example.com/share/abc",
                  secret: "sec_123",
                }),
              )
            }
            return Effect.succeed(HttpClientResponse.fromWeb(req, new Response(null, { status: 200 })))
          })

          yield* Effect.gen(function* () {
            yield* ShareNext.Service.use((svc) => svc.create(session.id))
            yield* ShareNext.Service.use((svc) => svc.remove(session.id))
          }).pipe(Effect.provide(live(client)))

          expect(share(session.id)).toBeUndefined()
          expect(seen.map((req) => [req.method, req.url])).toEqual([
            ["POST", "https://legacy-share.example.com/api/share"],
            ["DELETE", "https://legacy-share.example.com/api/share/shr_abc"],
          ])
        }),
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("remove treats remote 404 as success and deletes the local share row", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const session = yield* Session.Service.use((svc) => svc.create({ title: "test" }))
          const client = HttpClient.make((req) => {
            if (req.method === "POST") {
              return Effect.succeed(
                json(req, {
                  id: "shr_abc",
                  url: "https://legacy-share.example.com/share/abc",
                  secret: "sec_123",
                }),
              )
            }
            return Effect.succeed(HttpClientResponse.fromWeb(req, new Response(null, { status: 404 })))
          })

          yield* Effect.gen(function* () {
            yield* ShareNext.Service.use((svc) => svc.create(session.id))
            yield* ShareNext.Service.use((svc) => svc.remove(session.id))
          }).pipe(Effect.provide(live(client)))

          expect(share(session.id)).toBeUndefined()
        }),
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("create fails on a non-ok response and does not persist a share", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((svc) => svc.create({ title: "test" }))
        const client = HttpClient.make((req) => Effect.succeed(json(req, { error: "bad" }, 500)))

        const exit = yield* ShareNext.Service.use((svc) => Effect.exit(svc.create(session.id))).pipe(
          Effect.provide(live(client)),
        )

        expect(Exit.isFailure(exit)).toBe(true)
        expect(share(session.id)).toBeUndefined()
      }),
    ),
  )

  it.live("ShareNext coalesces rapid diff events into one delayed sync with latest data", () =>
    provideTmpdirInstance(
      () => {
        const seen: Array<{ url: string; body: string }> = []
        const client = HttpClient.make((req) => {
          if (req.url.endsWith("/sync") && req.body._tag === "Uint8Array") {
            seen.push({ url: req.url, body: new TextDecoder().decode(req.body.body) })
          }
          return Effect.succeed(json(req, { ok: true }))
        })

        return Effect.gen(function* () {
          const bus = yield* Bus.Service
          const share = yield* ShareNext.Service
          const session = yield* Session.Service

          const info = yield* session.create({ title: "first" })
          yield* share.init()
          yield* Effect.sleep(50)
          yield* Effect.sync(() =>
            Database.use((db) =>
              db
                .insert(SessionShareTable)
                .values({
                  session_id: info.id,
                  id: "shr_abc",
                  url: "https://legacy-share.example.com/share/abc",
                  secret: "sec_123",
                })
                .run(),
            ),
          )

          yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            diff: [
              {
                file: "a.ts",
                patch:
                  "Index: a.ts\n===================================================================\n--- a.ts\t\n+++ a.ts\t\n@@ -1,1 +1,1 @@\n-one\n\\ No newline at end of file\n+two\n\\ No newline at end of file\n",
                additions: 1,
                deletions: 1,
                status: "modified",
              },
            ],
          })
          yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            diff: [
              {
                file: "b.ts",
                patch:
                  "Index: b.ts\n===================================================================\n--- b.ts\t\n+++ b.ts\t\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
                additions: 2,
                deletions: 0,
                status: "modified",
              },
            ],
          })
          yield* Effect.sleep(1_250)

          expect(seen).toHaveLength(1)
          expect(seen[0].url).toBe("https://legacy-share.example.com/api/share/shr_abc/sync")

          const body = JSON.parse(seen[0].body) as {
            secret: string
            data: Array<{
              type: string
              data: Array<{
                file: string
                patch: string
                additions: number
                deletions: number
                status?: string
              }>
            }>
          }
          expect(body.secret).toBe("sec_123")
          expect(body.data).toHaveLength(1)
          expect(body.data[0].type).toBe("session_diff")
          expect(body.data[0].data).toEqual([
            {
              file: "b.ts",
              patch:
                "Index: b.ts\n===================================================================\n--- b.ts\t\n+++ b.ts\t\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
              additions: 2,
              deletions: 0,
              status: "modified",
            },
          ])
        }).pipe(Effect.provide(wired(client)))
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live("syncs a partial session update as a complete session to an active share", () =>
    provideTmpdirInstance(
      () => {
        const seen: Array<{ url: string; body: string }> = []
        const syncReceived = Promise.withResolvers<void>()
        const client = HttpClient.make((req) => {
          if (req.url.endsWith("/sync") && req.body._tag === "Uint8Array") {
            seen.push({ url: req.url, body: new TextDecoder().decode(req.body.body) })
            syncReceived.resolve()
          }
          return Effect.succeed(json(req, { ok: true }))
        })

        return Effect.gen(function* () {
          const share = yield* ShareNext.Service
          const bus = yield* Bus.Service
          const session = yield* Session.Service
          const info = yield* session.create({ title: "undo target" })
          yield* share.init()
          yield* Effect.sync(() =>
            Database.use((db) =>
              db
                .insert(SessionShareTable)
                .values({
                  session_id: info.id,
                  id: "shr_undo",
                  url: "https://legacy-share.example.com/share/undo",
                  secret: "sec_undo",
                })
                .run(),
            ),
          )

          yield* session.setRevert({
            sessionID: info.id,
            revert: { messageID: MessageID.make("msg_undo") },
            summary: { additions: 0, deletions: 0, files: 0 },
          })
          yield* Effect.raceFirst(
            Effect.promise(() => syncReceived.promise),
            Effect.forever(
              bus
                .publish(SessionEvent.Updated.Sync, {
                  sessionID: info.id,
                  timestamp: DateTime.makeUnsafe(Date.now()),
                  info: { revert: { messageID: "evt_undo" } },
                })
                .pipe(Effect.andThen(Effect.sleep(100))),
            ),
          ).pipe(Effect.timeout("5 seconds"))

          expect(seen).toHaveLength(1)
          const body = JSON.parse(seen[0].body) as {
            secret: string
            data: Array<{ type: string; data: { id?: string; title?: string; revert?: { messageID: string } } }>
          }
          expect(body.secret).toBe("sec_undo")
          expect(body.data).toHaveLength(1)
          expect(body.data[0]).toMatchObject({
            type: "session",
            data: {
              id: info.id,
              title: "undo target",
              revert: { messageID: "msg_undo" },
            },
          })
        }).pipe(Effect.provide(wired(client)))
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  const seedShare = (sessionID: SessionID, shareID: string) =>
    Effect.sync(() =>
      Database.use((db) =>
        db
          .insert(SessionShareTable)
          .values({
            session_id: sessionID,
            id: shareID,
            url: `https://legacy-share.example.com/share/${shareID}`,
            secret: `sec_${shareID}`,
          })
          .run(),
      ),
    )

  it.live("shared sessions read history and sync on lifecycle and diff events", () =>
    provideTmpdirInstance(
      () => {
        const count = { messages: 0 }
        const seen: HttpClientRequest.HttpClientRequest[] = []
        const client = HttpClient.make((req) => {
          seen.push(req)
          return Effect.succeed(json(req, { ok: true }))
        })
        return Effect.gen(function* () {
          const shareNext = yield* ShareNext.Service
          const bus = yield* Bus.Service
          const session = yield* Session.Service
          const info = yield* session.create({ title: "shared" })
          yield* seedShare(info.id, "shr_live")
          yield* shareNext.init()
          yield* Effect.sleep(100)

          // Watcher subscriptions are established asynchronously, so republish
          // until the flush lands instead of relying on a fixed sleep.
          for (let i = 0; i < 30 && seen.length === 0; i++) {
            yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
              sessionID: info.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
              diff: [],
            })
            yield* Effect.sleep(100)
          }
          for (let i = 0; i < 30 && count.messages === 0; i++) {
            yield* publishLifecycle(info.id, SessionEvent.Prompted.Sync)
            yield* Effect.sleep(100)
          }

          expect(count.messages).toBeGreaterThan(0)
          expect(seen.map((req) => [req.method, req.url])).toContainEqual([
            "POST",
            "https://legacy-share.example.com/api/share/shr_live/sync",
          ])
        }).pipe(Effect.provide(wired(client, trackingSessionLayer(count))))
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
    15_000,
  )

  it.live("remove while disabled does not stall sync after sharing is re-enabled", () =>
    provideTmpdirInstance(
      () => {
        const count = { messages: 0 }
        const seen: HttpClientRequest.HttpClientRequest[] = []
        const client = HttpClient.make((req) => {
          seen.push(req)
          if (req.method === "POST" && req.url.endsWith("/api/share")) {
            return Effect.succeed(
              json(req, {
                id: "shr_toggle",
                url: "https://legacy-share.example.com/share/toggle",
                secret: "sec_shr_toggle",
              }),
            )
          }
          return Effect.succeed(json(req, { ok: true }))
        })
        return Effect.gen(function* () {
          const shareNext = yield* ShareNext.Service
          const bus = yield* Bus.Service
          const session = yield* Session.Service
          const cfg = yield* Config.Service
          const info = yield* session.create({ title: "toggle" })
          yield* seedShare(info.id, "shr_toggle")
          yield* shareNext.init()

          // Unshare while disabled: deletes the local row without any HTTP
          // call. This must not leave watcher-less state behind.
          yield* shareNext.remove(info.id)
          expect(seen).toHaveLength(0)
          expect(share(info.id)).toBeUndefined()

          yield* cfg.update({ share: "manual" })
          expect((yield* cfg.get()).share).toBe("manual")

          yield* shareNext.create(info.id)
          yield* Effect.sleep(1_500)
          const before = seen.length

          for (let i = 0; i < 30 && seen.length === before; i++) {
            yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
              sessionID: info.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
              diff: [],
            })
            yield* Effect.sleep(100)
          }
          for (let i = 0; i < 30 && count.messages === 0; i++) {
            yield* publishLifecycle(info.id, SessionEvent.Prompted.Sync)
            yield* Effect.sleep(100)
          }

          expect(count.messages).toBeGreaterThan(0)
          expect(seen.length).toBeGreaterThan(before)
          expect(seen.map((req) => req.url)).toContain(
            "https://legacy-share.example.com/api/share/shr_toggle/sync",
          )
        }).pipe(Effect.provide(wired(client, trackingSessionLayer(count))))
      },
      { config: { share: "disabled", enterprise: { url: "https://legacy-share.example.com" } } },
    ),
    15_000,
  )

  it.live("retries a failed sync flush and delivers retained data on a later flush", () =>
    provideTmpdirInstance(
      () => {
        let ok = false
        const seen: Array<{ body: string }> = []
        const firstReceived = Promise.withResolvers<void>()
        const secondReceived = Promise.withResolvers<void>()
        const client = HttpClient.make((req) => {
          if (req.url.endsWith("/sync") && req.body._tag === "Uint8Array") {
            seen.push({ body: new TextDecoder().decode(req.body.body) })
            if (seen.length === 1) firstReceived.resolve()
            if (seen.length === 2) secondReceived.resolve()
          }
          return Effect.succeed(json(req, { ok: ok }, ok ? 200 : 500))
        })

        return Effect.gen(function* () {
          const share = yield* ShareNext.Service
          const bus = yield* Bus.Service
          const session = yield* Session.Service
          const info = yield* session.create({ title: "retry target" })
          yield* share.init()
          yield* seedShare(info.id, "shr_retry")
          yield* Effect.sleep(50)

          // First flush fails with a 500 response.
          yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            diff: [
              {
                file: "a.ts",
                patch: "@@ -1,1 +1,1 @@\n-one\n+two\n",
                additions: 1,
                deletions: 1,
                status: "modified",
              },
            ],
          })
          yield* Effect.promise(() => firstReceived.promise).pipe(Effect.timeout("10 seconds"))

          // While the failed payload is queued, a new event merges into it.
          yield* Effect.sleep(200)
          yield* bus.publish(SessionEvent.Updated.Sync, {
            sessionID: info.id,
            timestamp: DateTime.makeUnsafe(Date.now()),
            info: { title: "renamed" },
          })
          yield* Effect.sleep(200)
          ok = true

          // The retried flush delivers both the failed payload and the new data.
          yield* Effect.promise(() => secondReceived.promise).pipe(Effect.timeout("10 seconds"))
          yield* Effect.sleep(500)
          expect(seen).toHaveLength(2)

          const first = JSON.parse(seen[0].body) as { data: Array<{ type: string }> }
          expect(first.data).toHaveLength(1)
          expect(first.data[0].type).toBe("session_diff")

          const second = JSON.parse(seen[1].body) as { data: Array<{ type: string; data: Record<string, unknown> }> }
          expect(second.data.map((item) => item.type).sort()).toEqual(["session", "session_diff"])
          expect(second.data.find((item) => item.type === "session")?.data).toMatchObject({ id: info.id })
        }).pipe(Effect.provide(wired(client)))
      },
      { config: { enterprise: { url: "https://legacy-share.example.com" } } },
    ),
  )

  it.live(
    "leaves the payload queued when every flush attempt fails and delivers it on the next event",
    () =>
      provideTmpdirInstance(
        () => {
          let ok = false
          const seen: Array<{ body: string }> = []
          const client = HttpClient.make((req) => {
            if (req.url.endsWith("/sync") && req.body._tag === "Uint8Array") {
              seen.push({ body: new TextDecoder().decode(req.body.body) })
            }
            return Effect.succeed(json(req, { ok: ok }, ok ? 200 : 500))
          })

          return Effect.gen(function* () {
            const share = yield* ShareNext.Service
            const bus = yield* Bus.Service
            const session = yield* Session.Service
            const info = yield* session.create({ title: "exhausted target" })
            yield* share.init()
            yield* seedShare(info.id, "shr_exhausted")
            yield* Effect.sleep(50)

            yield* bus.publish(SessionEvent.DiffUpdated.Sync, {
              sessionID: info.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
              diff: [
                {
                  file: "a.ts",
                  patch: "@@ -1,1 +1,1 @@\n-one\n+two\n",
                  additions: 1,
                  deletions: 1,
                  status: "modified",
                },
              ],
            })

            // Initial flush plus all bounded retries fail; no further events arrive.
            yield* Effect.sleep(RETRY_DELAYS_TOTAL_MS + 2500)
            expect(seen).toHaveLength(1 + RETRY_DELAYS_MS.length)
            expect(new Set(seen.map((item) => item.body)).size).toBe(1)

            // The payload is still queued: the next event flushes it merged.
            ok = true
            yield* bus.publish(SessionEvent.Updated.Sync, {
              sessionID: info.id,
              timestamp: DateTime.makeUnsafe(Date.now()),
              info: { title: "renamed" },
            })
            yield* Effect.sleep(1500)
            expect(seen).toHaveLength(2 + RETRY_DELAYS_MS.length)
            const last = JSON.parse(seen.at(-1)!.body) as { data: Array<{ type: string }> }
            expect(last.data.map((item) => item.type).sort()).toEqual(["session", "session_diff"])

            // Success removed the queue entry: no further re-sends.
            yield* Effect.sleep(1500)
            expect(seen).toHaveLength(2 + RETRY_DELAYS_MS.length)
          }).pipe(Effect.provide(wired(client)))
        },
        { config: { enterprise: { url: "https://legacy-share.example.com" } } },
      ),
    30_000,
  )

  const expectMissingToken = <A>(effect: Effect.Effect<A, unknown>) =>
    Effect.flip(effect).pipe(
      Effect.map((error) => {
        expect(error).toBeInstanceOf(ShareNext.MissingTokenError)
        if (error instanceof ShareNext.MissingTokenError) {
          expect(error.message).toContain("No active account token")
        }
      }),
    )

  it.live("request fails with a typed MissingTokenError when the account has no token", () =>
    provideTmpdirInstance(() =>
      ShareNext.Service.use((svc) => expectMissingToken(svc.request())).pipe(Effect.provide(noToken(none))),
    ),
  )

  it.live("url fails with a typed MissingTokenError when the account has no token", () =>
    provideTmpdirInstance(() =>
      ShareNext.Service.use((svc) => expectMissingToken(svc.url())).pipe(Effect.provide(noToken(none))),
    ),
  )

  it.live("create fails with a typed MissingTokenError when the account has no token", () =>
    provideTmpdirInstance(() =>
      ShareNext.Service.use((svc) => expectMissingToken(svc.create(SessionID.make("ses_no_token_create")))).pipe(
        Effect.provide(noToken(none)),
      ),
    ),
  )

  it.live("remove fails with a typed MissingTokenError when the account has no token", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((svc) => svc.create({ title: "no-token remove" }))
        yield* seedShare(session.id, "shr_no_token")
        yield* ShareNext.Service.use((svc) => expectMissingToken(svc.remove(session.id)))
      }).pipe(Effect.provide(noToken(none))),
    ),
  )
})
