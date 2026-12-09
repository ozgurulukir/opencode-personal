/**
 * Shared contract for the two credential stores (v1 `auth.json`, v2
 * `auth-v2.json`). They duplicate the same safety invariants by hand, and
 * their fix history (#684 → #703 → #709 → #712) shows each invariant being
 * repaired store-by-store. Pinning them here catches drift mechanically
 * until the stores converge or v2 is deleted.
 */
import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { Global } from "@opencode-ai/core/global"
import { Auth } from "../../src/auth"
import { ApiKeyCredential, AuthV2, ServiceID } from "../../src/v2/auth"

interface Adapter {
  name: string
  file: string
  /** Remove the store file (and any leftover temp dir). */
  reset: () => Promise<void>
  /** Persist one entry through the store's public write API. */
  write: (key: string, secret: string) => Promise<void>
  /** Keys visible through the store's read API. */
  keys: () => Promise<string[]>
  /** Raw on-disk JSON. */
  raw: () => Promise<unknown>
  /** Seed one decodable and one undecodable entry; return their keys. */
  seedMixed: () => Promise<{ valid: string; invalid: string }>
}

const v1File = path.join(Global.Path.data, "auth.json")
const runV1 = <A>(fn: (auth: Auth.Interface) => Effect.Effect<A, Auth.AuthError>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* Auth.Service
        return yield* fn(auth)
      }).pipe(Effect.provide(Auth.defaultLayer)),
    ),
  )

const v1: Adapter = {
  name: "v1 auth.json",
  file: v1File,
  reset: () => fs.rm(v1File, { force: true }),
  write: (key, secret) => runV1((auth) => auth.set(key, { type: "api", key: secret })),
  keys: () => runV1((auth) => auth.all()).then((all) => Object.keys(all)),
  raw: () => fs.readFile(v1File, "utf8").then(JSON.parse),
  seedMixed: async () => {
    await fs.writeFile(v1File, JSON.stringify({ good: { type: "api", key: "sk-good" }, bad: { type: "api" } }))
    return { valid: "good", invalid: "bad" }
  },
}

const v2File = path.join(Global.Path.data, "auth-v2.json")
const runV2 = <A>(fn: (auth: AuthV2.Interface) => Effect.Effect<A, AuthV2.AuthError>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* AuthV2.Service
        return yield* fn(auth)
      }).pipe(Effect.provide(AuthV2.defaultLayer)),
    ),
  )

const v2: Adapter = {
  name: "v2 auth-v2.json",
  file: v2File,
  reset: () => fs.rm(v2File, { force: true }),
  write: (key, secret) =>
    runV2((auth) =>
      auth
        .create({
          serviceID: ServiceID.make(key),
          credential: new ApiKeyCredential({ type: "api", key: secret }),
        })
        .pipe(Effect.asVoid),
    ),
  keys: () => runV2((auth) => auth.all()).then((all) => all.map((account) => String(account.serviceID))),
  raw: () => fs.readFile(v2File, "utf8").then(JSON.parse),
  seedMixed: async () => {
    await fs.writeFile(
      v2File,
      JSON.stringify({
        version: 2,
        accounts: {
          acc_good: {
            id: "acc_good",
            serviceID: "good",
            description: "ok",
            credential: { type: "api", key: "sk-good" },
          },
          acc_bad: { id: "acc_bad", serviceID: "bad", description: "bad", credential: { type: "api" } },
        },
        active: {},
      }),
    )
    return { valid: "good", invalid: "bad" }
  },
}

function credentialStoreContract(adapter: Adapter) {
  describe(`${adapter.name} credential store contract`, () => {
    test("drops undecodable entries on read", async () => {
      await adapter.reset()
      const { valid, invalid } = await adapter.seedMixed()

      const keys = await adapter.keys()
      expect(keys).toContain(valid)
      expect(keys).not.toContain(invalid)
    })

    test("reads honor OPENCODE_AUTH_CONTENT while writes never persist it", async () => {
      await adapter.reset()
      await adapter.write("disk-keep", "sk-keep")

      const previous = process.env.OPENCODE_AUTH_CONTENT
      process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ "env-secret": { type: "api", key: "sk-env" } })
      try {
        expect(await adapter.keys()).toContain("env-secret")
        await adapter.write("disk-new", "sk-new")
        expect(JSON.stringify(await adapter.raw())).not.toContain("sk-env")
      } finally {
        if (previous === undefined) delete process.env.OPENCODE_AUTH_CONTENT
        else process.env.OPENCODE_AUTH_CONTENT = previous
      }

      const keys = await adapter.keys()
      expect(keys).toContain("disk-keep")
      expect(keys).toContain("disk-new")
      expect(keys).not.toContain("env-secret")
    })

    test("concurrent writes are serialized and none are lost", async () => {
      await adapter.reset()
      const names = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]

      await Promise.all(names.map((name) => adapter.write(name, `sk-${name}`)))

      const keys = await adapter.keys()
      for (const name of names) expect(keys).toContain(name)
    }, 15_000)

    test("writes the store atomically with 0600 permissions", async () => {
      await adapter.reset()
      await adapter.write("perm", "sk-perm")

      const stat = await fs.stat(adapter.file)
      expect(stat.mode & 0o777).toBe(0o600)
    })
  })
}

credentialStoreContract(v1)
credentialStoreContract(v2)
