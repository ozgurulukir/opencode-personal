import { Effect, Layer } from "effect"
import { describe, expect } from "bun:test"
import { Config } from "@/config/config"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { SessionShare } from "@/share/session"
import { ShareNext } from "@/share/share-next"
import { SyncEvent } from "@/sync"
import { testEffect } from "../lib/effect"

const MISSING = new ShareNext.MissingTokenError({ message: "No active account token available for sharing" })
const MESSAGE = "Cannot share without an active account token. Sign in to an account first."

const deps = Layer.mergeAll(
  Layer.mock(ShareNext.Service, {
    create: () => Effect.fail(MISSING),
    remove: () => Effect.fail(MISSING),
  }),
  Layer.mock(Session.Service, {}),
  Layer.mock(Config.Service, { get: () => Effect.succeed({} as Config.Info) }),
  Layer.mock(SyncEvent.Service, {}),
)

const it = testEffect(SessionShare.layer.pipe(Layer.provide(deps)))

describe("SessionShare account errors", () => {
  it.live("share translates a missing token into a typed account error", () =>
    Effect.gen(function* () {
      const share = yield* SessionShare.Service
      const error = yield* Effect.flip(share.share(SessionID.make("ses_missing_token")))

      if (!(error instanceof SessionShare.ShareAccountError)) throw error
      expect(error.message).toBe(MESSAGE)
    }),
  )

  it.live("unshare translates a missing token into a typed account error", () =>
    Effect.gen(function* () {
      const share = yield* SessionShare.Service
      const error = yield* Effect.flip(share.unshare(SessionID.make("ses_missing_token")))

      if (!(error instanceof SessionShare.ShareAccountError)) throw error
      expect(error.message).toBe(MESSAGE)
    }),
  )
})
