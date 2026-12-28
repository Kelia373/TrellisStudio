import type {
  BotApprovalOriginLink,
  BotGroupOriginLink,
  BotItemOriginLink,
  BotMailThreadOriginLink
} from '@/lib/bot-item-origin-links'
import type { BotHomeItem } from './BotHomePanel'

const chipClass =
  'inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-left text-2xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.08] hover:text-foreground'

export function BotItemSourceLinks({
  item,
  links,
  onOpenGroupSource,
  onOpenMailSource,
  onOpenApprovalSource
}: {
  item: BotHomeItem
  links: readonly BotItemOriginLink[]
  onOpenGroupSource?: (item: BotHomeItem, link: BotGroupOriginLink) => void
  onOpenMailSource?: (item: BotHomeItem, link: BotMailThreadOriginLink) => void
  onOpenApprovalSource?: (item: BotHomeItem, link: BotApprovalOriginLink) => void
}): React.JSX.Element | null {
  if (links.length === 0) return null
  return (
    <>
      {links.map((link) => {
        if (link.kind === 'bot_group') {
          return (
            <button
              key={`${link.kind}-${link.index}`}
              type="button"
              data-testid={`bot-home-group-source-${item.id}-${link.index}`}
              onClick={() => onOpenGroupSource?.(item, link)}
              className={chipClass}
            >
              <span className="truncate">来源消息{link.name ? `：${link.name}` : ''}</span>
            </button>
          )
        }
        if (link.kind === 'bot_mail_thread') {
          return (
            <button
              key={`${link.kind}-${link.index}`}
              type="button"
              data-testid={`bot-home-mail-source-${item.id}-${link.index}`}
              onClick={() => onOpenMailSource?.(item, link)}
              className={chipClass}
            >
              <span className="truncate">协作线程：{link.subject || link.threadId || '会话'}</span>
            </button>
          )
        }
        return (
          <button
            key={`${link.kind}-${link.index}`}
            type="button"
            data-testid={`bot-home-approval-source-${item.id}-${link.index}`}
            onClick={() => onOpenApprovalSource?.(item, link)}
            className={chipClass}
          >
            <span className="truncate">审批记录</span>
          </button>
        )
      })}
    </>
  )
}
