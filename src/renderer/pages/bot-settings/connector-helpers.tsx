import { ConnectorLogo } from '@/components/chat/composer/connector-logos'
import { KeyRound } from '@/components/icons'
import type {
  BotConnectorsConfig,
  ComposioConnectedAccount,
  ComposioStatus,
  ConnectorStatus
} from '@/lib/bots-api'
import { cn } from '@/lib/utils'

export type ManagedConnectorId = 'github' | 'google' | 'composio'

export const NATIVE_CONNECTOR_IDS: readonly ('github' | 'google')[] = ['github', 'google']

/** Common Composio toolkits offered as one-click OAuth shortcuts. */
export const COMPOSIO_QUICK_APPS: readonly {
  slug: string
  label: string
  description: string
}[] = [
  { slug: 'notion', label: 'Notion', description: '读取与更新页面及数据库' },
  { slug: 'slack', label: 'Slack', description: '频道消息与线程协作' },
  { slug: 'linear', label: 'Linear', description: '议题、项目与状态同步' },
  { slug: 'gmail', label: 'Gmail', description: '读取与发送邮件' },
  { slug: 'googlecalendar', label: 'Google Calendar', description: '查看与安排日程' },
  { slug: 'outlook', label: 'Outlook', description: '邮件与日历协作' },
  { slug: 'jira', label: 'Jira', description: '跟踪与更新项目任务' }
]

export const COMPOSIO_APP_LABELS: Record<string, string> = {
  notion: 'Notion',
  slack: 'Slack',
  linear: 'Linear',
  gmail: 'Gmail',
  googlecalendar: 'Google Calendar',
  outlook: 'Outlook',
  jira: 'Jira'
}

export const COMPOSIO_KEY_GUIDE_URL = 'https://app.composio.dev/'

export interface ConnectedAppRow {
  slug: string
  label: string
  accounts: ComposioConnectedAccount[]
  active: boolean
}

export function connectedAppRows(
  accounts: readonly ComposioConnectedAccount[],
  whitelist: readonly string[]
): ConnectedAppRow[] {
  const bySlug = new Map<string, ComposioConnectedAccount[]>()
  for (const account of accounts) {
    const slug = account.appSlug.trim().toLowerCase()
    if (!slug) continue
    const existing = bySlug.get(slug) ?? []
    existing.push(account)
    bySlug.set(slug, existing)
  }
  for (const raw of whitelist) {
    const slug = raw.trim().toLowerCase()
    if (slug && !bySlug.has(slug)) bySlug.set(slug, [])
  }
  return Array.from(bySlug.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, list]) => ({
      slug,
      label: COMPOSIO_APP_LABELS[slug] ?? slug,
      accounts: list,
      active: list.some((account) => account.active)
    }))
}

export function connectedAppSummary(row: ConnectedAppRow): string {
  if (row.accounts.length === 0) return '当前 Composio 账号下尚未连接此应用'
  return row.accounts
    .map((account) => {
      const state = account.active ? '已连接' : account.status || '未激活'
      const label = account.accountLabel || account.id
      return `${state} · ${label}`
    })
    .join(' / ')
}

export function splitRepos(raw: string): string[] {
  const seen = new Set<string>()
  const repos: string[] = []
  for (const entry of raw.split(/[,\n]/)) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    repos.push(trimmed)
  }
  return repos
}

export function connectorProviderName(id: ManagedConnectorId): string {
  switch (id) {
    case 'github':
      return 'GitHub'
    case 'google':
      return 'Google'
    case 'composio':
      return 'Composio'
  }
}

export function connectorCatalogDescription(id: ManagedConnectorId): string {
  switch (id) {
    case 'github':
      return '议题、PR 与仓库协作'
    case 'google':
      return 'Gmail 邮件与 Google 账号集成'
    case 'composio':
      return '通过加密托管 API Key 与 OAuth 连接外部应用'
  }
}

export function connectorPrimaryTitle(
  id: ManagedConnectorId,
  status: ConnectorStatus | undefined,
  config: BotConnectorsConfig
): string {
  if (id === 'github') {
    const login = status?.connected ? status.account?.trim() : ''
    return login ? `GitHub · ${login}` : 'GitHub'
  }
  if (id === 'google') {
    const account =
      config.google.account?.trim() || (status?.connected ? status.account?.trim() : '')
    return account ? `Google · ${account}` : 'Google'
  }
  return 'Composio'
}

export function connectorSubtitle(
  id: ManagedConnectorId,
  status: ConnectorStatus | undefined,
  config: BotConnectorsConfig,
  composio: ComposioStatus | null
): string {
  if (id === 'github') {
    const repoCount = config.github.repos?.length ?? 0
    const scope = repoCount > 0 ? `已选 ${repoCount} 个仓库` : '所有仓库'
    const login = status?.connected
      ? status.account?.trim()
        ? `已以 @${status.account.trim()} 身份登录`
        : '已登录'
      : '未登录 · 点击配置'
    return `${scope} · ${login}`
  }
  if (id === 'google') {
    const account = config.google.account?.trim() || status?.account?.trim() || ''
    if (status?.connected) {
      return account ? `已以 ${account} 身份登录` : '已登录'
    }
    return account ? `${account} · 未登录 · 点击配置` : '未登录 · 点击配置'
  }
  const configured = Boolean(composio?.configured ?? status?.connected)
  if (!configured) return '未配置 API Key · 点击配置'
  const appCount = config.composio.apps.length
  return appCount > 0
    ? `已选 ${appCount} 个应用 · 已加密托管 API Key`
    : '已加密托管 API Key · 点击管理应用'
}

export function addedConnectorIds(config: BotConnectorsConfig): ManagedConnectorId[] {
  const result: ManagedConnectorId[] = []
  if (config.github.enabled) result.push('github')
  if (config.google.enabled) result.push('google')
  if (config.composio.enabled) result.push('composio')
  return result
}

export function ConnectorBadgeIcon({
  id,
  size = 'md'
}: {
  id: ManagedConnectorId
  size?: 'md' | 'lg'
}): React.JSX.Element {
  const boxClass = size === 'lg' ? 'size-10 rounded-xl' : 'size-8 rounded-lg'
  const logoSize = size === 'lg' ? 22 : 18
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-foreground/[0.06] text-foreground',
        boxClass
      )}
    >
      {id === 'github' ? (
        <ConnectorLogo brand="github" size={logoSize} />
      ) : id === 'google' ? (
        <ConnectorLogo brand="gmail" size={logoSize} />
      ) : (
        <KeyRound size={size === 'lg' ? 18 : 16} />
      )}
    </span>
  )
}
