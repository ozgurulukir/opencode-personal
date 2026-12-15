#!/usr/bin/env bun
import { fileURLToPath } from "url"

const dir = fileURLToPath(new URL("..", import.meta.url))
process.chdir(dir)

import { $ } from "bun"
import path from "path"

import { dedupeConfigTypes, renameEncodedNames, restorePermissionConfig, useCanonicalConfigParam } from "./postgen.ts"

import { createClient } from "@hey-api/openapi-ts"

const opencode = path.resolve(dir, "../../opencode")

await $`bun dev generate > ${dir}/openapi.json`.cwd(opencode)

await createClient({
  input: "./openapi.json",
  output: {
    path: "./src/v2/gen",
    tsConfigPath: path.join(dir, "tsconfig.json"),
    clean: true,
  },
  plugins: [
    {
      name: "@hey-api/typescript",
      exportFromIndex: false,
    },
    {
      name: "@hey-api/sdk",
      instance: "OpencodeClient",
      exportFromIndex: false,
      auth: false,
      paramsStructure: "flat",
    },
    {
      name: "@hey-api/client-fetch",
      exportFromIndex: false,
      baseUrl: "http://localhost:4096",
    },
  ],
})

await $`bun prettier --write src/v2`

// Post-generation patch: fix data-style error return in the regenerated v2 client.
// (The legacy v1 generation was removed during SDK consolidation; there is now a
// single generated client under src/v2/gen.)
for (const genDir of ["src/v2/gen"] as const) {
  const clientFile = path.join(dir, genDir, "client", "client.gen.ts")
  const typesFile = path.join(dir, genDir, "client", "types.gen.ts")

  const clientText = await Bun.file(clientFile).text()
  const patchedClient = clientText
    .replace(
      `      // TODO: we probably want to return error and improve types\n      return responseStyle === "data"\n        ? undefined\n        : {\n            error: finalError,\n            request,\n            response,\n          }`,
      `      return responseStyle === "data"\n        ? finalError\n        : {\n            error: finalError,\n            request,\n            response,\n          }`,
    )
    .replace(
      `    // TODO: we probably want to return error and improve types\n    return opts.responseStyle === "data"\n      ? undefined\n      : {\n          error: finalError,\n          ...result,\n        }`,
      `    return opts.responseStyle === "data"\n      ? finalError\n      : {\n          error: finalError,\n          ...result,\n        }`,
    )
  if (!/return (?:opts\.)?responseStyle === "data"\s*\? finalError/.test(patchedClient)) {
    throw new Error("Generated SDK error return changed; update the data-style error patch")
  }
  if (patchedClient !== clientText) await Bun.write(clientFile, patchedClient)

  const typesText = await Bun.file(typesFile).text()
  const patchedTypes = typesText
    .replace(
      `        ? (TData extends Record<string, unknown> ? TData[keyof TData] : TData) | undefined`,
      `        ? (TData extends Record<string, unknown> ? TData[keyof TData] : TData) | (TError extends Record<string, unknown> ? TError[keyof TError] : TError)`,
    )
    .replace(
      `        ? (TData extends Record<string, unknown> ? TData[keyof TData] : TData) | TError`,
      `        ? (TData extends Record<string, unknown> ? TData[keyof TData] : TData) | (TError extends Record<string, unknown> ? TError[keyof TError] : TError)`,
    )
  if (patchedTypes !== typesText) await Bun.write(typesFile, patchedTypes)
  // Fail loud on silent patch drift (mirrors the client assertion above): if
  // the generator's output no longer matches, the TError union fix is lost.
  if (!patchedTypes.includes("TError extends Record<string, unknown> ? TError[keyof TError] : TError")) {
    throw new Error("Generated SDK types changed; update the TError union patch")
  }

  const paramsFile = path.join(dir, genDir, "core", "params.gen.ts")
  const paramsText = await Bun.file(paramsFile).text()
  const patchedParams = paramsText
    .replace(
      `  function writeSlot(slot: Slot, key: string, value: unknown): void {\n    let record = params[slot] as Record<string, unknown> | undefined`,
      `  function writeSlot(slot: Slot, key: string, value: unknown): void {\n    if (key === "__proto__" || key === "constructor" || key === "prototype") return\n    let record = params[slot] as Record<string, unknown> | undefined`,
    )
    .replace(
      `    record[key] = value`,
      `    Object.defineProperty(record, key, {\n      value,\n      writable: true,\n      enumerable: true,\n      configurable: true,\n    })`,
    )
  if (patchedParams !== paramsText) await Bun.write(paramsFile, patchedParams)
  // Fail loud on silent patch drift: a no-op replace here would silently drop
  // the prototype-pollution guard or the defineProperty hardening.
  if (!patchedParams.includes('if (key === "__proto__" || key === "constructor" || key === "prototype") return')) {
    throw new Error("Generated SDK params changed; update the prototype-pollution guard patch")
  }
  if (!patchedParams.includes("Object.defineProperty(record, key")) {
    throw new Error("Generated SDK params changed; update the defineProperty patch")
  }
}

