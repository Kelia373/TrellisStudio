import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { FolderOpen, Plus, Settings } from '@/components/icons'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import {
  RAIL_SECTION_BUTTON_CLASS,
  RailSectionHeader
} from '@/components/sidebar/rail-section-header'
import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { type BotView, listBots, openBotFolder } from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

/** `ACP` or `OpenCode`, as the row's engine tag. */
function engineLabel(bot: BotView): string {
  return bot.engineBinding.kind === 'opencode-api' ? 'OpenCode' : 'ACP'
}

/**
 * The Rail's `Bots` section: one row per bot, with the three things a bot is
 * for — start a chat as it, open its own folder, open its settings.
 *
 * Mounted only while `experimentalBot` is on, so the off state leaves no row,
 * no header and no divider behind. A bot chat starts in the bot's own folder
 * (the host accepts it as a workspace) and is unassigned like any other
 * non-project chat.
 */
export function BotsSection(): React.JSX.Element | null {
  const enabled = useAppSettingsStore((state) => state.settings.experimentalBot)
  const collapsed = useRailCollapsed()
  // The settings modal is where a bot is created, renamed or deleted: when it
  // closes, the list on the Rail may be stale.
  const [bots, setBots] = useState<BotView[]>([])
  const [busySlug, setBusySlug] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    const outcome = await listBots()
    if (outcome.ok) setBots(outcome.data ?? [])
  }, [])

  useEffect(() => {
    if (!enabled) {
      setBots([])
      return
    }
    void refresh()
  }, [enabled, refresh])

  // The settings modal is where a bot is created, renamed or deleted: when it
  // closes, the list on the Rail may be stale.
  useEffect(() => {
    if (!enabled) return
    return useSettingsModalStore.subscribe((state, previous) => {
      if (previous.view !== null && state.view === null) void refresh()
    })
  }, [enabled, refresh])

  // The narrow Rail has no room for a row's text and buttons, so the section
  // is absent there rather than overflowing.
  if (!enabled || collapsed) return null

  const openSettings = (): void => {
    useSettingsModalStore.getState().openApp()
  }

  const newChat = async (bot: BotView): Promise<void> => {
    const agentConfigId = bot.engineBinding.agentId ?? cachedLastSelectedAgentId()
    if (!agentConfigId) {
      toast.error('Choose an agent for this bot first')
      return
    }
    setBusySlug(bot.slug)
    try {
      const sessionId = await useAcpStore.getState().startChat(
        agentConfigId,
        // The bot's own default workspace wins; its folder is the fallback.
        bot.defaultWorkingDir || bot.folderPath,
        undefined,
        '',
        { botSlug: bot.slug }
      )
      useWorkspaceStore.getState().addAgentChatTab(sessionId)
    } catch (error) {
      void logFrontendError({
        level: 'error',
        source: 'BotsSection.newChat',
        message: `Could not start a chat as ${bot.slug} (${String(error)})`
      })
      toast.error('Could not start the chat', {
        description: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setBusySlug(null)
    }
  }

  const openFolder = async (bot: BotView): Promise<void> => {
    const outcome = await openBotFolder(bot.slug)
    if (!outcome.ok) {
      toast.error('Could not open the bot folder', { description: outcome.message })
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="px-2">
        <RailSectionHeader label="Bots">
          <button
            type="button"
            className={RAIL_SECTION_BUTTON_CLASS}
            aria-label="New bot"
            title="New bot"
            onClick={openSettings}
          >
            <Plus size={12} />
          </button>
        </RailSectionHeader>
      </div>
      {bots.length === 0 ? (
        <p className="px-4 pb-2 text-xs text-muted-foreground">No bots yet.</p>
      ) : (
        <ul className="flex flex-col gap-0.5 px-1.5 pb-1">
          {bots.map((bot) => (
            <li key={bot.slug} className="group flex items-center gap-1">
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-secondary-foreground hover:bg-foreground/[0.04] hover:text-foreground disabled:opacity-60"
                disabled={busySlug === bot.slug}
                onClick={() => void newChat(bot)}
                title={`Start a chat as ${bot.name}`}
              >
                <span
                  aria-hidden="true"
                  className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-muted text-2xs font-medium uppercase text-muted-foreground"
                >
                  {bot.name.slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                <span className="shrink-0 text-2xs text-muted-foreground">{engineLabel(bot)}</span>
              </button>
              <button
                type="button"
                className="size-6 shrink-0 rounded-sm text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                aria-label={`Open ${bot.name} folder`}
                title="Open folder"
                onClick={() => void openFolder(bot)}
              >
                <FolderOpen size={12} className="mx-auto" />
              </button>
              <button
                type="button"
                className="mr-1 size-6 shrink-0 rounded-sm text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                aria-label={`${bot.name} settings`}
                title="Bot settings"
                onClick={openSettings}
              >
                <Settings size={12} className="mx-auto" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
