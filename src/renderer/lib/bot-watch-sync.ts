/**
 * Renderer facade for the host's `bots` watch. Every carrier speaks `/ws`
 * (desktop over its IPC Channel), so one subscription keeps the bot store,
 * item caches and collaborative groups in sync across editor saves,
 * background memory tools and remote clients.
 */
import type { BotsWatchDelta, BotsWatchState } from '@shared/types/web-protocol.types'
import { type AcpTransport, getAcpTransport } from '@/lib/acp-transport'
import { logFrontendError } from '@/lib/log-api'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotMailStore } from '@/stores/bot-mail-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

const SOURCE = 'bot-watch-sync'

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Subscribe the bot store to host bot and bot-file changes. Returns the stop. */
export function startBotWatchSync(transport: AcpTransport = getAcpTransport()): () => void {
  void useSessionBindingsStore.getState().hydrateFromHost()
  void useModelPoolsStore.getState().refresh()
  const refresh = (): void => {
    void useBotWorkspaceStore.getState().refreshBots()
  }
  const stop = transport.watches?.subscribe<BotsWatchState, BotsWatchDelta>('bots', {
    onState: () => refresh(),
    onDelta: (delta) => {
      if (delta?.event === 'bot_items_changed') {
        const slug = delta.slug
        if (slug) {
          void useBotItemsStore.getState().refresh(slug, true)
          void useBotMailStore.getState().refreshForBot(slug)
        } else
          void useBotItemsStore.getState().refreshAll(
            useBotWorkspaceStore.getState().bots.map((bot) => bot.slug),
            true
          )
        void useBotGroupsStore.getState().refreshAllHomes()
        return
      }
      if (delta?.event === 'bot_groups_changed') {
        void useBotGroupsStore.getState().refreshGroups()
        return
      }
      if (delta?.event === 'bot_group_changed') {
        if (delta.groupId) void useBotGroupsStore.getState().refreshHome(delta.groupId)
        return
      }
      if (delta?.event === 'provider_cooldown_changed') {
        void useModelPoolsStore.getState().refreshCooldowns()
        return
      }
      if (delta?.event === 'model_pools_changed') {
        void useModelPoolsStore.getState().refreshPools()
        return
      }
      if (delta?.event === 'bots_changed' || delta?.event === 'bot_file_changed') refresh()
    },
    onRefused: (error) => {
      void logFrontendError({
        level: 'warn',
        source: SOURCE,
        message: `bots watch refused; the bot list will not auto-refresh: ${describe(error)}`
      })
    }
  })
  if (!stop) {
    void logFrontendError({
      level: 'warn',
      source: SOURCE,
      message: 'transport has no watches; the bot list will not auto-refresh'
    })
  }
  return () => stop?.()
}