// Post-generation patch: type the SSE passthrough yield. The generator emits
// `yield data as any` because SSE data has no schema at that point, while the
// stream type is `AsyncGenerator<TData extends Record<string, unknown> ?
// TData[keyof TData] : TData>` — that conditional type is the honest target.
{
  const sseFile = path.join(dir, "src/v2/gen/core/serverSentEvents.gen.ts")
  const sseText = await Bun.file(sseFile).text()
  const patchedSse = sseText.replace(
    `yield data as any`,
    `yield data as TData extends Record<string, unknown> ? TData[keyof TData] : TData`,
  )
  if (patchedSse !== sseText) await Bun.write(sseFile, patchedSse)
  if (patchedSse.includes("yield data as any")) {
    throw new Error("Generated SDK SSE code changed; update the TData yield patch")
  }
}

await $`bun prettier --write src/v2/gen/client/types.gen.ts`

// Post-generation patch: Effect 4.2.1 names Schema.Class-backed OpenAPI
// components by their encoded side (`PromptEncoded`, `SessionMessageAssistantEncoded`, …),
// emits five identical `Config` bodies, and widens `PermissionConfig` to a
// bare record. The wire JSON is unchanged in all three cases; only the
// generated TypeScript surface drifts from the pre-migration contract.
// `script/postgen.ts` applies the identifier-aware, fail-loud transforms.
// One name is excluded from the rename: `NotFoundErrorEncoded` is kept as-is
// because the generator also emits a plain `NotFoundError` with an identical
// body (renaming would collide, and both names are exported from the generated
// types; `src/v2/client.ts` re-exports them via `export *`). The
// `VcsApplyError` union alias below is deduped separately for the same
// collision reason. Also restore the `config` body-param key
// that 4.2.1's duplicate-component numbering renamed to `config1` (callers
// pass `{ config }`).
{
  const typesFile = path.join(dir, "src/v2/gen/types.gen.ts")
  const sdkFile = path.join(dir, "src/v2/gen/sdk.gen.ts")
  // Declared keys (and which ones are Action-only) come from the server
  // schema so a new permission key cannot silently drift out of the SDK type.
  const permissionSource = await Bun.file(path.resolve(dir, "../../opencode/src/config/permission.ts")).text()

  const typesText = await Bun.file(typesFile).text()
  const patchedTypes = dedupeConfigTypes(restorePermissionConfig(renameEncodedNames(typesText), permissionSource))
  if (patchedTypes !== typesText) await Bun.write(typesFile, patchedTypes)
  if (/\bPromptEncoded\b/.test(patchedTypes)) {
    throw new Error("Generated SDK types changed; update the Encoded-name patch")
  }
  if ((patchedTypes.match(/^export type VcsApplyError =/gm) ?? []).length !== 1) {
    throw new Error("Generated SDK VcsApplyError alias changed; update the Encoded-name patch")
  }

  const sdkText = await Bun.file(sdkFile).text()
  const patchedSdk = useCanonicalConfigParam(
    renameEncodedNames(sdkText)
      .replaceAll(`key: "config1"`, `key: "config"`)
      .replaceAll("config1?: Config1", "config?: Config1"),
  )
  if (patchedSdk !== sdkText) await Bun.write(sdkFile, patchedSdk)
  if (/\bPromptEncoded\b/.test(patchedSdk) || /\bconfig1\b/.test(patchedSdk)) {
    throw new Error("Generated SDK client changed; update the Encoded-name patch")
  }
}

await $`bun prettier --write src/v2/gen/types.gen.ts src/v2/gen/sdk.gen.ts`

await $`rm -rf dist`
await $`bun tsc`
await $`rm openapi.json`
