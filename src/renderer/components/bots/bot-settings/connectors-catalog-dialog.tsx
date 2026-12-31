import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Bot, ExternalLink, Grid3X3, KeyRound, RefreshCw, Search } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { FOCUS_RING_CLASS, SIDEBAR_SCROLL_CLASS } from '@/components/ui/panel-styles'
import {
  type BotComposioBinding,
  type BotConnectorsConfig,
  type ConnectorStatus,
  startComposioOAuth
} from '@/lib/bots-api'
import { openerApi } from '@/lib/tauri-opener-api'
import { cn } from '@/lib/utils'
import { useBotConnectorsStore } from '@/stores/bot-connectors-store'
import {
  addedConnectorIds,
  COMPOSIO_KEY_GUIDE_URL,
  COMPOSIO_QUICK_APPS,
  ConnectorBadgeIcon,
  connectedAppRows,
  connectedAppSummary,
  connectorCatalogDescription,
  connectorProviderName,
  type ManagedConnectorId,
  NATIVE_CONNECTOR_IDS
} from './connector-helpers'

type CatalogTab = 'all' | 'bot' | 'composio'

export interface ConnectorsCatalogDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  botName: string
  effective: BotConnectorsConfig
  statuses: readonly ConnectorStatus[]
  saving: boolean
  onAddConnector: (id: ManagedConnectorId) => Promise<void>
  onManageConnector: (id: ManagedConnectorId) => void
  onUpdateComposio: (patch: Partial<BotComposioBinding>) => Promise<void>
}

function matchesNeedle(parts: readonly string[], needle: string): boolean {
  if (!needle) return true
  return parts.some((part) => part.toLowerCase().includes(needle))
}

