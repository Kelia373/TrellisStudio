/**
 * Right-click context menu for a Bot row in the Rail.
 *
 * Keeps the Rail row minimal by consolidating all secondary actions here:
 * New chat, Pause/Resume bot, Bot settings, Open folder, Copy path, and
 * destructive Delete bot.
 */

import {
  Copy,
  FolderOpen,
  Home,
  MessageSquarePlus,
  Pause,
  RefreshCw,
  Settings,
  Trash2
} from '@/components/icons'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator
} from '@/components/ui/context-menu'
import type { BotView } from '@/lib/bots-api'
import { isTauriContext } from '@/lib/tauri-runtime'

const MENU_ICON = 'mr-2 size-3.5 shrink-0'

export interface BotContextMenuContentProps {
  bot: BotView
  busy?: boolean
  onRestartMainChat: (bot: BotView) => void
  onNewChat: (bot: BotView) => void
  onToggleEnabled: (bot: BotView) => void
  onOpenSettings: (bot: BotView) => void
  onOpenFolder: (bot: BotView) => void
  onCopyPath: (bot: BotView) => void
  onRequestDelete: (bot: BotView) => void
}

export function BotContextMenuContent({
  bot,
  busy = false,
  onRestartMainChat,
  onNewChat,
  onToggleEnabled,
  onOpenSettings,
  onOpenFolder,
  onCopyPath,
  onRequestDelete
}: BotContextMenuContentProps): React.JSX.Element {
  const paused = bot.enabled === false
  const isDesktop = isTauriContext()
  return (
    <ContextMenuContent className="w-48">
      <ContextMenuItem disabled={busy} onSelect={() => onRestartMainChat(bot)}>
        <Home className={MENU_ICON} />
        Restart main chat
      </ContextMenuItem>
      <ContextMenuItem disabled={busy} onSelect={() => onNewChat(bot)}>
        <MessageSquarePlus className={MENU_ICON} />
        New chat
      </ContextMenuItem>
      <ContextMenuItem disabled={busy} onSelect={() => onToggleEnabled(bot)}>
        {paused ? <RefreshCw className={MENU_ICON} /> : <Pause className={MENU_ICON} />}
        {paused ? 'Resume bot' : 'Pause bot'}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onOpenSettings(bot)}>
        <Settings className={MENU_ICON} />
        Bot settings
      </ContextMenuItem>
      {isDesktop ? (
        <ContextMenuItem onSelect={() => onOpenFolder(bot)}>
          <FolderOpen className={MENU_ICON} />
          Open folder
        </ContextMenuItem>
      ) : null}
      <ContextMenuItem onSelect={() => onCopyPath(bot)}>
        <Copy className={MENU_ICON} />
        Copy path
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem variant="destructive" onSelect={() => onRequestDelete(bot)}>
        <Trash2 className={MENU_ICON} />
        Delete bot…
      </ContextMenuItem>
    </ContextMenuContent>
  )
}
