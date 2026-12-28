import { useEffect } from 'react'
import { useHomeNavigation } from '@/components/bots/home-navigation'
import { ChevronRight, ListChecks } from '@/components/icons'
import type { SessionId } from '@/lib/acp-api'
import { cn } from '@/lib/utils'
import { botWorkspaceId } from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import type { ItemWakeInfo } from './chat-timeline'

function shortItemRef(itemId: string, number?: number | string, wakeNumber?: string): string {
  if (number !== undefined && number !== null && String(number).trim()) return `#${number}`
  if (wakeNumber) return `#${wakeNumber}`
  const trimmed = itemId.trim()
  if (!trimmed) return ''
  if (/^\d+$/.test(trimmed)) return `#${trimmed}`
  return `#${trimmed.length > 12 ? trimmed.slice(0, 8) : trimmed}`
}

/**
 * Minimal single-line owner wake hint replacing the raw `[Orca:ITEMS]` prompt
 * in the main canvas (`[icon] 你 更新了 #28 <事项> ›`). Clicking reveals the
 * item in the bot's right-side Home detail view. The regular handling status
 * and bot reply render naturally below it as the next turn.
 */
export function ItemWakeCapsule({
  itemWake,
  sessionId
}: {
  itemWake: ItemWakeInfo
  sessionId: SessionId
}): React.JSX.Element {
  const botSlug = useAcpStore((state) => {
    const session = state.sessions[sessionId]
    if (session?.botSlug) return session.botSlug
    return state.sessionIndex.find((entry) => entry.id === sessionId)?.botSlug
  })
  const item = useBotItemsStore((state) =>
    botSlug && itemWake.itemId
      ? state.itemsBySlug[botSlug]?.find((candidate) => candidate.id === itemWake.itemId)
      : undefined
  )
  const title = (item?.title || itemWake.title || '事项').trim()
  const ref = shortItemRef(itemWake.itemId, item?.number, itemWake.number)
  const clickable = Boolean(botSlug && itemWake.itemId)

  useEffect(() => {
    if (!botSlug || !itemWake.itemId || item) return
    void useBotItemsStore.getState().refresh(botSlug)
  }, [botSlug, itemWake.itemId, item])

  const openItem = async (): Promise<void> => {
    if (!botSlug || !itemWake.itemId) return
    const items = useBotItemsStore.getState()
    if (!items.itemsBySlug[botSlug]?.some((candidate) => candidate.id === itemWake.itemId)) {
      await items.refresh(botSlug, true)
    }
    const workspaceId = botWorkspaceId(botSlug)
    const layout = useShellLayoutStore.getState()
    layout.setLastColumnTab(workspaceId, 'home')
    layout.setSidePanelVisible(true, workspaceId)
    useHomeNavigation.getState().requestHomeItem(workspaceId, itemWake.itemId)
  }

  return (
    <div data-testid="item-wake-row" className="my-1 flex min-w-0 items-center justify-start">
      <button
        type="button"
        data-testid={`item-wake-capsule-${itemWake.itemId || 'unknown'}`}
        data-item-id={itemWake.itemId}
        data-action={itemWake.action || undefined}
        aria-label={`更新了 ${ref} ${title}`.trim()}
        onClick={() => void openItem()}
        disabled={!clickable}
        className={cn(
          'group inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-0 py-0.5 text-left text-xs leading-5 text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-default'
        )}
      >
        <ListChecks
          size={13}
          strokeWidth={2}
          aria-hidden="true"
          className="shrink-0 text-muted-foreground/80"
        />
        <span className="shrink-0 font-medium text-foreground/85">你</span>
        <span className="shrink-0">更新了</span>
        {ref ? <span className="shrink-0 font-medium text-foreground">{ref}</span> : null}
        <span className="max-w-64 truncate">{title}</span>
        <ChevronRight
          size={13}
          aria-hidden="true"
          className="shrink-0 text-muted-foreground/60 transition-transform duration-150 ease-out group-hover:translate-x-0.5"
        />
      </button>
    </div>
  )
}
