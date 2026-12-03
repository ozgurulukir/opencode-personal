import type { Proc } from "./pty"

export type UpdateTarget = {
  info: { status: string; title: string }
  process: Pick<Proc, "resize">
}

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
