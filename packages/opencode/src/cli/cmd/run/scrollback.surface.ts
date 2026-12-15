// Retained streaming append logic for direct-mode scrollback.
//
// Static entries are rendered through `scrollback.writer.tsx`. This file only
// keeps the retained-surface machinery needed for streaming assistant,
// reasoning, and tool progress entries that need stable markdown/code layout
// while content is still arriving.
import {
  CodeRenderable,
  MarkdownRenderable,
  TextRenderable,
  getTreeSitterClient,
  type TreeSitterClient,
  type CliRenderer,
  type ScrollbackSurface,
} from "@opentui/core"
import { entryBody, entryCanStream, entryDone, entryFlags } from "./entry.body"
import * as Log from "@opencode-ai/core/util/log"
import { withRunSpan } from "./otel"
import { entryColor, entryLook, entrySyntax } from "./scrollback.shared"
import { entryWriter, sameEntryGroup, separatorRows, spacerWriter } from "./scrollback.writer"
import { type RunTheme } from "./theme"
import type { RunDiffStyle, RunEntryBody, StreamCommit } from "./types"

type ActiveBody = Exclude<RunEntryBody, { type: "none" | "structured" }>

type ActiveEntry = {
  // Warn-once flag: set when the streaming row-fallback commits rows without
  // block-level accounting, so degraded streaming is visible instead of silently absorbed.
  fallbackWarned: boolean
  body: ActiveBody
  commit: StreamCommit
  surface: ScrollbackSurface
  renderable: TextRenderable | CodeRenderable | MarkdownRenderable
  content: string
  committedRows: number
  committedBlocks: number
  pendingSpacerRows: number
  rendered: boolean
  // Content snapshot from the last settle() call. When the current content
  // hasn't changed since the last settle, we skip the expensive re-parse.
  lastSettledContent: string
}

let nextId = 0

function commitMarkdownBlocks(input: {
  surface: ScrollbackSurface
  renderable: MarkdownRenderable
  startBlock: number
  endBlockExclusive: number
  trailingNewline: boolean
  beforeCommit?: () => void
}) {
  if (input.endBlockExclusive <= input.startBlock) {
    return false
  }

  // One child per top-level block, in order.
  const blocks = input.renderable.getChildren()
  const first = blocks[input.startBlock]
  const last = blocks[input.endBlockExclusive - 1]
  if (!first || !last) {
    return false
  }

  // A block goes out with the gap above it; the gap below waits for the next block, which may never show one.
  const previous = blocks[input.startBlock - 1]
  const start = previous ? previous.y + previous.height : first.y
  const end = last.y + last.height

  input.beforeCommit?.()
  input.surface.commitRows(start, end, {
    trailingNewline: input.trailingNewline,
  })
  return true
}

function staticBody(commit: StreamCommit, body: RunEntryBody, spaced: number): RunEntryBody {
  if (spaced === 0 || body.type !== "text") {
    return body
  }

  if (commit.kind !== "tool" || commit.phase !== "progress" || commit.toolState !== "completed") {
    return body
  }

  if (!body.content.startsWith("\n")) {
    return body
  }

  return {
    ...body,
    content: body.content.replace(/^\n/, ""),
  }
}

// Minimum interval between settle() calls during streaming (ms).
// settle() triggers tree-sitter markdown re-parse of the full accumulated
// content; calling it on every delta starves the event loop and delays
// keypress handling (ESC interrupt). 16ms ≈ one frame at 60fps.
const SETTLE_THROTTLE_MS = 16

export class RunScrollbackStream {
  private tail: StreamCommit | undefined
  private rendered: StreamCommit | undefined
  private active: ActiveEntry | undefined
  private diffStyle: RunDiffStyle | undefined
  private sessionID?: () => string | undefined
  private treeSitterClient: TreeSitterClient | undefined
  private wrote: boolean
  private lastSettleTime = 0

  constructor(
    private renderer: CliRenderer,
    private theme: RunTheme,
    options: {
      wrote?: boolean
      diffStyle?: RunDiffStyle
      sessionID?: () => string | undefined
      treeSitterClient?: TreeSitterClient
    } = {},
  ) {
    this.diffStyle = options.diffStyle
    this.sessionID = options.sessionID
    this.treeSitterClient = options.treeSitterClient ?? getTreeSitterClient()
    this.wrote = options.wrote ?? false
  }