export function ConnectorsCatalogDialog({
  open,
  onOpenChange,
  botName,
  effective,
  statuses,
  saving,
  onAddConnector,
  onManageConnector,
  onUpdateComposio
}: ConnectorsCatalogDialogProps): React.JSX.Element {
  const [tab, setTab] = useState<CatalogTab>('all')
  const [search, setSearch] = useState('')
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [customSlug, setCustomSlug] = useState('')
  const [connectingSlug, setConnectingSlug] = useState<string | null>(null)

  const composio = useBotConnectorsStore((state) => state.composio)
  const composioLoading = useBotConnectorsStore((state) => state.composioLoading)
  const composioError = useBotConnectorsStore((state) => state.composioError)
  const loadComposioStatus = useBotConnectorsStore((state) => state.loadComposioStatus)
  const saveComposioKey = useBotConnectorsStore((state) => state.saveComposioKey)
  const deleteComposioKey = useBotConnectorsStore((state) => state.deleteComposioKey)

  useEffect(() => {
    if (!open) return
    setSearch('')
    void loadComposioStatus()
  }, [open, loadComposioStatus])

  const addedIds = useMemo(() => addedConnectorIds(effective), [effective])
  const needle = search.trim().toLowerCase()
  const composioStatus = statuses.find((status) => status.id === 'composio')
  const composioConfigured = Boolean(composio?.configured ?? composioStatus?.connected)
  const allowedApps = effective.composio.apps
  const appRows = useMemo(
    () => connectedAppRows(composio?.accounts ?? [], allowedApps),
    [composio?.accounts, allowedApps]
  )

  const allCatalogIds = useMemo(() => {
    const ids: ManagedConnectorId[] = [...NATIVE_CONNECTOR_IDS, 'composio']
    return ids.filter((id) =>
      matchesNeedle([connectorProviderName(id), connectorCatalogDescription(id), id], needle)
    )
  }, [needle])

  const botAddedFiltered = useMemo(
    () =>
      addedIds.filter((id) =>
        matchesNeedle([connectorProviderName(id), connectorCatalogDescription(id), id], needle)
      ),
    [addedIds, needle]
  )

  const filteredConnectedApps = useMemo(
    () =>
      appRows.filter((row) =>
        matchesNeedle([row.label, row.slug, connectedAppSummary(row)], needle)
      ),
    [appRows, needle]
  )

  const connectedSlugSet = useMemo(() => new Set(appRows.map((row) => row.slug)), [appRows])

  const filteredQuickApps = useMemo(
    () =>
      COMPOSIO_QUICK_APPS.filter(
        (app) =>
          !connectedSlugSet.has(app.slug) &&
          matchesNeedle([app.label, app.slug, app.description], needle)
      ),
    [connectedSlugSet, needle]
  )

  const handleSaveKey = async (): Promise<void> => {
    const apiKey = apiKeyDraft.trim()
    if (!apiKey || composioLoading) return
    const result = await saveComposioKey(apiKey)
    if (result.ok) {
      setApiKeyDraft('')
      toast.success('已校验并加密保存 Composio API Key')
    } else {
      toast.error('无法校验并保存 Composio API Key', { description: result.message })
    }
  }

  const handleDeleteKey = async (): Promise<void> => {
    if (composioLoading) return
    const result = await deleteComposioKey()
    if (result.ok) {
      toast.success('已清除 Composio API Key')
    } else {
      toast.error('无法清除 Composio API Key', { description: result.message })
    }
  }

  const handleConnectApp = async (rawSlug: string): Promise<void> => {
    const slug = rawSlug.trim().toLowerCase()
    if (!composioConfigured || !slug || connectingSlug) return
    setConnectingSlug(slug)
    const result = await startComposioOAuth(slug)
    setConnectingSlug(null)
    if (!result.ok) {
      toast.error('无法发起 Composio OAuth 授权', { description: result.message })
      return
    }
    const link = result.data
    if (!link?.redirectUrl) {
      toast.error('无法发起 Composio OAuth 授权', { description: 'Composio 未返回授权链接' })
      return
    }
    const opened = await openerApi.openUrlWithSystemBrowser(link.redirectUrl)
    if (!opened.success) {
      toast.error('无法打开系统浏览器', { description: opened.error })
      return
    }
    if (rawSlug === customSlug.trim().toLowerCase()) setCustomSlug('')
    toast.success('已在系统浏览器打开 OAuth 授权页', {
      description: '完成授权后点击刷新即可同步已连接应用。'
    })
  }

  const handleToggleComposioApp = (slug: string, allow: boolean): void => {
    if (saving) return
    const nextApps = allow
      ? Array.from(new Set([...allowedApps, slug])).sort()
      : allowedApps.filter((app) => app !== slug)
    void onUpdateComposio({
      enabled: allow ? true : effective.composio.enabled,
      apps: nextApps
    })
  }

  const isAdded = (id: ManagedConnectorId): boolean => addedIds.includes(id)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="connectors-catalog-dialog"
        className="max-w-2xl gap-0 overflow-hidden p-0"
      >
        <DialogHeader className="flex h-12 shrink-0 flex-row items-center space-y-0 border-b-[0.5px] border-border px-5 text-left">
          <DialogTitle className="truncate pr-8 text-sm font-semibold text-foreground">
            添加到 {botName}
          </DialogTitle>
          <DialogDescription className="sr-only">
            浏览并管理 {botName} 可用的连接器与 Composio 应用。
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-[380px] max-h-[70vh] grid-cols-[176px_minmax(0,1fr)]">
          {/* Left Navigation */}
          <nav
            aria-label="应用分类"
            className="flex flex-col gap-0.5 border-r-[0.5px] border-border p-2"
          >
            <button
              type="button"
              data-testid="catalog-nav-all"
              aria-current={tab === 'all' ? 'page' : undefined}
              onClick={() => setTab('all')}
              className={cn(
                'flex min-h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs transition-colors duration-150 ease-out',
                FOCUS_RING_CLASS,
                tab === 'all'
                  ? 'bg-foreground/10 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'
              )}
            >
              <Grid3X3 size={14} aria-hidden="true" className="shrink-0" />
              <span className="truncate">全部应用</span>
            </button>

            <button
              type="button"
              data-testid="catalog-nav-bot"
              aria-current={tab === 'bot' ? 'page' : undefined}
              onClick={() => setTab('bot')}
              className={cn(
                'flex min-h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs transition-colors duration-150 ease-out',
                FOCUS_RING_CLASS,
                tab === 'bot'
                  ? 'bg-foreground/10 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'
              )}
            >
              <Bot size={14} aria-hidden="true" className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{botName} 的应用</span>
              <span
                data-testid="catalog-bot-count"
                className="shrink-0 text-xs tabular-nums text-muted-foreground"
              >
                {addedIds.length}
              </span>
            </button>

            <hr className="my-1.5 border-0 border-t-[0.5px] border-border" />

            <button
              type="button"
              data-testid="catalog-nav-composio"
              aria-current={tab === 'composio' ? 'page' : undefined}
              onClick={() => setTab('composio')}
              className={cn(
                'flex min-h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs transition-colors duration-150 ease-out',
                FOCUS_RING_CLASS,
                tab === 'composio'
                  ? 'bg-foreground/10 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'
              )}
            >
              <KeyRound size={14} aria-hidden="true" className="shrink-0" />
              <span className="truncate">通过 Composio</span>
            </button>
          </nav>

          {/* Right Content Pane */}
          <div className="flex min-w-0 flex-col overflow-hidden">
            <div className="shrink-0 border-b-[0.5px] border-border px-4 py-2.5">
              <div className="relative flex items-center">
                <Search
                  size={14}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="搜索应用"
                  data-testid="catalog-search-input"
                  value={search}
                  placeholder="搜索应用"
                  className="h-8 pl-8 text-xs"
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
            </div>

            <div className={cn('min-h-0 flex-1 overflow-y-auto px-4 py-3', SIDEBAR_SCROLL_CLASS)}>
              {tab === 'all' ? (
                allCatalogIds.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">未找到匹配的应用</p>
                ) : (
                  <div className="flex flex-col divide-y-[0.5px] divide-border/70">
                    {allCatalogIds.map((id) => {
                      const added = isAdded(id)
                      return (
                        <div
                          key={id}
                          data-testid={`catalog-app-row-${id}`}
                          className="flex items-center gap-3 py-2.5 first:pt-0.5"
                        >
                          <ConnectorBadgeIcon id={id} />
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-xs font-medium leading-4 text-foreground">
                              {connectorProviderName(id)}
                            </span>
                            <span className="truncate text-xs leading-4 text-muted-foreground">
                              {connectorCatalogDescription(id)}
                            </span>
                          </div>
                          {added ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              data-testid={`catalog-manage-${id}`}
                              onClick={() => {
                                onOpenChange(false)
                                onManageConnector(id)
                              }}
                            >
                              管理
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              data-testid={`catalog-add-${id}`}
                              disabled={saving}
                              onClick={() => {
                                if (id === 'composio' && !composioConfigured) {
                                  setTab('composio')
                                  return
                                }
                                void onAddConnector(id)
                              }}
                            >
                              添加
                            </Button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              ) : null}

              {tab === 'bot' ? (
                botAddedFiltered.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {addedIds.length === 0 ? `${botName} 暂未添加任何连接器` : '未找到匹配的应用'}
                  </p>
                ) : (
                  <div className="flex flex-col divide-y-[0.5px] divide-border/70">
                    {botAddedFiltered.map((id) => (
                      <div
                        key={id}
                        data-testid={`catalog-bot-row-${id}`}
                        className="flex items-center gap-3 py-2.5 first:pt-0.5"
                      >
                        <ConnectorBadgeIcon id={id} />
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-xs font-medium leading-4 text-foreground">
                            {connectorProviderName(id)}
                          </span>
                          <span className="truncate text-xs leading-4 text-muted-foreground">
                            {connectorCatalogDescription(id)}
                          </span>
                        </div>
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          data-testid={`catalog-bot-manage-${id}`}
                          onClick={() => {
                            onOpenChange(false)
                            onManageConnector(id)
                          }}
                        >
                          管理
                        </Button>
                      </div>
                    ))}
                  </div>
                )
              ) : null}

              {tab === 'composio' ? (
                <div data-testid="catalog-composio-panel" className="flex flex-col gap-4">
                  {composioError ? (
                    <p data-testid="composio-error" className="text-xs text-destructive">
                      {composioError}
                    </p>
                  ) : null}

                  {!composioConfigured ? (
                    <div className="flex flex-col gap-2.5">
                      <div className="flex flex-col gap-1">
                        <Label
                          htmlFor="catalog-composio-api-key"
                          className="text-xs font-medium text-foreground"
                        >
                          Composio API Key
                        </Label>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          API Key 由本机加密凭据托管，校验后即可通过浏览器 OAuth 连接外部应用。
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id="catalog-composio-api-key"
                          type="password"
                          autoComplete="off"
                          data-testid="composio-api-key-input"
                          aria-label="Composio API Key"
                          value={apiKeyDraft}
                          disabled={composioLoading}
                          placeholder="粘贴 Composio API Key"
                          className="h-8 max-w-64 font-mono text-xs"
                          onChange={(event) => setApiKeyDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void handleSaveKey()
                          }}
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="default"
                          data-testid="composio-key-save"
                          disabled={composioLoading || apiKeyDraft.trim().length === 0}
                          onClick={() => void handleSaveKey()}
                        >
                          {composioLoading ? '校验中…' : '保存并校验'}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          data-testid="composio-key-guide"
                          onClick={() => {
                            void openerApi.openUrlWithSystemBrowser(COMPOSIO_KEY_GUIDE_URL)
                          }}
                        >
                          获取 API Key
                          <ExternalLink size={12} aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-border pb-2.5">
                        <span
                          data-testid="composio-key-status"
                          className="text-xs text-muted-foreground"
                        >
                          已加密托管 API Key · 模型不可见
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            data-testid="composio-accounts-refresh"
                            disabled={composioLoading}
                            onClick={() => void loadComposioStatus(true)}
                          >
                            <RefreshCw
                              size={12}
                              aria-hidden="true"
                              className={cn(
                                composioLoading && 'animate-spin motion-reduce:animate-none'
                              )}
                            />
                            刷新
                          </Button>
                          {effective.composio.enabled ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              data-testid="catalog-composio-manage"
                              onClick={() => {
                                onOpenChange(false)
                                onManageConnector('composio')
                              }}
                            >
                              管理
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              data-testid="catalog-composio-enable"
                              disabled={saving}
                              onClick={() => void onAddConnector('composio')}
                            >
                              添加到 {botName}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            data-testid="composio-key-delete"
                            disabled={composioLoading}
                            onClick={() => void handleDeleteKey()}
                          >
                            清除 Key
                          </Button>
                        </div>
                      </div>

                      {filteredConnectedApps.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          <h4 className="text-xs font-medium text-muted-foreground">已连接应用</h4>
                          <div className="flex flex-col divide-y-[0.5px] divide-border/70">
                            {filteredConnectedApps.map((row) => {
                              const allowed =
                                effective.composio.enabled && allowedApps.includes(row.slug)
                              return (
                                <div
                                  key={row.slug}
                                  data-testid={`composio-connected-app-${row.slug}`}
                                  className="flex items-center justify-between gap-3 py-2"
                                >
                                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="truncate text-xs font-medium text-foreground">
                                      {row.label}
                                    </span>
                                    <span className="truncate text-xs text-muted-foreground">
                                      {connectedAppSummary(row)}
                                    </span>
                                  </div>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant={allowed ? 'outline' : 'secondary'}
                                    data-testid={`composio-app-action-${row.slug}`}
                                    disabled={saving || (!row.active && !allowed)}
                                    onClick={() => handleToggleComposioApp(row.slug, !allowed)}
                                  >
                                    {allowed ? '已添加' : '添加'}
                                  </Button>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      ) : null}

                      {filteredQuickApps.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          <h4 className="text-xs font-medium text-muted-foreground">
                            通过浏览器 OAuth 连接新应用
                          </h4>
                          <div className="flex flex-col divide-y-[0.5px] divide-border/70">
                            {filteredQuickApps.map((app) => (
                              <div
                                key={app.slug}
                                className="flex items-center justify-between gap-3 py-2"
                              >
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <span className="truncate text-xs font-medium text-foreground">
                                    {app.label}
                                  </span>
                                  <span className="truncate text-xs text-muted-foreground">
                                    {app.description}
                                  </span>
                                </div>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="secondary"
                                  data-testid={`composio-connect-${app.slug}`}
                                  disabled={connectingSlug !== null}
                                  onClick={() => void handleConnectApp(app.slug)}
                                >
                                  {connectingSlug === app.slug ? '授权中…' : '添加'}
                                </Button>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <div className="flex flex-col gap-1.5 border-t-[0.5px] border-border pt-3">
                        <Label
                          htmlFor="catalog-composio-custom-slug"
                          className="text-xs font-medium text-muted-foreground"
                        >
                          连接自定义应用
                        </Label>
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            id="catalog-composio-custom-slug"
                            aria-label="自定义 Composio 应用标识"
                            data-testid="composio-app-slug-input"
                            value={customSlug}
                            disabled={connectingSlug !== null}
                            placeholder="输入 app slug，如 linear"
                            className="h-8 max-w-60 font-mono text-xs"
                            onChange={(event) => setCustomSlug(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') void handleConnectApp(customSlug)
                            }}
                          />
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            data-testid="composio-oauth-start"
                            disabled={connectingSlug !== null || customSlug.trim().length === 0}
                            onClick={() => void handleConnectApp(customSlug)}
                          >
                            {connectingSlug ? '授权中…' : '连接应用'}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
