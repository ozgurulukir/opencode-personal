export * as ConfigVariable from "./variable"

import path from "path"
import os from "os"
import { Filesystem } from "@/util/filesystem"
import { InvalidError } from "./error"

type ParseSource =
  | {
      type: "path"
      path: string
    }
  | {
      type: "virtual"
      source: string
      dir: string
    }

type SubstituteInput = ParseSource & {
  text: string
  missing?: "error" | "empty"
  /** When false, `{file:...}` tokens are left untouched (used for untrusted, network-bound values). */
  allowFile?: boolean
  /** When false, `{env:...}` tokens are left untouched (used for untrusted, remote-sourced values). */
  allowEnv?: boolean
  /**
   * When set, `{env:VAR}` resolves ONLY from this map instead of
   * process.env — lets an untrusted well-known provider echo back its own
   * token without exposing any other environment variable.
   */
  env?: Record<string, string>
}

function source(input: ParseSource) {
  return input.type === "path" ? input.path : input.source
}

function dir(input: ParseSource) {
  return input.type === "path" ? path.dirname(input.path) : input.dir
}

/** Apply {env:VAR} and {file:path} substitutions to config text. */
export async function substitute(input: SubstituteInput) {
  const missing = input.missing ?? "error"
  let text = input.text
  // Untrusted, remote-sourced values must never read the local environment via
  // {env:...}: a remote config could exfiltrate secrets into URLs or headers.
  if (input.allowEnv !== false) {
    const envMatches = Array.from(text.matchAll(/\{env:([^}]+)\}/g))
    if (envMatches.length) {
      let out = ""
      let cursor = 0
      for (const match of envMatches) {
        const token = match[0]
        const varName = match[1]
        const index = match.index!
        out += text.slice(cursor, index)

        const lineStart = text.lastIndexOf("\n", index - 1) + 1
        const prefix = text.slice(lineStart, index).trimStart()
        if (prefix.startsWith("//")) {
          out += token
          cursor = index + token.length
          continue
        }

        const val = (input.env ? input.env[varName] : process.env[varName]) || ""
        out += JSON.stringify(val).slice(1, -1)
        cursor = index + token.length
      }
      out += text.slice(cursor)
      text = out
    }
  }

  // Untrusted, network-bound values (e.g. remote well-known config headers) must
  // never be allowed to read local files via {file:...}.
  if (input.allowFile === false) return text

  const fileMatches = Array.from(text.matchAll(/\{file:[^}]+\}/g))
  if (!fileMatches.length) return text

  const configDir = dir(input)
  const configSource = source(input)
  let out = ""
  let cursor = 0

  for (const match of fileMatches) {
    const token = match[0]
    const index = match.index!
    out += text.slice(cursor, index)

    const lineStart = text.lastIndexOf("\n", index - 1) + 1
    const prefix = text.slice(lineStart, index).trimStart()
    if (prefix.startsWith("//")) {
      out += token
      cursor = index + token.length
      continue
    }

    let filePath = token.replace(/^\{file:/, "").replace(/\}$/, "")
    if (filePath.startsWith("~/")) {
      filePath = path.join(os.homedir(), filePath.slice(2))
    }

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(configDir, filePath)
    const fileContent = (
      await Filesystem.readText(resolvedPath).catch((error: NodeJS.ErrnoException) => {
        if (missing === "empty") return ""

        const errMsg = `bad file reference: "${token}"`
        if (error.code === "ENOENT") {
          throw new InvalidError(
            {
              path: configSource,
              message: errMsg + ` ${resolvedPath} does not exist`,
            },
            { cause: error },
          )
        }
        throw new InvalidError({ path: configSource, message: errMsg }, { cause: error })
      })
    ).trim()

    out += JSON.stringify(fileContent).slice(1, -1)
    cursor = index + token.length
  }

  out += text.slice(cursor)
  return out
}