  private createEntry(commit: StreamCommit, body: ActiveBody): ActiveEntry {
    this.lastSettleTime = 0
    const surface = this.renderer.createScrollbackSurface({
      startOnNewLine: entryFlags(commit).startOnNewLine,
    })
    const id = `run-scrollback-entry-${nextId++}`
    const style = entryLook(commit, this.theme.entry)
    const renderable =
      body.type === "text"
        ? new TextRenderable(surface.renderContext, {
            id,
            content: "",
            width: "100%",
            wrapMode: "word",
            fg: style.fg,
            attributes: style.attrs,
          })
        : body.type === "code"
          ? new CodeRenderable(surface.renderContext, {
              id,
              content: "",
              filetype: body.filetype,
              syntaxStyle: entrySyntax(commit, this.theme, surface.renderContext.nativeScene),
              width: "100%",
              wrapMode: "word",
              drawUnstyledText: false,
              streaming: true,
              fg: entryColor(commit, this.theme),
              treeSitterClient: this.treeSitterClient,
            })
          : new MarkdownRenderable(surface.renderContext, {
              id,
              content: "",
              syntaxStyle: entrySyntax(commit, this.theme, surface.renderContext.nativeScene),
              width: "100%",
              streaming: true,
              tableOptions: { widthMode: "content" },
              fg: entryColor(commit, this.theme),
              treeSitterClient: this.treeSitterClient,
            })

    surface.root.add(renderable)

    const rows = separatorRows(this.rendered, commit, body)

    return {
      body,
      commit,
      surface,
      renderable,
      content: "",
      committedRows: 0,
      committedBlocks: 0,
      pendingSpacerRows: rows || (!this.rendered && this.wrote ? 1 : 0),
      rendered: false,
      lastSettledContent: "",
      fallbackWarned: false,
    }
  }

  private markRendered(commit: StreamCommit | undefined): void {
    if (!commit) {
      return
    }

    this.rendered = commit
  }

  private writeSpacer(rows: number): void {
    if (rows === 0) {
      return
    }

    this.renderer.writeToScrollback(spacerWriter())
    this.wrote = false
  }

  private flushPendingSpacer(active: ActiveEntry): void {
    this.writeSpacer(active.pendingSpacerRows)
    active.pendingSpacerRows = 0
  }

  private async flushActive(done: boolean, trailingNewline: boolean): Promise<boolean> {
    const active = this.active
    if (!active) {
      return false
    }

    if (active.body.type === "text") {
      if (!(active.renderable instanceof TextRenderable)) {
        return false
      }

      const renderable = active.renderable
      renderable.content = active.content
      active.surface.render()
      const targetRows = done ? active.surface.height : Math.max(active.committedRows, active.surface.height - 1)
      if (targetRows <= active.committedRows) {
        return false
      }

      this.flushPendingSpacer(active)
      active.surface.commitRows(active.committedRows, targetRows, {
        trailingNewline: done && targetRows === active.surface.height ? trailingNewline : false,
      })
      active.committedRows = targetRows
      active.rendered = true
      return true
    }

    if (active.body.type === "code") {
      if (!(active.renderable instanceof CodeRenderable)) {
        return false
      }

      const renderable = active.renderable
      const contentChanged = active.content !== active.lastSettledContent
      if (!contentChanged && !done) {
        return false
      }
      renderable.content = active.content
      renderable.streaming = !done
      await active.surface.settle()
      active.lastSettledContent = active.content
      const targetRows = done ? active.surface.height : Math.max(active.committedRows, active.surface.height - 1)
      if (targetRows <= active.committedRows) {
        return false
      }

      this.flushPendingSpacer(active)
      active.surface.commitRows(active.committedRows, targetRows, {
        trailingNewline: done && targetRows === active.surface.height ? trailingNewline : false,
      })
      active.committedRows = targetRows
      active.rendered = true
      return true
    }

    if (!(active.renderable instanceof MarkdownRenderable)) {
      return false
    }

    const renderable = active.renderable

    // Skip the expensive settle() re-parse when content hasn't changed since
    // the last settle. This happens when multiple flushActive calls race
    // through the microtask queue before settle finishes, or when a
    // throttled writeStreaming finally fires but no new content arrived.
    const contentChanged = active.content !== active.lastSettledContent
    if (!contentChanged && !done) {
      return false
    }

    renderable.content = active.content
    renderable.streaming = !done
    await active.surface.settle()
    active.lastSettledContent = active.content

    const blockCount = renderable.getChildren().length
    // A committed block goes out once a block follows it, so its line ending is known; the last one waits for the
    // caller's line ending at completion.
    const targetBlockCount = done ? blockCount : Math.min(renderable.committedBlockCount, blockCount - 1)
    if (targetBlockCount <= active.committedBlocks) {
      return false
    }

    if (
      commitMarkdownBlocks({
        surface: active.surface,
        renderable,
        startBlock: active.committedBlocks,
        endBlockExclusive: targetBlockCount,
        // Blocks followed by another end their rows; the gap above the next block goes out with that block.
        trailingNewline: done ? trailingNewline : true,
        beforeCommit: () => this.flushPendingSpacer(active),
      })
    ) {
      active.committedBlocks = targetBlockCount
      active.rendered = true
      return true
    }

    // Last-resort flush: when the stream is done but the final markdown block
    // is still unstable (incomplete fence, trailing whitespace-only block, or
    // a block child that settle() did not populate), commitMarkdownBlocks
    // returns false and finishActive() would destroy the surface -- losing the
    // accumulated content from scrollback even though it was persisted to the
    // DB (hence "text appears after restart but is missing during streaming").
    // Force-commit the full surface height so the trailing content reaches
    // scrollback before the surface is torn down.
    if (done && active.surface.height > active.committedRows) {
      Log.Default.warn("scrollback: force-committed full surface on finish", {
        committed: active.committedRows,
        height: active.surface.height,
        contentLength: active.content.length,
      })
      this.flushPendingSpacer(active)
      active.surface.commitRows(0, active.surface.height, { trailingNewline })
      active.committedBlocks = blockCount
      active.committedRows = active.surface.height
      active.rendered = true
      return true
    }

    // Streaming fallback: settle parsed new content (contentChanged) but
    // commitMarkdownBlocks failed because block children are not yet
    // populated. Commit the uncommitted surface rows so the user sees
    // incremental progress instead of a blank gap while waiting for blocks
    // to stabilize. Advance committedBlocks to the main path's target so the
    // next successful commitMarkdownBlocks call doesn't re-commit these rows.
    // The blockCount-1 clamp matches the main path: committedBlockCount counts
    // parser-finalised top-level blocks, which can equal blockCount while the
    // last block is still uncommitted; advancing past it here would make the
    // L291 guard block the main path (and the done path) permanently. When
    // blockCount is 0 there is nothing to advance past the row commit below.
    if (!done && contentChanged && active.surface.height > active.committedRows) {
      if (!active.fallbackWarned) {
        Log.Default.warn("scrollback: streaming row-fallback engaged", {
          committed: active.committedRows,
          height: active.surface.height,
        })
        active.fallbackWarned = true
      }
      this.flushPendingSpacer(active)
      const targetRows = Math.max(active.committedRows, active.surface.height - 1)
      if (targetRows > active.committedRows) {
        active.surface.commitRows(active.committedRows, targetRows, { trailingNewline: false })
        active.committedRows = targetRows
        active.committedBlocks = Math.min(renderable.committedBlockCount, Math.max(blockCount - 1, 0))
        active.rendered = true
        return true
      }
    }

    return false
  }

