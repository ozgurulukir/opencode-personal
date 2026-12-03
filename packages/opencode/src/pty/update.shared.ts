import type { Proc } from "./pty"

export type UpdateTarget = {
  info: { status: "running" | "exited"; title: string }
  process: Pick<Proc, "resize">
}

// Mirrors Pty.UpdateInput; kept local to avoid importing index.ts (cycle).
export type UpdateInput = {
  title?: string
  size?: { cols: number; rows: number }
}

/** Apply a PTY update. Resizing an exited process throws in the native binding. */
export function applyUpdate(target: UpdateTarget, input: UpdateInput): void {
  if (input.title) target.info.title = input.title
  if (input.size && target.info.status === "running") {
    target.process.resize(input.size.cols, input.size.rows)
  }
}
