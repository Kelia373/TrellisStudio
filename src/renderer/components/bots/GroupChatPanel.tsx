/**
 * Group workspace main canvas: the durable collaborative group timeline and
 * owner composer. The owner mentions members with `@BotName` or `@slug`; the
 * host persists the message and lazily wakes only those mentioned members.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { GroupApprovalsPanel } from '@/components/bots/GroupApprovalsPanel'
import { GroupChatSearch } from '@/components/bots/GroupChatSearch'
import { GroupRecipientPicker } from '@/components/bots/GroupRecipientPicker'
import { GroupSystemItemLink } from '@/components/bots/GroupSystemItemLink'
import {
  captureGroupChatReadingAnchor,
  GROUP_CHAT_BOTTOM_THRESHOLD_PX,
  type GroupChatReadingAnchor,
  getGroupChatReadingAnchor,
  isNearLatestEdge,
  restoreGroupChatReadingAnchor,
  saveGroupChatReadingAnchor,
  scrollGroupMessageIntoView
} from '@/components/bots/group-chat-reading-position'
import { cancelHomeNavigation, useHomeNavigation } from '@/components/bots/home-navigation'
import { Button } from '@/components/ui/button'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import {
  defaultGroupRecipientPreference,
  type GroupRecipientPreference,
  loadGroupRecipientPreferences,
  previewGroupRecipients,
  saveGroupRecipientPreference
} from '@/lib/bot-group-recipients'
import { failedTargetsByMessage } from '@/lib/bot-group-retry'
import type { BotGroupMessage } from '@/lib/bot-groups-api'
import { retryBotGroupMessage, sendBotGroupMessage } from '@/lib/bot-groups-api'
import { logFrontendError } from '@/lib/log-api'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

function senderLabel(message: BotGroupMessage): string {
  if (message.senderKind === 'owner') return 'Owner'
  if (message.senderKind === 'system') return 'System'
  return `@${message.senderSlug ?? 'bot'}`
}

function insertMention(draft: string, slug: string): string {
  const token = `@${slug}`
  if (draft.includes(token)) return draft
  const trimmedEnd = draft.replace(/\s+$/, '')
  return trimmedEnd ? `${trimmedEnd} ${token} ` : `${token} `
}

export function GroupChatPanel({ groupId }: { groupId: string }): React.JSX.Element {
  const home = useBotGroupsStore((state) => state.homesByGroup[groupId])
  const refreshHome = useBotGroupsStore((state) => state.refreshHome)
  const markRead = useBotGroupsStore((state) => state.markRead)
  const recordMessage = useBotGroupsStore((state) => state.recordMessage)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [retrying, setRetrying] = useState<Record<string, boolean>>({})
  const [recipientPrefs, setRecipientPrefs] = useState<Record<string, GroupRecipientPreference>>(
    () => loadGroupRecipientPreferences()
  )
  const draft = drafts[groupId] ?? ''
  const sending = pending[groupId] === true
  const recipientPref = recipientPrefs[groupId] ?? defaultGroupRecipientPreference()
  const setDraft = (value: string) => setDrafts((prev) => ({ ...prev, [groupId]: value }))
  const setSending = (value: boolean) => setPending((prev) => ({ ...prev, [groupId]: value }))
  const setRecipientPref = (next: GroupRecipientPreference) => {
    setRecipientPrefs((prev) => ({ ...prev, [groupId]: next }))
    saveGroupRecipientPreference(groupId, next)
  }
  const scrollRef = useRef<HTMLDivElement>(null)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const [locatedMessageId, setLocatedMessageId] = useState<string | null>(null)
  const pinnedToLatestRef = useRef(true)
  const scrollMetricsRef = useRef<{
    scrollTop: number
    clientHeight: number
    scrollHeight: number
  } | null>(null)
  const renderedGroupRef = useRef<string | null>(null)
  const pendingRestoreAnchorRef = useRef<GroupChatReadingAnchor | null>(null)

  useEffect(() => {
    void refreshHome(groupId)
  }, [groupId, refreshHome])

  const messages = home?.messages ?? []
  const latestTimestamp = messages.length > 0 ? messages[messages.length - 1].createdAt : 0
  const groupMessageFocus = useHomeNavigation((state) => state.groupMessageRequests[groupId])

  useEffect(() => {
    if (!home) return
    markRead(groupId, Math.max(latestTimestamp, Date.now()))
  }, [home, groupId, latestTimestamp, markRead])

  const scrollToLatest = useCallback((): void => {
    const node = scrollRef.current
    if (!node) return
    // An explicit return-to-latest supersedes any pending old-anchor restore
    // (including one captured before an empty list finishes loading).
    pendingRestoreAnchorRef.current = null
    node.scrollTop = node.scrollHeight
    pinnedToLatestRef.current = true
    setAwayFromLatest(false)
    scrollMetricsRef.current = {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    }
    saveGroupChatReadingAnchor(groupId, captureGroupChatReadingAnchor(node))
  }, [groupId])

  const returnToLatest = useCallback((): void => {
    cancelHomeNavigation()
    useHomeNavigation.getState().clearGroupMessage(groupId)
    setLocatedMessageId(null)
    scrollToLatest()
  }, [groupId, scrollToLatest])

  const handleMessagesScroll = useCallback((): void => {
    const node = scrollRef.current
    if (!node) return
    // While an empty list is waiting for its first messages, passive scroll
    // events (e.g. a browser clamp to scrollTop 0) must not replace the old
    // anchor with an at-latest snapshot. Too small to be a real user scroll;
    // explicit Return to latest clears the pending anchor itself.
    if (pendingRestoreAnchorRef.current) return
    const atLatest = isNearLatestEdge(node)
    pinnedToLatestRef.current = atLatest
    setAwayFromLatest(!atLatest)
    scrollMetricsRef.current = {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    }
    saveGroupChatReadingAnchor(groupId, captureGroupChatReadingAnchor(node))
  }, [groupId])

  const locateMessage = useCallback(
    (messageId: string): void => {
      const node = scrollRef.current
      if (!node) return
      const target = Array.from(node.querySelectorAll<HTMLElement>('[data-group-message-id]')).find(
        (element) => element.dataset.groupMessageId === messageId
      )
      if (!target) return
      scrollGroupMessageIntoView(node, target)
      setLocatedMessageId(messageId)
      const atLatest = isNearLatestEdge(node)
      pinnedToLatestRef.current = atLatest
      setAwayFromLatest(!atLatest)
      scrollMetricsRef.current = {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight
      }
      saveGroupChatReadingAnchor(groupId, captureGroupChatReadingAnchor(node))
    },
    [groupId]
  )

  const locateFromUser = useCallback(
    (messageId: string): void => {
      cancelHomeNavigation()
      useHomeNavigation.getState().clearGroupMessage(groupId)
      locateMessage(messageId)
    },
    [groupId, locateMessage]
  )

  // Reading position: one in-memory anchor per group. Switching groups restores
  // that group's anchor; within a group a new message follows the latest edge
  // only while the reader was there, and never yanks a scrolled-up reader down.
  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node || !home) return
    const hasMessages = messages.length > 0
    if (renderedGroupRef.current !== groupId) {
      renderedGroupRef.current = groupId
      pendingRestoreAnchorRef.current = null
      setLocatedMessageId(null)
      const anchor = getGroupChatReadingAnchor(groupId)
      if (!anchor || anchor.atLatest) {
        node.scrollTop = node.scrollHeight
        pinnedToLatestRef.current = true
        setAwayFromLatest(false)
        scrollMetricsRef.current = {
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight
        }
        saveGroupChatReadingAnchor(groupId, captureGroupChatReadingAnchor(node))
      } else if (!hasMessages) {
        // The group's cached home mounted with an empty list before its async
        // refresh arrives. Keep the old scrolled-up anchor pending instead of
        // treating the empty viewport as "at latest" and overwriting it when
        // messages load.
        pendingRestoreAnchorRef.current = anchor
        node.scrollTop = Math.max(0, anchor.scrollTop)
        pinnedToLatestRef.current = false
        setAwayFromLatest(true)
        scrollMetricsRef.current = {
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight
        }
      } else {
        restoreGroupChatReadingAnchor(node, anchor)
        const atLatest = isNearLatestEdge(node)
        pinnedToLatestRef.current = atLatest
        setAwayFromLatest(!atLatest)
        scrollMetricsRef.current = {
          scrollTop: node.scrollTop,
          clientHeight: node.clientHeight,
          scrollHeight: node.scrollHeight
        }
      }
      return
    }
    const pendingAnchor = pendingRestoreAnchorRef.current
    if (pendingAnchor) {
      if (!hasMessages) return
      pendingRestoreAnchorRef.current = null
      restoreGroupChatReadingAnchor(node, pendingAnchor)
      const atLatest = isNearLatestEdge(node)
      pinnedToLatestRef.current = atLatest
      setAwayFromLatest(!atLatest)
      scrollMetricsRef.current = {
        scrollTop: node.scrollTop,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight
      }
      return
    }
    const previous = scrollMetricsRef.current
    const currentScrollTop = node.scrollTop
    const previousScrollTop = previous?.scrollTop ?? currentScrollTop
    const movedWithoutScrollEvent = Math.abs(currentScrollTop - previousScrollTop) > 1
    const movedUpBeforeGrowth =
      movedWithoutScrollEvent &&
      previous !== null &&
      previous.clientHeight > 0 &&
      previous.scrollHeight > 0 &&
      previous.scrollHeight - currentScrollTop - previous.clientHeight >
        GROUP_CHAT_BOTTOM_THRESHOLD_PX
    const shouldFollowLatest = pinnedToLatestRef.current && !movedUpBeforeGrowth
    if (shouldFollowLatest) {
      node.scrollTop = node.scrollHeight
      pinnedToLatestRef.current = true
      setAwayFromLatest(false)
    } else {
      pinnedToLatestRef.current = false
      setAwayFromLatest(true)
    }
    scrollMetricsRef.current = {
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight
    }
    saveGroupChatReadingAnchor(groupId, captureGroupChatReadingAnchor(node))
  }, [groupId, home, messages.length])

  useEffect(() => {
    return () => {
      useHomeNavigation.getState().clearGroupMessage(groupId)
    }
  }, [groupId])

  useEffect(() => {
    if (!groupMessageFocus) return
    if (!messages.some((message) => message.id === groupMessageFocus.messageId)) return
    const node = scrollRef.current
    if (!node) return
    const target = Array.from(node.querySelectorAll<HTMLElement>('[data-group-message-id]')).find(
      (element) => element.dataset.groupMessageId === groupMessageFocus.messageId
    )
    if (!target) return
    locateMessage(groupMessageFocus.messageId)
    useHomeNavigation.getState().clearGroupMessage(groupId, groupMessageFocus.requestId)
  }, [groupMessageFocus, groupId, locateMessage, messages])

  const memberNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const bot of bots) map.set(bot.slug, bot.name)
    return map
  }, [bots])
  const recipientPreview = useMemo(
    () => previewGroupRecipients(home?.group, bots, draft.trim(), recipientPref),
    [bots, draft, home?.group, recipientPref]
  )
  const failedByMessage = useMemo(
    () => failedTargetsByMessage(home?.failedDeliveries),
    [home?.failedDeliveries]
  )

  const retryFailed = async (
    sourceMessageId: string,
    targets: readonly string[]
  ): Promise<void> => {
    if (retrying[sourceMessageId]) return
    setRetrying((prev) => ({ ...prev, [sourceMessageId]: true }))
    const outcome = await retryBotGroupMessage(groupId, sourceMessageId, targets)
    if (!outcome.ok) {
      void logFrontendError({
        level: 'warn',
        source: 'GroupChatPanel.retry',
        message: 'Group message retry failed'
      })
      toast.error('Could not retry the failed members', { description: outcome.message })
      // Keep pending locked through refresh so a changed failed-member list
      // cannot be clicked again in its stale shape.
      await refreshHome(groupId)
      setRetrying((prev) => {
        const next = { ...prev }
        delete next[sourceMessageId]
        return next
      })
      return
    }
    // The persistent queue is authoritative: refresh before unlocking so the
    // UI never keeps a stale Retried state or hides a still-failed target.
    await refreshHome(groupId)
    setRetrying((prev) => {
      const next = { ...prev }
      delete next[sourceMessageId]
      return next
    })
    void logFrontendError({
      level: 'info',
      source: 'GroupChatPanel.retry',
      message: 'Group message retry queued'
    })
    toast.success(
      targets.length > 0
        ? `Retry queued for ${targets.map((slug) => `@${slug}`).join(', ')}`
        : 'Retry queued for the failed members'
    )
  }

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || sending) return
    if (!recipientPreview.valid) {
      toast.error('Check the recipients before sending', {
        description: recipientPreview.error ?? undefined
      })
      return
    }
    setSending(true)
    const input =
      recipientPreview.mode === 'mentions'
        ? { body }
        : { body, mentions: recipientPreview.explicitMentions }
    const outcome = await sendBotGroupMessage(groupId, input)
    setSending(false)
    if (!outcome.ok) {
      void logFrontendError({
        level: 'warn',
        source: 'GroupChatPanel.send',
        message: 'Group message send failed'
      })
      toast.error('Could not send the message', { description: outcome.message })
      return
    }
    if (outcome.data) {
      recordMessage(outcome.data)
      if (outcome.data.mentions.join('\u0000') !== recipientPreview.targets.join('\u0000')) {
        void logFrontendError({
          level: 'warn',
          source: 'GroupChatPanel.send',
          message: 'Group recipients differed from the preview'
        })
        toast.warning('Recipients changed while sending', {
          description: `Sent to ${outcome.data.mentions.map((slug) => `@${slug}`).join(', ') || 'nobody'}.`
        })
      }
      void logFrontendError({
        level: 'info',
        source: 'GroupChatPanel.send',
        message: 'Group message acknowledged'
      })
    }
    setDrafts((prev) => (prev[groupId] === draft ? { ...prev, [groupId]: '' } : prev))
    await refreshHome(groupId)
  }

  if (!home) {
    return (
      <div
        data-testid="group-chat-panel"
        className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground"
      >
        Loading group…
      </div>
    )
  }

  const { group } = home
  return (
    <div
      data-testid="group-chat-panel"
      data-group-id={group.id}
      className="flex h-full min-h-0 flex-col bg-background"
    >
      <div className="flex shrink-0 flex-col gap-1.5 border-b-[0.5px] border-border px-4 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="truncate text-sm font-semibold text-foreground">{group.name}</h1>
          <span className="text-2xs text-muted-foreground">
            {group.members.length === 1 ? '1 bot' : `${group.members.length} bots`}
          </span>
        </div>
        {group.description ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{group.description}</p>
        ) : null}
        <div className="flex flex-wrap gap-1.5">
          {group.members.map((member) => (
            <button
              key={member.botSlug}
              type="button"
              data-testid={`group-member-chip-${member.botSlug}`}
              onClick={() => setDraft(insertMention(draft, member.botSlug))}
              className="inline-flex items-center gap-1 rounded-full border-[0.5px] border-border bg-background px-2 py-0.5 text-2xs text-secondary-foreground transition-colors hover:bg-foreground/[0.04]"
            >
              @{member.botSlug}
              {memberNames.get(member.botSlug) ? (
                <span className="text-muted-foreground">{memberNames.get(member.botSlug)}</span>
              ) : null}
            </button>
          ))}
        </div>
        <GroupChatSearch
          key={group.id}
          messages={messages}
          awayFromLatest={awayFromLatest}
          onLocate={locateFromUser}
          onReturnToLatest={returnToLatest}
        />
      </div>

      <GroupApprovalsPanel key={group.id} groupId={group.id} />

      <div
        ref={scrollRef}
        data-testid="group-chat-messages"
        onScroll={handleMessagesScroll}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-3"
      >
        {messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1 text-center">
            <p className="text-xs text-muted-foreground">No messages yet.</p>
            <p className="text-2xs text-muted-foreground">
              Mention a bot with @BotName or @slug to start a group turn.
            </p>
          </div>
        ) : (
          messages.map((message) => {
            const owner = message.senderKind === 'owner'
            const system = message.senderKind === 'system'
            const failedTargets = failedByMessage.get(message.id)
            const retryingMessage = retrying[message.id] === true
            return (
              <div
                key={message.id}
                data-testid={`group-message-${message.id}`}
                data-group-message-id={message.id}
                data-sender-kind={message.senderKind}
                data-located={locatedMessageId === message.id ? 'true' : undefined}
                className={cn(
                  'flex max-w-[92%] flex-col gap-1 rounded-lg border-[0.5px] px-3 py-2',
                  owner
                    ? 'self-end border-foreground/15 bg-foreground/[0.06]'
                    : system
                      ? 'self-center border-destructive/30 bg-destructive/[0.04]'
                      : 'self-start border-border bg-background/60',
                  locatedMessageId === message.id && 'ring-1 ring-foreground/40'
                )}
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="text-2xs font-medium text-secondary-foreground">
                    {senderLabel(message)}
                  </span>
                  <span className="text-2xs text-muted-foreground">
                    {message.createdAt > 0 ? formatRailRelativeTime(message.createdAt) : ''}
                  </span>
                </div>
                <p className="text-xs leading-relaxed whitespace-pre-wrap text-foreground">
                  {message.body}
                </p>
                {system && message.itemId?.trim() ? (
                  <GroupSystemItemLink
                    messageId={message.id}
                    groupId={group.id}
                    itemId={message.itemId.trim()}
                  />
                ) : null}
                {message.mentions.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {message.mentions.map((mention) => (
                      <span
                        key={`${message.id}-${mention}`}
                        className="rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-2xs text-secondary-foreground"
                      >
                        @{mention}
                      </span>
                    ))}
                  </div>
                ) : null}
                {failedTargets && failedTargets.length > 0 ? (
                  <div
                    data-testid={`group-failed-deliveries-${message.id}`}
                    data-failed-bots={failedTargets.join(',')}
                    className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-md border-[0.5px] border-destructive/30 bg-destructive/[0.04] px-2 py-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-2xs font-medium text-destructive">
                        Failed deliveries:
                      </span>
                      {failedTargets.map((slug) => (
                        <span
                          key={`${message.id}-failed-${slug}`}
                          data-testid={`group-failed-target-${message.id}-${slug}`}
                          className="rounded-full border-[0.5px] border-destructive/30 bg-background px-1.5 py-0.5 text-2xs text-destructive"
                        >
                          @{slug}
                        </span>
                      ))}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`group-retry-${message.id}`}
                      data-retry-message={message.id}
                      data-failed-bots={failedTargets.join(',')}
                      data-retry-status={retryingMessage ? 'pending' : 'idle'}
                      disabled={retryingMessage}
                      onClick={() => void retryFailed(message.id, failedTargets)}
                    >
                      {retryingMessage
                        ? 'Retrying…'
                        : failedTargets.length === 1
                          ? `Retry @${failedTargets[0]}`
                          : `Retry ${failedTargets.length} failed members`}
                    </Button>
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>

      <form
        className="flex shrink-0 flex-col gap-2 border-t-[0.5px] border-border p-3"
        onSubmit={(event) => {
          event.preventDefault()
          void send()
        }}
      >
        <GroupRecipientPicker
          group={group}
          bots={bots}
          preference={recipientPref}
          preview={recipientPreview}
          onChange={setRecipientPref}
        />
        <textarea
          data-testid="group-chat-input"
          aria-label="Message the group"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.preventDefault()
              void send()
            }
          }}
          placeholder="Message the group… use @ to wake one member for this message only"
          rows={2}
          className={cn(PANEL_FIELD_CLASS, 'w-full resize-none px-2.5 py-2')}
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            The preview names every member this message will wake; a single @mention never changes
            the default recipients.
          </span>
          <Button
            type="submit"
            size="xs"
            data-testid="group-chat-send"
            disabled={sending || !draft.trim() || !recipientPreview.valid}
          >
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </form>
    </div>
  )
}