  private async finishActive(trailingNewline: boolean): Promise<StreamCommit | undefined> {
    if (!this.active) {
      return undefined
    }

    const active = this.active

    try {
      await this.flushActive(true, trailingNewline)
    } finally {
      if (this.active === active) {
        this.active = undefined
      }

      if (!active.surface.isDestroyed) {
        active.surface.destroy()
      }
    }

    return active.rendered ? active.commit : undefined
  }

  private async writeStreaming(commit: StreamCommit, body: ActiveBody): Promise<void> {
    if (!this.active || !sameEntryGroup(this.active.commit, commit) || this.active.body.type !== body.type) {
      this.markRendered(await this.finishActive(false))
      this.active = this.createEntry(commit, body)
    }

    this.active.body = body
    this.active.commit = commit
    this.active.content += body.content

    // Throttle settle() during streaming: tree-sitter re-parses the full
    // accumulated content on every call, so calling it per-delta starves the
    // event loop and delays input handling (ESC interrupt). Skip the settle
    // when not enough time has elapsed since the last one; the accumulated
    // content is preserved in active.content and will be parsed on the next
    // throttled flush or on finishActive (done=true always settles).
    // Text bodies don't call settle() (only render()), so skip the throttle.
    if (body.type !== "text") {
      const now = performance.now()
      if (now - this.lastSettleTime < SETTLE_THROTTLE_MS) {
        return
      }
      this.lastSettleTime = now
    }

    await this.flushActive(false, false)
    if (this.active.rendered) {
      this.markRendered(this.active.commit)
    }
  }

  public async append(commit: StreamCommit): Promise<void> {
    const same = sameEntryGroup(this.tail, commit)
    if (!same) {
      this.markRendered(await this.finishActive(false))
    }

    const body = entryBody(commit)
    if (body.type === "none") {
      if (entryDone(commit)) {
        this.markRendered(await this.finishActive(false))
      }

      this.tail = commit
      return
    }

    if (
      body.type !== "structured" &&
      (entryCanStream(commit, body) || (commit.kind === "tool" && commit.phase === "final" && body.type === "markdown"))
    ) {
      await this.writeStreaming(commit, body)
      if (entryDone(commit)) {
        this.markRendered(await this.finishActive(false))
      }
      this.tail = commit
      return
    }

    if (same) {
      this.markRendered(await this.finishActive(false))
    }

    const rows = separatorRows(this.rendered, commit, body)
    const spaced = rows || (!this.rendered && this.wrote ? 1 : 0)
    this.writeSpacer(spaced)

    this.renderer.writeToScrollback(
      entryWriter({
        commit,
        body: staticBody(commit, body, spaced),
        theme: this.theme,
        opts: {
          diffStyle: this.diffStyle,
        },
      }),
    )
    this.markRendered(commit)
    this.tail = commit
  }

  private resetActive(): void {
    if (!this.active) {
      return
    }

    if (!this.active.surface.isDestroyed) {
      this.active.surface.destroy()
    }

    this.active = undefined
  }

  public async complete(trailingNewline = false): Promise<void> {
    return withRunSpan(
      "RunScrollbackStream.complete",
      {
        "opencode.entry.active": !!this.active,
        "opencode.trailing_newline": trailingNewline,
        "session.id": this.sessionID?.() || undefined,
      },
      async () => {
        this.markRendered(await this.finishActive(trailingNewline))
      },
    )
  }

  public destroy(): void {
    this.resetActive()
  }
}
