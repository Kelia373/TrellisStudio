/**
 * Independent in-group search over the already loaded group messages. No
 * backend search or extra storage: it only matches the messages handed in by
 * the group panel and asks the panel to locate the chosen message on screen.
 */

import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import type { BotGroupMessage } from '@/lib/bot-groups-api'
import { cn } from '@/lib/utils'

export interface GroupChatSearchProps {
  /** Currently loaded group timeline messages (the entire searchable range). */
  messages: readonly BotGroupMessage[]
  awayFromLatest: boolean
  onLocate: (messageId: string) => void
  onReturnToLatest: () => void
}

function senderLabelFor(message: BotGroupMessage): string {
  if (message.senderKind === 'owner') return 'Owner'
  if (message.senderKind === 'system') return 'System'
  return `@${message.senderSlug ?? 'bot'}`
}

function resultSnippet(body: string): string {
  return body.length > 160 ? `${body.slice(0, 159)}…` : body
}

export function GroupChatSearch({
  messages,
  awayFromLatest,
  onLocate,
  onReturnToLatest
}: GroupChatSearchProps): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const normalizedQuery = query.trim().toLowerCase()
  const matches = useMemo(() => {
    if (!normalizedQuery) return []
    return messages.filter((message) => {
      const body = message.body.toLowerCase()
      const sender = senderLabelFor(message).toLowerCase()
      return body.includes(normalizedQuery) || sender.includes(normalizedQuery)
    })
  }, [messages, normalizedQuery])
  const activeIndex = matches.length === 0 ? 0 : Math.min(selectedIndex, matches.length - 1)

  const locateAt = (index: number): void => {
    const match = matches[index]
    if (!match) return
    setSelectedIndex(index)
    onLocate(match.id)
  }

  return (
    <div
      data-testid="group-chat-search"
      className="flex flex-wrap items-center gap-1.5 rounded-md border-[0.5px] border-border bg-muted/30 p-2"
    >
      <input
        type="search"
        data-testid="group-chat-search-input"
        aria-label="Search loaded group messages"
        placeholder="Search loaded messages…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setSelectedIndex(0)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (matches.length > 0) locateAt(activeIndex)
          } else if (event.key === 'Escape') {
            setQuery('')
            setSelectedIndex(0)
          }
        }}
        className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-[10rem] flex-1 px-2 text-xs')}
      />
      <span
        data-testid="group-chat-search-scope"
        className="text-2xs text-muted-foreground"
        title="Search only covers messages already loaded into this view."
      >
        Loaded messages only ({messages.length})
      </span>
      {normalizedQuery && matches.length === 0 ? (
        <span
          data-testid="group-chat-search-empty"
          role="status"
          className="text-2xs text-muted-foreground"
        >
          No matches in loaded messages.
        </span>
      ) : null}
      {matches.length > 0 ? (
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="group-chat-search-prev"
            aria-label="Previous match"
            onClick={() => locateAt((activeIndex - 1 + matches.length) % matches.length)}
          >
            Prev
          </Button>
          <span
            data-testid="group-chat-search-count"
            aria-live="polite"
            className="min-w-8 text-center text-2xs text-muted-foreground"
          >
            {activeIndex + 1} / {matches.length}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="group-chat-search-next"
            aria-label="Next match"
            onClick={() => locateAt((activeIndex + 1) % matches.length)}
          >
            Next
          </Button>
        </div>
      ) : null}
      {awayFromLatest ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="group-chat-return-latest"
          onClick={onReturnToLatest}
        >
          Return to latest
        </Button>
      ) : null}
      {normalizedQuery && matches.length > 0 ? (
        <div
          data-testid="group-chat-search-results"
          className="flex max-h-40 w-full flex-col gap-1 overflow-y-auto rounded-md border-[0.5px] border-border bg-card p-1"
        >
          {matches.map((message, index) => {
            const active = index === activeIndex
            return (
              <button
                key={message.id}
                type="button"
                data-testid={`group-chat-search-result-${message.id}`}
                aria-current={active ? 'true' : undefined}
                onClick={() => locateAt(index)}
                className={cn(
                  'flex w-full flex-col items-start gap-0.5 rounded px-1.5 py-1 text-left text-xs transition-colors hover:bg-foreground/[0.04]',
                  active ? 'bg-foreground/[0.08] text-foreground' : 'text-secondary-foreground'
                )}
              >
                <span className="text-2xs font-medium text-muted-foreground">
                  {senderLabelFor(message)}
                </span>
                <span className="line-clamp-2 break-words">{resultSnippet(message.body)}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
