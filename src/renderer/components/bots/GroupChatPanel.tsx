/**
 * Group workspace main canvas: the durable collaborative group timeline and
 * owner composer. The owner mentions members with `@BotName` or `@slug`; the
 * host persists the message and lazily wakes only those mentioned members.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import type { BotGroupMessage } from '@/lib/bot-groups-api'
import { sendBotGroupMessage } from '@/lib/bot-groups-api'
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
  const bots = useBotWorkspaceStore((state) => state.bots)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void refreshHome(groupId)
  }, [groupId, refreshHome])

  const messages = home?.messages ?? []
  const latestTimestamp = messages.length > 0 ? messages[messages.length - 1].createdAt : 0

  useEffect(() => {
    if (!home) return
    markRead(groupId, Math.max(latestTimestamp, Date.now()))
  }, [home, groupId, latestTimestamp, markRead])

  useEffect(() => {
    if (messages.length === 0) return
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages])

  const memberNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const bot of bots) map.set(bot.slug, bot.name)
    return map
  }, [bots])

  const send = async (): Promise<void> => {
    const body = draft.trim()
    if (!body || sending) return
    setSending(true)
    const outcome = await sendBotGroupMessage(groupId, { body })
    setSending(false)
    if (!outcome.ok) {
      toast.error('Could not send the message', { description: outcome.message })
      return
    }
    setDraft('')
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
              onClick={() => setDraft((current) => insertMention(current, member.botSlug))}
              className="inline-flex items-center gap-1 rounded-full border-[0.5px] border-border bg-background px-2 py-0.5 text-2xs text-secondary-foreground transition-colors hover:bg-foreground/[0.04]"
            >
              @{member.botSlug}
              {memberNames.get(member.botSlug) ? (
                <span className="text-muted-foreground">{memberNames.get(member.botSlug)}</span>
              ) : null}
            </button>
          ))}
        </div>
      </div>

      <div
        ref={scrollRef}
        data-testid="group-chat-messages"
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
            return (
              <div
                key={message.id}
                data-testid={`group-message-${message.id}`}
                data-sender-kind={message.senderKind}
                className={cn(
                  'flex max-w-[92%] flex-col gap-1 rounded-lg border-[0.5px] px-3 py-2',
                  owner
                    ? 'self-end border-foreground/15 bg-foreground/[0.06]'
                    : system
                      ? 'self-center border-destructive/30 bg-destructive/[0.04]'
                      : 'self-start border-border bg-background/60'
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
        <textarea
          data-testid="group-chat-input"
          aria-label="Message the group"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
          placeholder="Message the group… mention @BotName or @slug to wake a member"
          rows={2}
          className={cn(PANEL_FIELD_CLASS, 'w-full resize-none px-2.5 py-2')}
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs text-muted-foreground">
            Only mentioned bots are woken; they read messages since their last reply.
          </span>
          <Button
            type="submit"
            size="xs"
            data-testid="group-chat-send"
            disabled={sending || !draft.trim()}
          >
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </form>
    </div>
  )
}
