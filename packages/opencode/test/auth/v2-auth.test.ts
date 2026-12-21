import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { Cause, Effect, Exit, FileSystem, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { AuthV2, ServiceID, ApiKeyCredential, type AccountID } from "../../src/v2/auth"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const node = CrossSpawnSpawner.defaultLayer
const it = testEffect(Layer.mergeAll(AuthV2.defaultLayer, node))
const file = path.join(Global.Path.data, "auth-v2.json")

const diskStore = {
  version: 2,
  accounts: {
    acc_disk: {
      id: "acc_disk",
      serviceID: "service-a",
      description: "disk",
      credential: { type: "api", key: "sk-disk" },
    },
  },
  active: { "service-a": "acc_disk" },
}

const envStore = {
  version: 2,
  accounts: {
    acc_env: {
      id: "acc_env",
      serviceID: "service-a",
      description: "env",
      credential: { type: "api", key: "sk-env" },
    },
  },
  active: { "service-a": "acc_env" },
}

async function withEnv<T>(content: string, fn: () => Promise<T>) {
  const previous = process.env.OPENCODE_AUTH_CONTENT
  process.env.OPENCODE_AUTH_CONTENT = content
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_AUTH_CONTENT
    else process.env.OPENCODE_AUTH_CONTENT = previous
  }
}

const withService = <A>(fn: (auth: AuthV2.Interface) => Effect.Effect<A, AuthV2.AuthError>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* AuthV2.Service
      return yield* fn(auth)
    }).pipe(Effect.provide(AuthV2.defaultLayer)),
  ).pipe(Effect.runPromise)

beforeEach(async () => {
  delete process.env.OPENCODE_AUTH_CONTENT
  await fs.rm(file, { force: true })
  await fs.rm(`${file}.tmp`, { recursive: true, force: true })
})

afterEach(async () => {
  delete process.env.OPENCODE_AUTH_CONTENT
  await fs.rm(file, { force: true })
  await fs.rm(`${file}.tmp`, { recursive: true, force: true })
})

