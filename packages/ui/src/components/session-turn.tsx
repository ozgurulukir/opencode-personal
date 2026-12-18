import {
  AssistantMessage,
  type SnapshotFileDiff,
  Message as MessageType,
  Part as PartType,
  type TextPart,
} from "@opencode-ai/sdk/v2/client"
import type { SessionStatus } from "@opencode-ai/sdk/v2"
import { useData } from "../context"
import { useFileComponent } from "../context/file"

import { Binary } from "@opencode-ai/core/util/binary"
import { createMemo, ParentProps, Show } from "solid-js"
import { AssistantParts, Message, type UserActions } from "./message-part"
import { Markdown } from "./markdown"
import { SessionRetry } from "./session-retry"
import { SessionTurnDiffs } from "./session-turn-diffs"
import { SessionTurnThinking } from "./session-turn-thinking"
import { SessionTurnHeader } from "./session-turn-header"
import { createAutoScroll } from "../hooks"
import { useI18n } from "../context/i18n"
import {
  assistantErrorState,
  hasVisiblePart,
  list,
  same,
  summaryDiff,
  type SummaryDiff,
  unwrap,
  heading,
} from "./session-turn-utils"

export function SessionTurn(
  props: ParentProps<{
    sessionID: string
    messageID: string
    messages?: MessageType[]
    actions?: UserActions
    showReasoningSummaries?: boolean
    shellToolDefaultOpen?: boolean
    editToolDefaultOpen?: boolean
    active?: boolean
    status?: SessionStatus
    onUserInteracted?: () => void
    classes?: {
      root?: string
      content?: string
      container?: string
    }
  }>,
) {
  const data = useData()
  const i18n = useI18n()
  const fileComponent = useFileComponent()

  const emptyMessages: MessageType[] = []
  const emptyParts: PartType[] = []
  const emptyAssistant: AssistantMessage[] = []
  const emptyDiffs: SummaryDiff[] = []
  const idle = { type: "idle" as const }

  const allMessages = createMemo(() => props.messages ?? list(data.store.message?.[props.sessionID], emptyMessages))

  const messageIndex = createMemo(() => {
    const messages = allMessages() ?? emptyMessages
    const result = Binary.search(messages, props.messageID, (m) => m.id)

    const index = result.found ? result.index : messages.findIndex((m) => m.id === props.messageID)
    if (index < 0) return -1

    const msg = messages[index]
    if (!msg || msg.role !== "user") return -1

    return index
  })

  const message = createMemo(() => {
    const index = messageIndex()
    if (index < 0) return undefined

    const messages = allMessages() ?? emptyMessages
    const msg = messages[index]
    if (!msg || msg.role !== "user") return undefined

    return msg
  })

  const pending = createMemo(() => {
    if (typeof props.active === "boolean") return
    const messages = allMessages() ?? emptyMessages
    // ⚡ Bolt Optimization: Using backward loop instead of .findLast() to avoid GC pressure and O(N) traversal overhead
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i]
      if (item.role === "assistant" && typeof item.time.completed !== "number") {
        return item as AssistantMessage
      }
    }
    return undefined
  })

  const pendingUser = createMemo(() => {
    const item = pending()
    if (!item?.parentID) return
    const messages = allMessages() ?? emptyMessages
    const result = Binary.search(messages, item.parentID, (m) => m.id)
    const msg = result.found ? messages[result.index] : messages.find((m) => m.id === item.parentID)
    if (!msg || msg.role !== "user") return
    return msg
  })

  const active = createMemo(() => {
    if (typeof props.active === "boolean") return props.active
    const msg = message()
    const parent = pendingUser()
    if (!msg || !parent) return false
    return parent.id === msg.id
  })

  const parts = createMemo(() => {
    const msg = message()
    if (!msg) return emptyParts
    return list(data.store.part?.[msg.id], emptyParts)
  })

  const compaction = createMemo(() => parts().find((part) => part.type === "compaction"))
  const compactionSummaryPart = createMemo(() => {
    if (!compaction()) return undefined
    return parts().find((part): part is TextPart => part.type === "text" && !part.synthetic && !!part.text.trim())
  })

  const diffs = createMemo(() => {
    const files = message()?.summary?.diffs
    if (!files?.length) return emptyDiffs

    const seen = new Set<string>()
    // ⚡ Bolt Optimization: Replace .reduceRight().reverse() with backward loop to avoid intermediate array allocations
    const result: SummaryDiff[] = []
    for (let i = files.length - 1; i >= 0; i--) {
      const diff = files[i]
      if (summaryDiff(diff) && !seen.has(diff.file)) {
        seen.add(diff.file)
        result.push(diff)
      }
    }
    result.reverse()
    return result
  })
  const edited = createMemo(() => diffs().length)

  const assistantMessages = createMemo(
    () => {
      const msg = message()
      if (!msg) return emptyAssistant

      const messages = allMessages() ?? emptyMessages
      if (messageIndex() < 0) return emptyAssistant

      const result: AssistantMessage[] = []
      for (let i = 0; i < messages.length; i++) {
        const item = messages[i]
        if (!item) continue
        if (item.role === "assistant" && item.parentID === msg.id) result.push(item as AssistantMessage)
      }
      return result
    },
    emptyAssistant,
    { equals: same },
  )

  const assistantErrors = createMemo(() => assistantErrorState(assistantMessages()))
  const interrupted = createMemo(() => assistantErrors().interrupted)
  const divider = createMemo(() => {
    if (compaction()) return i18n.t("ui.messagePart.compaction")
    if (interrupted()) return i18n.t("ui.message.interrupted")
    return ""
  })
  const error = createMemo(() => assistantErrors().error)
  const showAssistantCopyPartID = createMemo(() => {
    const messages = assistantMessages()

    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!message) continue

      const parts = list(data.store.part?.[message.id], emptyParts)
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (!part || part.type !== "text" || !part.text?.trim()) continue
        return part.id
      }
    }

    return undefined
  })
  const errorText = createMemo(() => {
    const msg = error()?.data?.message
    if (typeof msg === "string") return unwrap(msg)
    if (msg === undefined || msg === null) return ""
    // oxlint-disable-next-line no-base-to-string -- msg is unknown from error data, coercion is intentional
    return unwrap(String(msg))
  })

  const status = createMemo(() => {
    if (props.status !== undefined) return props.status
    if (typeof props.active === "boolean" && !props.active) return idle
    return data.store.session_status[props.sessionID] ?? idle
  })
  const working = createMemo(() => status().type !== "idle" && active())
  const showReasoningSummaries = createMemo(() => props.showReasoningSummaries ?? true)

  const assistantCopyPartID = createMemo(() => {
    if (working()) return null
    return showAssistantCopyPartID() ?? null
  })
  const turnDurationMs = createMemo(() => {
    const start = message()?.time.created
    if (typeof start !== "number") return undefined

    // ⚡ Bolt Optimization: Replace .reduce() with direct loop to avoid intermediate allocations and O(N) functional overhead
    let end: number | undefined = undefined
    const msgs = assistantMessages()
    for (let i = 0; i < msgs.length; i++) {
      const completed = msgs[i].time.completed
      if (typeof completed === "number") {
        if (end === undefined) end = completed
        else end = Math.max(end, completed)
      }
    }

    if (typeof end !== "number") return undefined
    if (end < start) return undefined
    return end - start
  })
  const assistantDerived = createMemo(() => {
    let hasVisible = false
    let reason: string | undefined
    const show = showReasoningSummaries()
    for (const message of assistantMessages()) {
      const parts = list(data.store.part?.[message.id], emptyParts)
      if (hasVisiblePart(parts, show)) hasVisible = true
      for (const part of parts) {
        if (part.type === "reasoning" && part.text) {
          const h = heading(part.text)
          if (h) reason = h
        }
      }
    }
    return { hasVisible, reason }
  })
  const assistantVisible = createMemo(() => assistantDerived().hasVisible)
  const reasoningHeading = createMemo(() => assistantDerived().reason)
  const showThinking = createMemo(() => {
    if (!working() || !!error()) return false
    if (status().type === "retry") return false
    if (showReasoningSummaries()) return !assistantVisible()
    return true
  })

  const autoScroll = createAutoScroll({
    working,
    onUserInteracted: props.onUserInteracted,
    overflowAnchor: "dynamic",
  })

  return (
    <div data-component="session-turn" class={props.classes?.root}>
      <div
        ref={autoScroll.scrollRef}
        onScroll={autoScroll.handleScroll}
        data-slot="session-turn-content"
        class={props.classes?.content}
      >
        <div onClick={autoScroll.handleInteraction}>
          <Show when={message()}>
            <div
              ref={autoScroll.contentRef}
              data-message={message()!.id}
              data-slot="session-turn-message-container"
              class={props.classes?.container}
            >
              <Show
                when={compaction()}
                fallback={
                  <>
                    <div data-slot="session-turn-message-content" aria-live="off">
                      <Message message={message()!} parts={parts()} actions={props.actions} />
                    </div>
                    <SessionTurnHeader divider={divider()} error={error()} errorText={errorText()} />
                  </>
                }
              >
                <SessionTurnHeader divider={divider()} error={error()} errorText={errorText()} />
                <Show when={compactionSummaryPart()}>
                  {(summary) => (
                    <div data-slot="session-turn-compaction-summary">
                      <Markdown text={summary().text} cacheKey={summary().id} streaming={working()} />
                    </div>
                  )}
                </Show>
              </Show>
              <Show when={assistantMessages().length > 0}>
                <div data-slot="session-turn-assistant-content" aria-hidden={working()}>
                  <AssistantParts
                    messages={assistantMessages()}
                    showAssistantCopyPartID={assistantCopyPartID()}
                    turnDurationMs={turnDurationMs()}
                    working={working()}
                    showReasoningSummaries={showReasoningSummaries()}
                    shellToolDefaultOpen={props.shellToolDefaultOpen}
                    editToolDefaultOpen={props.editToolDefaultOpen}
                  />
                </div>
              </Show>
              <Show
                when={!working() && !error() && !interrupted() && assistantMessages().length > 0 && !assistantVisible()}
              >
                <div data-slot="session-turn-empty-assistant">{i18n.t("ui.sessionTurn.noVisibleOutput")}</div>
              </Show>
              <SessionTurnThinking
                show={showThinking()}
                showReasoningSummaries={showReasoningSummaries()}
                reasoningHeading={reasoningHeading()}
                t={i18n.t}
              />
              <SessionRetry status={status()} show={active()} />
              <SessionTurnDiffs
                diffs={diffs()}
                edited={edited()}
                working={working()}
                fileComponent={fileComponent}
                autoScroll={autoScroll}
                t={i18n.t}
              />
            </div>
          </Show>
          {props.children}
        </div>
      </div>
    </div>
  )
}
