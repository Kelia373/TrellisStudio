import type {
  BotConnectorsConfig,
  ComposioStatus,
  ConnectorId,
  ConnectorState,
  ConnectorStatus
} from '@/lib/bots-api'

/**
 * One row in the Connectors panel. A connector is a native external platform
 * (GitHub, Google / Gmail), never an MCP server.
 */
export interface ConnectorRow {
  id: ConnectorId
  name: string
  description: string
  state: ConnectorState
  /** Highlighted/active: enabled for this Bot AND connected, or connected for a non-Bot chat. */
  on: boolean
  /** Enabled in the Bot's connector binding (equals `connected` outside a Bot). */
  enabled: boolean
  connected: boolean
  available: boolean
  comingSoon: boolean
  account?: string | null
  host?: string | null
  detail?: string | null
  loginCommand?: string | null
  guidance?: string | null
}

/**
 * Which composer hosts the panel. The launcher's change applies to the chat it
 * starts; a running chat could still be carrying the previous binding.
 */
export type ConnectorsHost = 'launcher' | 'chat-current' | 'chat-stale'

/** What the panel says above or under the rows. */
export type ConnectorsFootnote = 'none' | 'next-chat' | 'reload-chat'

export interface ConnectorsMenuModel {
  rows: ConnectorRow[]
  /** Highlighted connectors (enabled + connected). */
  onCount: number
  footnote: ConnectorsFootnote
}

/** Props shared by the desktop foot button and the phone Add sheet. */
export interface ComposerConnectorsProps {
  statuses: readonly ConnectorStatus[]
  /** Composio key state + connected accounts, shared live from the store. */
  composio?: ComposioStatus | null
  /** Current Bot session slug; null/undefined in an ordinary project chat. */
  botSlug?: string | null
  /** The Bot's stored connector binding (null while loading or outside a Bot). */
  binding?: BotConnectorsConfig | null
  /** Toggle a Bot's connector binding. */
  onToggle?: (id: ConnectorId, enabled: boolean) => void
  /** Re-run the host probe (manual refresh). */
  onRefresh?: () => void
  refreshing?: boolean
  onReloadChat?: () => void
  reloadDisabled?: boolean
  reloadDisabledReason?: string | null
  reloading?: boolean
}

const FOOTNOTE: Record<ConnectorsHost, ConnectorsFootnote> = {
  launcher: 'next-chat',
  'chat-current': 'none',
  'chat-stale': 'reload-chat'
}

/** Whether the Bot's binding enables this connector (Composio needs at least one checked app). */
export function connectorBindingEnabled(
  config: BotConnectorsConfig | null | undefined,
  id: ConnectorId
): boolean {
  if (!config) return false
  if (id === 'github') return Boolean(config.github.enabled)
  if (id === 'google') return Boolean(config.google.enabled)
  if (id === 'composio') {
    return Boolean(config.composio?.enabled && (config.composio.apps?.length ?? 0) > 0)
  }
  return false
}

function uniqueActiveComposioApps(
  composio: ComposioStatus | null | undefined
): { appSlug: string; accountLabel?: string | null }[] {
  const seen = new Set<string>()
  const apps: { appSlug: string; accountLabel?: string | null }[] = []
  for (const account of composio?.accounts ?? []) {
    if (!account.active) continue
    const slug = account.appSlug.trim().toLowerCase()
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    apps.push({ appSlug: slug, accountLabel: account.accountLabel ?? null })
  }
  return apps
}

/** Effective Composio row state for a Bot (whitelist filtered to active connections). */
function composioRowState(
  status: ConnectorStatus,
  config: BotConnectorsConfig | null | undefined,
  composio: ComposioStatus | null | undefined,
  botSurface: boolean
): { on: boolean; enabled: boolean; account?: string | null; detail?: string | null } {
  const activeApps = uniqueActiveComposioApps(composio)
  if (!botSurface) {
    if (!composio) {
      // First query not finished or failed: app authorization is unverified,
      // so do not light Composio up from the host key flag alone.
      return {
        on: false,
        enabled: false,
        account: status.account,
        detail: 'Composio 状态尚未核实，请刷新重试'
      }
    }
    const labels = activeApps.map((app) => app.appSlug)
    return {
      on: status.connected && composio.configured,
      enabled: status.connected && composio.configured,
      account: labels.length > 0 ? labels.join('、') : status.account,
      detail: status.detail
    }
  }
  const enabled = Boolean(config?.composio?.enabled)
  const whitelist = (config?.composio?.apps ?? []).map((app) => app.trim().toLowerCase())
  if (!enabled) {
    return { on: false, enabled: false, account: null, detail: '当前 Bot 未启用 Composio' }
  }
  if (whitelist.length === 0) {
    return { on: false, enabled: true, account: null, detail: '尚未勾选已连接的 Composio 应用' }
  }
  if (composio) {
    const matched = activeApps.filter((app) => whitelist.includes(app.appSlug))
    return {
      on: status.connected && composio.configured && matched.length > 0,
      enabled: true,
      account: matched.length > 0 ? matched.map((app) => app.appSlug).join('、') : null,
      detail:
        matched.length > 0
          ? `已授权 ${matched.length} 个 Composio 应用`
          : '勾选的 Composio 应用尚未连接或未激活'
    }
  }
  // Composio status has not loaded successfully: the whitelist is known but
  // app authorization is unverified. Never light the row up from the host key
  // state alone; the user can refresh to retry the query.
  return {
    on: false,
    enabled: true,
    account: null,
    detail: 'Composio 应用状态尚未核实，请刷新重试'
  }
}

/**
 * Build the Connectors panel model from the real host probe statuses and, for
 * a Bot chat, that Bot's own persisted connector binding. Non-Bot chats show
 * the host's connected connectors.
 */
export function connectorsMenuModel(
  statuses: readonly ConnectorStatus[],
  config: BotConnectorsConfig | null | undefined,
  host: ConnectorsHost,
  composio?: ComposioStatus | null
): ConnectorsMenuModel {
  const botSurface = Boolean(config)
  const rows: ConnectorRow[] = statuses.map((status) => {
    const comingSoon = !status.available || status.state === 'coming_soon'
    if (status.id === 'composio') {
      const row = composioRowState(status, config, composio, botSurface)
      return {
        id: status.id,
        name: status.name,
        description: status.description,
        state: status.state,
        on: !comingSoon && row.on,
        enabled: row.enabled,
        connected: status.connected,
        available: status.available,
        comingSoon,
        account: row.account,
        host: status.host,
        detail: row.detail ?? status.detail,
        loginCommand: status.loginCommand,
        guidance: status.guidance
      }
    }
    const enabled = botSurface ? connectorBindingEnabled(config, status.id) : status.connected
    const on = !comingSoon && status.connected && (botSurface ? enabled : true)
    return {
      id: status.id,
      name: status.name,
      description: status.description,
      state: status.state,
      on,
      enabled,
      connected: status.connected,
      available: status.available,
      comingSoon,
      account: status.account,
      host: status.host,
      detail: status.detail,
      loginCommand: status.loginCommand,
      guidance: status.guidance
    }
  })
  return {
    rows,
    onCount: rows.filter((row) => row.on).length,
    footnote: rows.length === 0 && host !== 'chat-stale' ? 'none' : FOOTNOTE[host]
  }
}
