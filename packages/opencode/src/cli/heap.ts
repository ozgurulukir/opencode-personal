import path from "path"
import { writeHeapSnapshot } from "node:v8"
import { heapStats } from "bun:jsc"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Global } from "@opencode-ai/core/global"
import * as Log from "@opencode-ai/core/util/log"
import { OPENCODE_PROCESS_ROLE } from "@opencode-ai/core/util/opencode-process"

const log = Log.create({ service: "heap" })
const MINUTE = 60_000
const LIMIT = 2 * 1024 * 1024 * 1024
const TOP_TYPES = 10

let timer: Timer | undefined
let lock = false
let armed = true

export function topObjectTypes(counts: Record<string, number> | undefined, limit = TOP_TYPES) {
  if (!counts) return []
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([type, count]) => ({ type, count }))
}

export function report(reason = "manual") {
  const role = process.env[OPENCODE_PROCESS_ROLE] || "main"
  const mem = process.memoryUsage()
  const jsc = heapStats()
  const summary = {
    reason,
    role,
    pid: process.pid,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    heapTotal: mem.heapTotal,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers,
    jscHeapSize: jsc.heapSize,
    jscHeapCapacity: jsc.heapCapacity,
    jscExtraMemorySize: jsc.extraMemorySize,
    jscObjectCount: jsc.objectCount,
    jscProtectedObjectCount: jsc.protectedObjectCount,
    topObjects: topObjectTypes(jsc.objectTypeCounts),
    topProtected: topObjectTypes(jsc.protectedObjectTypeCounts),
  }
  log.info("heap stats", {
    reason: summary.reason,
    role: summary.role,
    pid: summary.pid,
    rssMB: Math.round(summary.rss / 1024 / 1024),
    jscHeapMB: Math.round(summary.jscHeapSize / 1024 / 1024),
    jscExtraMB: Math.round(summary.jscExtraMemorySize / 1024 / 1024),
    objects: summary.jscObjectCount,
    protectedObjects: summary.jscProtectedObjectCount,
    topObjects: summary.topObjects.map((x) => `${x.type}:${x.count}`).join(","),
    topProtected: summary.topProtected.map((x) => `${x.type}:${x.count}`).join(","),
  })
  return summary
}

export async function snapshot(reason = "manual") {
  if (lock) return undefined
  lock = true
  try {
    const role = process.env[OPENCODE_PROCESS_ROLE] || "main"
    const summary = report(reason)
    const file = path.join(
      Global.Path.log,
      `heap-${role}-${process.pid}-${new Date().toISOString().replace(/[:.]/g, "")}.heapsnapshot`,
    )
    log.warn("writing heap snapshot", {
      reason,
      role,
      rss: summary.rss,
      jscHeap: summary.jscHeapSize,
      file,
    })
    return await Promise.resolve()
      .then(() => writeHeapSnapshot(file))
      .catch((err) => {
        log.error("failed to write heap snapshot", {
          error: err instanceof Error ? err.message : String(err),
          file,
        })
        return undefined
      })
  } finally {
    lock = false
  }
}

export function start() {
  if (!Flag.OPENCODE_AUTO_HEAP_SNAPSHOT) return
  if (timer) return

  const run = async () => {
    if (lock) return

    const stat = process.memoryUsage()
    if (stat.rss <= LIMIT) {
      armed = true
      return
    }
    if (!armed) return

    armed = false
    await snapshot("limit")
  }

  timer = setInterval(() => {
    void run()
  }, MINUTE)
  timer.unref?.()
}

export * as Heap from "./heap"
