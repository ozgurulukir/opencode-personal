import path from "path"
import { Effect, Layer, Option, Schema, Context, SynchronizedRef } from "effect"
import { Identifier } from "@opencode-ai/core/util/identifier"
import { NonNegativeInt, withStatics } from "@opencode-ai/core/schema"
import { Global } from "@opencode-ai/core/global"
import { AppFileSystem } from "@opencode-ai/core/filesystem"
import { Flock } from "@opencode-ai/core/util/flock"
import * as Log from "@opencode-ai/core/util/log"
import { isRecord } from "@/util/record"

const AccountID = Schema.String.pipe(
  Schema.brand("AccountID"),
  withStatics((schema) => ({ create: () => schema.make("acc_" + Identifier.ascending()) })),
)
export type AccountID = typeof AccountID.Type

export const ServiceID = Schema.String.pipe(Schema.brand("ServiceID"))
export type ServiceID = typeof ServiceID.Type

export class OAuthCredential extends Schema.Class<OAuthCredential>("AuthV2.OAuthCredential")({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  access: Schema.String,
  expires: NonNegativeInt,
}) {}

export class ApiKeyCredential extends Schema.Class<ApiKeyCredential>("AuthV2.ApiKeyCredential")({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}) {}

export const Credential = Schema.Union([OAuthCredential, ApiKeyCredential])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({
    identifier: "AuthV2.Credential",
  })
export type Credential = Schema.Schema.Type<typeof Credential>

export class Account extends Schema.Class<Account>("AuthV2.Account")({
  id: AccountID,
  serviceID: ServiceID,
  description: Schema.String,
  credential: Credential,
}) {}

export class AuthFileWriteError extends Schema.TaggedError<AuthFileWriteError>()("AuthV2.FileWriteError", {
  operation: Schema.Union([Schema.Literal("migrate"), Schema.Literal("write")]),
  cause: Schema.Defect(),
}) {}

/**
 * Env-supplied credentials (`OPENCODE_AUTH_CONTENT`) are intentionally
 * read-only: persisting them would copy secrets to disk and shadow accounts
 * that only exist on disk. Writes that target an env-only account fail loudly
 * instead of reporting success while changing nothing.
 */
export class AuthEnvOnlyWriteError extends Schema.TaggedError<AuthEnvOnlyWriteError>()(
  "AuthV2.EnvOnlyWriteError",
  {
    operation: Schema.Union([Schema.Literal("update"), Schema.Literal("activate"), Schema.Literal("remove")]),
    accountID: Schema.String,
    message: Schema.String,
  },
) {}

export type AuthError = AuthFileWriteError | AuthEnvOnlyWriteError

interface Writable {
  version: 2
  accounts: Record<string, Account>
  active: Record<string, AccountID>
}

const decodeV1 = Schema.decodeUnknownOption(Schema.Record(Schema.String, Credential))
const decodeCredential = Schema.decodeUnknownOption(Credential)

function migrate(old: Record<string, unknown>): Writable {
  const accounts: Record<string, Account> = {}
  const active: Record<string, AccountID> = {}
  for (const [serviceID, value] of Object.entries(old)) {
    const decoded = Option.getOrElse(decodeV1({ [serviceID]: value }), () => ({}))
    const parsed = (decoded as Record<string, Credential>)[serviceID]
    if (!parsed) continue
    const id = Identifier.ascending()
    const accountID = AccountID.make(id)
    const brandedServiceID = ServiceID.make(serviceID)
    accounts[id] = new Account({
      id: accountID,
      serviceID: brandedServiceID,
      description: "default",
      credential: parsed,
    })
    active[brandedServiceID] = accountID
  }
  return { version: 2, accounts, active }
}

export interface Interface {
  readonly get: (accountID: AccountID) => Effect.Effect<Account | undefined, AuthError>
  readonly all: () => Effect.Effect<Account[], AuthError>
  readonly create: (input: {
    serviceID: ServiceID
    credential: Credential
    description?: string
    active?: boolean
  }) => Effect.Effect<Account, AuthError>
  readonly update: (
    accountID: AccountID,
    updates: Partial<Pick<Account, "description" | "credential">>,
  ) => Effect.Effect<void, AuthError>
  readonly remove: (accountID: AccountID) => Effect.Effect<void, AuthError>
  readonly activate: (accountID: AccountID) => Effect.Effect<void, AuthError>
  readonly active: (serviceID: ServiceID) => Effect.Effect<Account | undefined, AuthError>
  readonly forService: (serviceID: ServiceID) => Effect.Effect<Account[], AuthError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Auth") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fsys = yield* AppFileSystem.Service
    const global = yield* Global.Service
    const file = path.join(global.data, "auth-v2.json")

    // Whether reads are currently served from OPENCODE_AUTH_CONTENT. Writes
    // always target the disk store; this flag only controls whether the
    // in-memory read view is updated after a write.
    let envOverride = false