describe("AuthV2", () => {
  it.live("active finds active account when specified", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* AuthV2.Service
        const serviceA = ServiceID.make("service-a")

        const account1 = yield* auth.create({
          serviceID: serviceA,
          credential: new ApiKeyCredential({ type: "api", key: "key-1" }),
          description: "account 1",
          active: true,
        })

        const account2 = yield* auth.create({
          serviceID: serviceA,
          credential: new ApiKeyCredential({ type: "api", key: "key-2" }),
          description: "account 2",
          active: false,
        })

        const activeAcc = yield* auth.active(serviceA)
        expect(activeAcc).toBeDefined()
        expect(activeAcc?.id).toBe(account1.id)

        yield* auth.activate(account2.id)

        const newActive = yield* auth.active(serviceA)
        expect(newActive?.id).toBe(account2.id)
      }),
    ),
  )

  it.live("active falls back to first matching account if active pointer is invalid or omitted", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* AuthV2.Service
        const serviceB = ServiceID.make("service-b")

        const account1 = yield* auth.create({
          serviceID: serviceB,
          credential: new ApiKeyCredential({ type: "api", key: "key-1" }),
          description: "account 1",
          active: false,
        })

        const activeAcc = yield* auth.active(serviceB)
        expect(activeAcc).toBeDefined()
        expect(activeAcc?.id).toBe(account1.id)
      }),
    ),
  )

  it.live("active returns undefined when no accounts exist for service", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const auth = yield* AuthV2.Service
        const serviceC = ServiceID.make("service-c")

        const activeAcc = yield* auth.active(serviceC)
        expect(activeAcc).toBeUndefined()
      }),
    ),
  )

  test("create and update never persist OPENCODE_AUTH_CONTENT entries", async () => {
    await fs.writeFile(file, JSON.stringify(diskStore))

    await withEnv(JSON.stringify(envStore), () =>
      withService((auth) =>
        Effect.gen(function* () {
          yield* auth.create({
            serviceID: ServiceID.make("service-b"),
            credential: new ApiKeyCredential({ type: "api", key: "sk-new" }),
          })
          yield* auth.update("acc_disk" as AccountID, { description: "renamed" })

          // Reads keep the env override; writes only touch the disk store.
          const visible = yield* auth.all()
          expect(visible.map((account) => String(account.id))).toEqual(["acc_env"])
        }),
      ),
    )

    const raw = JSON.parse(await fs.readFile(file, "utf-8"))
    expect(raw.accounts.acc_env).toBeUndefined()
    expect(raw.accounts.acc_disk.description).toBe("renamed")
    expect(raw.active["service-a"]).toBe("acc_disk")
    const accounts = Object.values(raw.accounts) as Array<{ credential: { key?: string } }>
    expect(accounts.some((account) => account.credential.key === "sk-new")).toBe(true)
  })

  test("remove and activate never persist OPENCODE_AUTH_CONTENT entries", async () => {
    const seeded = {
      version: 2,
      accounts: {
        ...diskStore.accounts,
        acc_alt: {
          id: "acc_alt",
          serviceID: "service-a",
          description: "alt",
          credential: { type: "api", key: "sk-alt" },
        },
        acc_drop: {
          id: "acc_drop",
          serviceID: "service-b",
          description: "drop",
          credential: { type: "api", key: "sk-drop" },
        },
      },
      active: { "service-a": "acc_alt" },
    }
    await fs.writeFile(file, JSON.stringify(seeded))

    await withEnv(JSON.stringify(envStore), () =>
      withService((auth) =>
        Effect.gen(function* () {
          yield* auth.remove("acc_drop" as AccountID)
          yield* auth.activate("acc_disk" as AccountID)
        }),
      ),
    )

    const raw = JSON.parse(await fs.readFile(file, "utf-8"))
    expect(raw.accounts.acc_env).toBeUndefined()
    expect(raw.accounts.acc_drop).toBeUndefined()
    expect(raw.accounts.acc_disk).toBeDefined()
    expect(raw.accounts.acc_alt).toBeDefined()
    expect(raw.active["service-a"]).toBe("acc_disk")
  })

  test("writes fail instead of clobbering a malformed auth store", async () => {
    for (const content of ["null", '{"version":2}', "{not json"]) {
      await fs.writeFile(file, content)

      const exit = await withService((auth) =>
        auth
          .create({
            serviceID: ServiceID.make("service-x"),
            credential: new ApiKeyCredential({ type: "api", key: "sk-x" }),
          })
          .pipe(Effect.exit),
      )

      expect(Exit.isFailure(exit)).toBe(true)
      expect(await fs.readFile(file, "utf-8")).toBe(content)
    }
  })

  test("invalid entries are dropped from reads instead of surfacing as Accounts", async () => {
    await fs.writeFile(
      file,
      JSON.stringify({
        version: 2,
        accounts: {
          acc_ok: {
            id: "acc_ok",
            serviceID: "service-a",
            description: "ok",
            credential: { type: "api", key: "sk-ok" },
          },
          acc_bad: { id: "acc_bad", serviceID: "service-a", description: "bad", credential: { type: "api" } },
          acc_wrong: "not-an-account",
        },
        active: { "service-a": "acc_bad" },
      }),
    )

    const result = await withService((auth) =>
      Effect.gen(function* () {
        return {
          all: yield* auth.all(),
          active: yield* auth.active(ServiceID.make("service-a")),
          get: yield* auth.get("acc_bad" as AccountID),
        }
      }),
    )

    expect(result.all.map((account) => String(account.id))).toEqual(["acc_ok"])
    expect(String(result.active?.id)).toBe("acc_ok")
    expect(result.get).toBeUndefined()
  })

  test("update, activate, and remove fail for env-only accounts without touching disk", async () => {
    await withEnv(JSON.stringify(envStore), () =>
      withService((auth) =>
        Effect.gen(function* () {
          const operations = [
            () => auth.update("acc_env" as AccountID, { description: "renamed" }),
            () => auth.activate("acc_env" as AccountID),
            () => auth.remove("acc_env" as AccountID),
          ]

          for (const operation of operations) {
            const tag = yield* operation().pipe(
              Effect.match({
                onFailure: (error) => error._tag,
                onSuccess: () => "success",
              }),
            )
            expect(tag).toBe("AuthV2.EnvOnlyWriteError")
          }

          // The env view is unchanged and nothing was persisted.
          const visible = yield* auth.all()
          expect(visible.map((account) => String(account.id))).toEqual(["acc_env"])
        }),
      ),
    )

    const persisted = await fs.access(file).then(
      () => true,
      () => false,
    )
    expect(persisted).toBe(false)
  })

  test("env-only detection works with the v1-shaped OPENCODE_AUTH_CONTENT producer", async () => {
    // workspace.ts serializes the v1 Auth.all() record, not a v2 store.
    await withEnv(JSON.stringify({ "service-a": { type: "api", key: "sk-env" } }), () =>
      withService((auth) =>
        Effect.gen(function* () {
          const accounts = yield* auth.all()
          expect(accounts).toHaveLength(1)
          const tag = yield* auth
            .update(accounts[0]!.id, { description: "renamed" })
            .pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "success" }))
          expect(tag).toBe("AuthV2.EnvOnlyWriteError")
        }),
      ),
    )
  })

  test("malformed OPENCODE_AUTH_CONTENT does not leak its content into logs", async () => {
    await Log.init({ print: false, dev: true })
    const secret = "ghp_secretToken12345"
    await withEnv(secret, () => withService((auth) => auth.all()))
    let content = ""
    for (let attempt = 0; attempt < 50; attempt++) {
      content = await fs.readFile(Log.file(), "utf8").catch(() => "")
      if (content.includes("failed to parse OPENCODE_AUTH_CONTENT")) break
      await Bun.sleep(100)
    }
    expect(content).toContain("failed to parse OPENCODE_AUTH_CONTENT")
    expect(content).not.toContain(secret)
  })

  test("an invalid OPENCODE_AUTH_CONTENT falls back to the disk store", async () => {
    await fs.writeFile(file, JSON.stringify(diskStore))
    await withEnv("[]", () =>
      withService((auth) =>
        Effect.gen(function* () {
          const accounts = yield* auth.all()
          expect(accounts.map((account) => String(account.id))).toEqual(["acc_disk"])
        }),
      ),
    )
  })

  test("concurrent writers on separate layer instances do not lose accounts", async () => {
    await fs.writeFile(file, JSON.stringify({ version: 2, accounts: {}, active: {} }))
    const services = Array.from({ length: 8 }, (_, i) => `service-${i}`)

    const create = (service: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const auth = yield* AuthV2.Service
          yield* auth.create({
            serviceID: ServiceID.make(service),
            credential: new ApiKeyCredential({ type: "api", key: `sk-${service}` }),
          })
        }).pipe(Effect.provide(AuthV2.defaultLayer)),
      ).pipe(Effect.runPromise)

    await Promise.all(services.map(create))

    const persisted = JSON.parse(await fs.readFile(file, "utf-8")) as {
      accounts: Record<string, unknown>
    }
    expect(Object.keys(persisted.accounts)).toHaveLength(services.length)
  }, 15_000)

  test("a failed atomic write leaves the existing store intact and no temp file", async () => {
    await fs.writeFile(file, JSON.stringify(diskStore))

    // Fail only the rename so the temp file has already been written; this
    // exercises cleanup after a partial atomic write. The override goes on the
    // underlying FileSystem service because writeJsonAtomic closes over it.
    const failingRenameFs = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const base = yield* FileSystem.FileSystem
        return FileSystem.FileSystem.of({
          ...base,
          rename: () => Effect.die(new Error("simulated rename failure")),
        })
      }),
    ).pipe(Layer.provide(NodeFileSystem.layer))
    const appFs = AppFileSystem.layer.pipe(Layer.provide(failingRenameFs))
    const layer = AuthV2.layer.pipe(Layer.provide(appFs), Layer.provide(Global.defaultLayer))

    const exit = await Effect.scoped(
      Effect.gen(function* () {
        const auth = yield* AuthV2.Service
        return yield* auth
          .create({
            serviceID: ServiceID.make("service-b"),
            credential: new ApiKeyCredential({ type: "api", key: "sk-new" }),
          })
          .pipe(Effect.exit)
      }),
    ).pipe(Effect.provide(layer), Effect.runPromise)

    expect(Exit.isFailure(exit)).toBe(true)
    expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain("simulated rename failure")
    expect(JSON.parse(await fs.readFile(file, "utf-8"))).toEqual(diskStore)
    const leftovers = (await fs.readdir(Global.Path.data)).filter(
      (name) => name.includes("auth-v2.json") && name.endsWith(".tmp"),
    )
    expect(leftovers).toEqual([])
  })
})
