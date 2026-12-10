import path from "path"
import { realpathSync } from "fs"

/**
 * Shared same-process wakeup registry for directory locks.
 *
 * Both lock implementations (`./flock` and `./effect-flock`) contend on the
 * same on-disk lock directories, so a release in either implementation must
 * be able to wake a waiter parked in the other. The registry is therefore
 * module-level (not per-layer, not per-implementation): two layer instances
 * or a promise caller and an Effect fiber must still see each other.
 *
 * This is only a latency hint: the atomic `mkdir` in each implementation's
 * try-acquire remains the arbiter, new callers may bypass the queue, and
 * acquisition order is not guaranteed.
 *
 * Keys are derived from the realpath of the lock directory's parent plus its
 * basename, so the same directory reached through a symlinked spelling
 * (e.g. a state dir under a symlinked `/tmp`) still shares a queue. When the
 * parent cannot be resolved (not created yet), the plain resolved path is
 * used as a fallback.
 *
 * The per-key generation counter increments on every notify, including
 * notifies with no waiters parked. A waiter captures the generation before
 * its acquire attempt and passes it to `subscribeLockWakeup`; if a release
 * landed in between, the subscription wakes immediately instead of sleeping
 * through a full backoff tick (the lost-wakeup window). One generation entry
 * is kept per lock directory ever notified — bounded by the distinct lock
 * keys used in the process.
 */

const waiters = new Map<string, Array<() => void>>()
const generations = new Map<string, number>()

export function lockWakeupKey(lockDir: string): string {
  const resolved = path.resolve(lockDir)
  try {
    return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved))
  } catch {
    return resolved
  }
}

/**
 * Backoff jitter shared by both lock implementations: `ms` varied by up to
 * `factor` in either direction, never below zero. `./flock` uses 0.3;
 * `./effect-flock` uses 0.2 to preserve its pre-wakeup `Schedule.jittered`
 * timings (applied after the delay cap, as before).
 */
export function jitterLockDelay(ms: number, factor: number): number {
  const spread = Math.floor(ms * factor)
  const delta = Math.floor(Math.random() * (2 * spread + 1)) - spread
  return Math.max(0, ms + delta)
}

export function lockWakeupGeneration(lockDir: string): number {
  return generations.get(lockWakeupKey(lockDir)) ?? 0
}

export function notifyLockWaiter(lockDir: string): void {
  const key = lockWakeupKey(lockDir)
  generations.set(key, (generations.get(key) ?? 0) + 1)
  const queue = waiters.get(key)
  if (!queue || queue.length === 0) return
  const next = queue.shift()
  if (queue.length === 0) waiters.delete(key)
  next?.()
}

/**
 * Registers `wake` for the next release of `lockDir` and returns an
 * idempotent unsubscribe function. When `seenGeneration` is given and the
 * generation has advanced since, `wake` fires on a microtask instead of
 * queueing (unsubscribing before the microtask runs suppresses it).
 */
export function subscribeLockWakeup(lockDir: string, wake: () => void, seenGeneration?: number): () => void {
  const key = lockWakeupKey(lockDir)
  if (seenGeneration !== undefined && (generations.get(key) ?? 0) !== seenGeneration) {
    let active = true
    queueMicrotask(() => {
      if (active) wake()
    })
    return () => {
      active = false
    }
  }
  const queue = waiters.get(key) ?? []
  queue.push(wake)
  waiters.set(key, queue)
  let unsubscribed = false
  return () => {
    if (unsubscribed) return
    unsubscribed = true
    const current = waiters.get(key)
    if (!current) return
    const idx = current.indexOf(wake)
    if (idx !== -1) current.splice(idx, 1)
    if (current.length === 0) waiters.delete(key)
  }
}
