import { isAbsolute, relative, sep } from "path"

// Node-only path predicates. Keep them out of `util/path.ts`: that module is
// imported by browser code (packages/app, packages/ui), which cannot resolve
// Node's `path` builtin.

/** A relative path is inside its base when it is not `..` or `..<sep>...`. */
const isInside = (rel: string) => rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)

/**
 * Whether `child` is `parent` or lives beneath it. A path starting with `..`
 * followed by a separator is outside, but `..foo` is an ordinary contained
 * name — hence the separator check instead of a bare `startsWith("..")`.
 */
export function contains(parent: string, child: string) {
  if (!parent || !child) return false
  const rel = relative(parent, child)
  return rel === "" || isInside(rel)
}

/** Like `contains`, but excludes `parent` itself. */
export function strictlyContains(parent: string, child: string) {
  if (!parent || !child) return false
  const rel = relative(parent, child)
  return rel !== "" && isInside(rel)
}

/** Whether either path contains the other (a path overlaps itself). */
export function overlaps(a: string, b: string) {
  return contains(a, b) || contains(b, a)
}