    // Atomic write through a unique sibling temp file created with mode 0600,
    // so concurrent readers never observe truncated JSON and the secret is
    // never briefly readable by other local users.
    const writeFile = (operation: "migrate" | "write", data: Writable) =>
      fsys.writeJsonAtomic(file, data, 0o600).pipe(
        Effect.mapError((cause) => new AuthFileWriteError({ operation, cause })),
      )

    const envOnly = (operation: "update" | "activate" | "remove", accountID: AccountID) =>
      new AuthEnvOnlyWriteError({
        operation,
        accountID,
        message:
          `Cannot ${operation} account ${accountID} because it comes from OPENCODE_AUTH_CONTENT. ` +
          `To fix, unset OPENCODE_AUTH_CONTENT or change the account in that variable.`,
      })

    // Serialize whole-file read-modify-write across concurrent writers (CLI
    // login vs server-side OAuth refresh): unlocked writers interleave and the
    // last write silently drops the other writer's change.
    const locked = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* Flock.effect(file)
          return yield* effect
        }),
      )

    // OPENCODE_AUTH_CONTENT is produced from the v1 store
    // (`Record<serviceID, Info>`) but callers may also hand us a v2 store.
    // Accept both, and reject anything else so the read view is always a
    // well-formed Writable (the env-only write guards index into it).
    const parseEnv = (): Writable | undefined => {
      if (!process.env.OPENCODE_AUTH_CONTENT) return undefined
      try {
        const parsed: unknown = JSON.parse(process.env.OPENCODE_AUTH_CONTENT)
        if (!isRecord(parsed)) {
          Log.Default.warn("ignoring OPENCODE_AUTH_CONTENT because it is not a JSON object")
          return undefined
        }
        if (parsed.version === 2) {
          if (!isRecord(parsed.accounts) || !isRecord(parsed.active)) {
            Log.Default.warn("ignoring OPENCODE_AUTH_CONTENT because it is not a valid v2 store")
            return undefined
          }
          // Shape checked above; entries are validated on read like disk accounts.
          return parsed as unknown as Writable
        }
        return migrate(parsed)
      } catch {
        // Never log the parse error: its message echoes a prefix of the
        // input, which is the serialized credential store.
        Log.Default.warn("failed to parse OPENCODE_AUTH_CONTENT, falling back to auth-v2.json")
        return undefined
      }
    }

    const load: () => Effect.Effect<Writable, AuthError> = Effect.fnUntraced(function* () {
      const fromEnv = parseEnv()
      if (fromEnv) {
        envOverride = true
        return fromEnv
      }

      const raw = yield* fsys.readJson(file).pipe(Effect.orElseSucceed(() => null))

      if (!raw || typeof raw !== "object") return { version: 2, accounts: {}, active: {} }

      if ("version" in raw && raw.version === 2) return raw as Writable

      return yield* locked(
        Effect.gen(function* () {
          // Re-read under the lock: a concurrent process may have migrated the
          // same v1 store already, and we must adopt its account IDs instead of
          // overwriting them with a second migration.
          const current = yield* fsys.readJson(file).pipe(Effect.orElseSucceed(() => null))
          if (current && typeof current === "object" && "version" in current && current.version === 2)
            return current as Writable
          const migrated = migrate((current ?? raw) as Record<string, unknown>)
          yield* writeFile("migrate", migrated)
          return migrated
        }),
      )
    })

    // Reads-effect writes must never use the OPENCODE_AUTH_CONTENT view: the
    // env override is ephemeral, so persisting it would copy secrets to disk
    // and shadow/overwrite accounts that only exist on disk. Only a missing
    // file is equivalent to an empty store; other read failures propagate.
    const readDisk = Effect.fnUntraced(function* () {
      const raw = yield* fsys.readJson(file).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
        Effect.mapError((cause) => new AuthFileWriteError({ operation: "write", cause })),
      )
      if (raw === undefined) return { version: 2, accounts: {}, active: {} } satisfies Writable
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return yield* new AuthFileWriteError({
          operation: "write",
          cause: new Error(
            `Cannot update credentials because ${file} does not contain a JSON object. To fix, repair or delete it.`,
          ),
        })
      }
      const store = raw as Record<string, unknown>
      if (store.version === 2) {
        if (!isRecord(store.accounts) || !isRecord(store.active)) {
          return yield* new AuthFileWriteError({
            operation: "write",
            cause: new Error(
              `Cannot update credentials because ${file} has an invalid v2 store. To fix, repair or delete it.`,
            ),
          })
        }
        return raw as Writable
      }
      return migrate(store)
    })

    const state = SynchronizedRef.makeUnsafe(yield* load())

    const decodeAccount = Schema.decodeUnknownOption(Account)
    // The store is raw disk JSON: never hand out entries that do not decode to
    // a valid Account. Invalid entries are dropped (with a warning) exactly
    // like the v1 store, instead of surfacing as typed-but-invalid objects.
    const validAccounts = (accounts: Record<string, Account>): Record<string, Account> => {
      const out: Record<string, Account> = {}
      for (const [id, value] of Object.entries(accounts)) {
        const decoded = decodeAccount(value)
        if (Option.isSome(decoded)) out[id] = decoded.value
        else Log.Default.warn(`dropping invalid auth-v2 account ${id}`)
      }
      return out
    }

    const result: Interface = {
      get: Effect.fn("AuthV2.get")(function* (accountID) {
        return validAccounts((yield* SynchronizedRef.get(state)).accounts)[accountID]
      }),

      all: Effect.fn("AuthV2.all")(function* () {
        return Object.values(validAccounts((yield* SynchronizedRef.get(state)).accounts))
      }),

      active: Effect.fn("AuthV2.active")(function* (serviceID) {
        const data = yield* SynchronizedRef.get(state)
        const accounts = validAccounts(data.accounts)
        const activeID = data.active[serviceID]
        if (activeID) {
          const activeAccount = accounts[activeID]
          if (activeAccount) return activeAccount
        }
        for (const account of Object.values(accounts)) {
          if (account.serviceID === serviceID) return account
        }
        return undefined
      }),

      forService: Effect.fn("AuthV2.list")(function* (serviceID) {
        return Object.values(validAccounts((yield* SynchronizedRef.get(state)).accounts)).filter(
          (a) => a.serviceID === serviceID,
        )
      }),

      create: Effect.fn("AuthV2.add")(function* (input) {
        return yield* SynchronizedRef.modifyEffect(
          state,
          Effect.fnUntraced(function* (current) {
            return yield* locked(
              Effect.gen(function* () {
                const data = yield* readDisk()
                const account = new Account({
                  id: AccountID.make(Identifier.ascending()),
                  serviceID: input.serviceID,
                  description: input.description ?? "default",
                  credential: input.credential,
                })
                const next = {
                  ...data,
                  accounts: { ...data.accounts, [account.id]: account },
                  active:
                    (input.active ?? Object.values(data.accounts).every((a) => a.serviceID !== input.serviceID))
                      ? { ...data.active, [input.serviceID]: account.id }
                      : data.active,
                }

                yield* writeFile("write", next)
                return [account, envOverride ? current : next] as const
              }),
            )
          }),
        )
      }),

      update: Effect.fn("AuthV2.update")(function* (accountID, updates) {
        yield* SynchronizedRef.modifyEffect(
          state,
          Effect.fnUntraced(function* (current) {
            return yield* locked(
              Effect.gen(function* () {
                const data = yield* readDisk()
                const existing = data.accounts[accountID]
                if (!existing) {
                  if (envOverride && current.accounts[accountID]) return yield* envOnly("update", accountID)
                  return [undefined, current] as const
                }

                // Accounts loaded from disk hold plain JSON, so decode before
                // constructing the typed Account. A malformed credential is a
                // typed write failure, not an uncaught defect.
                const decoded = decodeCredential(existing.credential)
                const credential = updates.credential ?? (Option.isSome(decoded) ? decoded.value : undefined)
                if (!credential) {
                  return yield* new AuthFileWriteError({
                    operation: "write",
                    cause: new Error(
                      `Cannot update account ${accountID} because its stored credential is invalid. To fix, repair or delete ${file}.`,
                    ),
                  })
                }

                const next = {
                  ...data,
                  accounts: {
                    ...data.accounts,
                    [accountID]: new Account({
                      id: accountID,
                      serviceID: existing.serviceID,
                      description: updates.description ?? existing.description,
                      credential,
                    }),
                  },
                }

                yield* writeFile("write", next)
                return [undefined, envOverride ? current : next] as const
              }),
            )
          }),
        )
      }),

      remove: Effect.fn("AuthV2.remove")(function* (accountID) {
        yield* SynchronizedRef.modifyEffect(
          state,
          Effect.fnUntraced(function* (current) {
            return yield* locked(
              Effect.gen(function* () {
                const data = yield* readDisk()
                const existing = data.accounts[accountID]
                if (!existing) {
                  if (envOverride && current.accounts[accountID]) return yield* envOnly("remove", accountID)
                  return [undefined, current] as const
                }

                const accounts = { ...data.accounts }
                const active = { ...data.active }
                if (active[existing.serviceID] === accountID) delete active[existing.serviceID]
                delete accounts[accountID]

                const next = { ...data, accounts, active }
                yield* writeFile("write", next)
                return [undefined, envOverride ? current : next] as const
              }),
            )
          }),
        )
      }),

      activate: Effect.fn("AuthV2.activate")(function* (accountID) {
        yield* SynchronizedRef.modifyEffect(
          state,
          Effect.fnUntraced(function* (current) {
            return yield* locked(
              Effect.gen(function* () {
                const data = yield* readDisk()
                const account = data.accounts[accountID]
                if (!account) {
                  if (envOverride && current.accounts[accountID]) return yield* envOnly("activate", accountID)
                  return [undefined, current] as const
                }

                const next = { ...data, active: { ...data.active, [account.serviceID]: accountID } }
                yield* writeFile("write", next)
                return [undefined, envOverride ? current : next] as const
              }),
            )
          }),
        )
      }),
    }

    return Service.of(result)
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(AppFileSystem.defaultLayer), Layer.provide(Global.defaultLayer))

export * as AuthV2 from "./auth"
