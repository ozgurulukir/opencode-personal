import { describe, expect, test } from "bun:test"
import { randomUUID } from "crypto"
import os from "os"
import path from "path"
import {
  jitterLockDelay,
  lockWakeupGeneration,
  notifyLockWaiter,
  subscribeLockWakeup,
} from "@opencode-ai/core/util/lock-wakeups"

// Distinct lock dirs per test: the registry is module-level state, so tests
// must not share keys. Parents are left nonexistent on purpose — keying
// falls back to the plain resolved path in that case.
function lockDir() {
  return path.join(os.tmpdir(), `lock-wakeups-test-${randomUUID()}`, "x.lock")
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("lock wakeups", () => {
  test("notify wakes only the oldest waiter", async () => {
    const dir = lockDir()
    const woken: string[] = []
    subscribeLockWakeup(dir, () => woken.push("first"))
    subscribeLockWakeup(dir, () => woken.push("second"))

    notifyLockWaiter(dir)
    expect(woken).toEqual(["first"])

    notifyLockWaiter(dir)
    expect(woken).toEqual(["first", "second"])
  })

  test("unsubscribed waiters are skipped", async () => {
    const dir = lockDir()
    const woken: string[] = []
    const unsubscribe = subscribeLockWakeup(dir, () => woken.push("first"))
    subscribeLockWakeup(dir, () => woken.push("second"))

    unsubscribe()
    unsubscribe()
    notifyLockWaiter(dir)
    expect(woken).toEqual(["second"])
  })

  test("generation advances on notify even with no waiters", () => {
    const dir = lockDir()
    expect(lockWakeupGeneration(dir)).toBe(0)
    notifyLockWaiter(dir)
    expect(lockWakeupGeneration(dir)).toBe(1)
    notifyLockWaiter(dir)
    expect(lockWakeupGeneration(dir)).toBe(2)
  })

  test("stale generation subscription wakes on a microtask", async () => {
    const dir = lockDir()
    const seen = lockWakeupGeneration(dir)
    notifyLockWaiter(dir)

    let woke = false
    subscribeLockWakeup(
      dir,
      () => {
        woke = true
      },
      seen,
    )
    expect(woke).toBe(false)
    await tick()
    expect(woke).toBe(true)
  })

  test("unsubscribing before the microtask suppresses the stale wake", async () => {
    const dir = lockDir()
    const seen = lockWakeupGeneration(dir)
    notifyLockWaiter(dir)

    let woke = false
    const unsubscribe = subscribeLockWakeup(
      dir,
      () => {
        woke = true
      },
      seen,
    )
    unsubscribe()
    await tick()
    expect(woke).toBe(false)
  })

  test("current generation subscription queues instead of waking", async () => {
    const dir = lockDir()
    let woke = false
    subscribeLockWakeup(
      dir,
      () => {
        woke = true
      },
      lockWakeupGeneration(dir),
    )
    await tick()
    expect(woke).toBe(false)
  })

  test("jitter stays within the configured factor and never below zero", () => {
    for (let i = 0; i < 200; i++) {
      const value = jitterLockDelay(100, 0.2)
      expect(value).toBeGreaterThanOrEqual(80)
      expect(value).toBeLessThanOrEqual(120)
    }
    expect(jitterLockDelay(0, 0.3)).toBe(0)
  })
})
