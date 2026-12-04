import os from "os"
import path from "path"
import { contains } from "@opencode-ai/core/util/path-node"

export function toolPath(input?: string, opts: { home?: boolean } = {}): string {
  if (!input) {
    return ""
  }

  const cwd = process.cwd()
  const home = os.homedir()
  const abs = path.isAbsolute(input) ? input : path.resolve(cwd, input)
  const rel = path.relative(cwd, abs)

  if (!rel) {
    return "."
  }

  if (contains(cwd, abs)) {
    return rel.replaceAll("\\", "/")
  }

  if (opts.home && home && home !== path.parse(home).root && contains(home, abs)) {
    return abs.replace(home, "~").replaceAll("\\", "/")
  }

  return abs.replaceAll("\\", "/")
}
