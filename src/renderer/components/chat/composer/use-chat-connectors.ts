import { useEffect } from 'react'
import { toast } from 'sonner'
import type { AcpSession } from '@/stores/acp-store'
import { useBotConnectorsStore } from '@/stores/bot-connectors-store'
import type { ComposerConnectorsProps, ConnectorsHost } from './connectors-menu-model'

/** Live connector props for a Bot surface (or a host-only surface when botSlug is null). */
export function useComposerConnectors(botSlug: string | null): ComposerConnectorsProps {
  const statuses = useBotConnectorsStore((state) => state.statuses)
  const binding = useBotConnectorsStore((state) => (botSlug ? state.configs[botSlug] : undefined))
  const composio = useBotConnectorsStore((state) => state.composio)
  const composioLoading = useBotConnectorsStore((state) => state.composioLoading)
  const statusesLoading = useBotConnectorsStore((state) => state.statusesLoading)
  const loadStatuses = useBotConnectorsStore((state) => state.loadStatuses)
  const loadConfig = useBotConnectorsStore((state) => state.loadConfig)
  const loadComposioStatus = useBotConnectorsStore((state) => state.loadComposioStatus)

  useEffect(() => {
    const state = useBotConnectorsStore.getState()
    if (state.statuses === null && !state.statusesLoading) {
      void loadStatuses()
    }
  }, [loadStatuses])

  useEffect(() => {
    if (botSlug) void loadConfig(botSlug)
  }, [botSlug, loadConfig])

  const composioConnected = statuses?.some((status) => status.id === 'composio' && status.connected)
  const composioLoaded = composio !== null
  useEffect(() => {
    if (!composioConnected || composioLoaded) return
    const state = useBotConnectorsStore.getState()
    if (state.composio === null && !state.composioLoading && !state.composioError) {
      void loadComposioStatus()
    }
  }, [composioConnected, composioLoaded, loadComposioStatus])

  return {
    statuses: statuses ?? [],
    composio,
    botSlug,
    binding: botSlug ? (binding ?? null) : null,
    // Writes are offered only after this Bot's binding read succeeded; an
    // unloaded or failed read must never save the empty fallback over it.
    onToggle:
      botSlug && binding
        ? (id, enabled) => {
            if (id !== 'github' && id !== 'google' && id !== 'composio') return
            void useBotConnectorsStore
              .getState()
              .saveConfig(botSlug, (current) => ({
                ...current,
                [id]: { ...current[id], enabled }
              }))
              .then((result) => {
                if (!result.ok) {
                  toast.error('无法保存连接器配置', { description: result.message })
                }
              })
          }
        : undefined,
    // Same forced probe refresh as Bot Settings → Connectors detail: bypass
    // both the host status cache and the cached Composio app state.
    onRefresh: () => {
      if (botSlug && !binding) void loadConfig(botSlug, true)
      void useBotConnectorsStore.getState().refreshConnectors()
    },
    refreshing: statusesLoading || composioLoading
  }
}

/**
 * The chat composer's connectors: real external-platform integrations (GitHub,
 * Google / Gmail, …), never MCP servers. In a Bot chat it reads that Bot's own
 * persisted connector binding plus the live host probe, so switching Bots or
 * sessions updates the highlighted logos and panel immediately. An ordinary
 * project chat shows the host's connected connectors.
 */
export function useChatConnectors(session: AcpSession): {
  connectors: ComposerConnectorsProps
  host: ConnectorsHost
} {
  const connectors = useComposerConnectors(session.botSlug ?? null)
  return {
    connectors,
    host: 'chat-current'
  }
}
