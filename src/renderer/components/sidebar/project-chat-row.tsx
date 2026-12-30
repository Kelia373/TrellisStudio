import { ActivityStatusMark } from '@/components/chat/activity-row/ActivityStatusRow'
import type { ChatHistorySidebarEntry } from '@/components/chat/ChatHistoryEntryRow'
import { formatRailRelativeTime, formatRelativeTimeFromMs } from '@/lib/relative-time'

export type ProjectChatEntry = ChatHistorySidebarEntry

/**
 * Live state of one chat row. The single projection
 * (`useAgentChatStatusSignals → useChatLiveState → liveStateOf`) owns all six
 * states: running, needs-you, unread, error, closed and idle.
 */
export type ProjectChatLiveState = 'running' | 'needs-you' | 'unread' | 'error' | 'closed' | 'idle'

/**
 * Accessible and tooltip wording per live state; idle has none (the row shows
 * its time). `unread` is a finished turn the user has not opened yet.
 */
export const CHAT_LIVE_STATE_WORD: Record<ProjectChatLiveState, string | null> = {
  'needs-you': 'Needs you',
  running: 'Running',
  unread: 'Finished · not opened yet',
  error: 'Error',
  closed: 'Closed',
  idle: null
}

/** Fill of a Rail status dot per live state; running is a spinner, idle has none. */
export const RAIL_STATUS_DOT_CLASS: Record<ProjectChatLiveState, string | null> = {
  'needs-you': 'bg-warning',
  running: null,
  unread: 'bg-primary',
  error: 'bg-destructive',
  closed: 'bg-muted-foreground/50',
  idle: null
}

const STATUS_MARK: Record<
  Exclude<ProjectChatLiveState, 'idle'>,
  'running' | 'needs_attention' | 'done' | 'failed' | 'queued'
> = {
  running: 'running',
  'needs-you': 'needs_attention',
  unread: 'done',
  error: 'failed',
  closed: 'queued'
}

/**
 * A 6px status dot in a 12px slot, so it sits on the same lane as the running
 * spinner. Decorative: the row's accessible name and tooltip say the status.
 */
export function RailStatusDot({
  fillClass,
  state
}: {
  fillClass: string
  state: string
}): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      data-rail-status-dot={state}
      className="flex size-3 shrink-0 items-center justify-center"
    >
      <span className={`size-1.5 rounded-full ${fillClass}`} />
    </span>
  )
}

/**
 * Right slot of a chat row, shared by project chats, Bot chats and mobile
 * recents. Both variants project the same six live states through
 * `ActivityStatusMark` and expose `data-live-state` for parity.
 *
 * - `rail` (desktop Rail): one 12px status on the right lane — amber
 *   needs-you mark, yellow running spinner, unread check, destructive error
 *   mark, muted closed dot — or the short time ("3h", "2mo", "1y").
 * - `default` (phone drawer / Bot panel): status mark + wording, or the
 *   relative time ("Closed · 2d" for a closed chat).
 */
export function ChatRowTrail({
  liveState,
  lastActivityAt,
  closed = false,
  variant = 'default'
}: {
  liveState: ProjectChatLiveState
  lastActivityAt: number
  /** Idle time reads "Closed · <time>" when closed. */
  closed?: boolean
  variant?: 'default' | 'rail'
}): React.JSX.Element {
  const statusWord = CHAT_LIVE_STATE_WORD[liveState]
  if (variant === 'rail') {
    if (liveState === 'idle') {
      return (
        <span
          data-live-state="idle"
          className="shrink-0 text-2xs tabular-nums text-muted-foreground"
        >
          {formatRailRelativeTime(lastActivityAt)}
        </span>
      )
    }
    return (
      <span data-live-state={liveState} className="flex shrink-0 items-center">
        <ActivityStatusMark
          status={STATUS_MARK[liveState]}
          size={12}
          decorative={false}
          label={statusWord ?? undefined}
        />
      </span>
    )
  }

  switch (liveState) {
    case 'running':
      return (
        <span data-live-state="running" className="flex shrink-0 items-center">
          <ActivityStatusMark status="running" size={12} decorative={false} label="Running" />
        </span>
      )
    case 'needs-you':
      return (
        <span
          data-live-state="needs-you"
          className="flex shrink-0 items-center gap-1 rounded-md bg-warning/10 px-1.5 text-3xs font-medium text-warning"
        >
          <ActivityStatusMark status="needs_attention" size={8} decorative />
          Needs you
        </span>
      )
    case 'unread':
      return (
        <span
          data-live-state="unread"
          className="flex shrink-0 items-center gap-1 text-2xs font-medium text-foreground"
          title="New activity"
        >
          <ActivityStatusMark status="done" size={8} decorative />
          New
        </span>
      )
    case 'error':
      return (
        <span
          data-live-state="error"
          className="flex shrink-0 items-center gap-1 text-2xs font-medium text-destructive"
        >
          <ActivityStatusMark status="failed" size={8} decorative />
          Error
        </span>
      )
    case 'closed': {
      const time = formatRelativeTimeFromMs(lastActivityAt)
      return (
        <span
          data-live-state="closed"
          className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground"
        >
          <ActivityStatusMark status="queued" size={8} decorative />
          {`Closed · ${time}`}
        </span>
      )
    }
    case 'idle': {
      const time = formatRelativeTimeFromMs(lastActivityAt)
      return (
        <span
          data-live-state="idle"
          className="shrink-0 text-2xs tabular-nums text-muted-foreground"
        >
          {closed ? `Closed · ${time}` : time}
        </span>
      )
    }
  }
}
