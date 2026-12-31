import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import {
  ChevronLeft,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Unlink,
  X
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { clipboardApi } from '@/lib/api'
import {
  type BotComposioBinding,
  type BotConnectorBinding,
  type BotConnectorsConfig,
  type ConnectorStatus,
  startComposioOAuth
} from '@/lib/bots-api'
import { openerApi } from '@/lib/tauri-opener-api'
import { cn } from '@/lib/utils'
import { useBotConnectorsStore } from '@/stores/bot-connectors-store'
import {
  COMPOSIO_KEY_GUIDE_URL,
  COMPOSIO_QUICK_APPS,
  ConnectorBadgeIcon,
  connectedAppRows,
  connectedAppSummary,
  connectorPrimaryTitle,
  connectorProviderName,
  connectorSubtitle,
  type ManagedConnectorId,
  splitRepos
} from './connector-helpers'

export interface ConnectorDetailViewProps {
  connectorId: ManagedConnectorId
  botName: string
  effective: BotConnectorsConfig
  status: ConnectorStatus | undefined
  saving: boolean
  refreshing: boolean
  onBack: () => void
  onRefresh: () => Promise<void>
  onUpdateGitHub: (patch: Partial<BotConnectorBinding>) => Promise<void>
  onUpdateGoogle: (patch: Partial<BotConnectorBinding>) => Promise<void>
  onUpdateComposio: (patch: Partial<BotComposioBinding>) => Promise<void>
  onRemoveConnector: () => Promise<void>
}

export function ConnectorDetailView({
  connectorId,
  botName,
  effective,
  status,
  saving,
  refreshing,
  onBack,
  onRefresh,
  onUpdateGitHub,
  onUpdateGoogle,
  onUpdateComposio,
  onRemoveConnector
}: ConnectorDetailViewProps): React.JSX.Element {
  const composio = useBotConnectorsStore((state) => state.composio)
  const composioLoading = useBotConnectorsStore((state) => state.composioLoading)
  const composioError = useBotConnectorsStore((state) => state.composioError)
  const saveComposioKey = useBotConnectorsStore((state) => state.saveComposioKey)
  const deleteComposioKey = useBotConnectorsStore((state) => state.deleteComposioKey)

  const [removeConfirmOpen, setRemoveConfirmOpen] = useState(false)
  const [accountGuideOpen, setAccountGuideOpen] = useState(false)
  const [scopeEditorOpen, setScopeEditorOpen] = useState(false)

  // GitHub scope draft
  const [repoInput, setRepoInput] = useState('')
  const repoInputRef = useRef<HTMLInputElement>(null)

  // Google account draft
  const [accountDraft, setAccountDraft] = useState(effective.google.account ?? '')
  const accountInputRef = useRef<HTMLInputElement>(null)

  // Composio key / OAuth drafts
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [customSlug, setCustomSlug] = useState('')
  const [connectingSlug, setConnectingSlug] = useState<string | null>(null)
  const composioSlugInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setAccountDraft(effective.google.account ?? '')
  }, [effective.google.account])

  const providerName = connectorProviderName(connectorId)
  const primaryTitle = connectorPrimaryTitle(connectorId, status, effective)
  const subtitle = connectorSubtitle(connectorId, status, effective, composio)
  const configuredRepos = effective.github.repos ?? []
  const composioConfigured = Boolean(composio?.configured ?? status?.connected)
  const composioApps = connectedAppRows(composio?.accounts ?? [], effective.composio.apps)

  const defaultLoginCommand =
    status?.loginCommand ??
    (connectorId === 'github'
      ? 'gh auth login'
      : connectorId === 'google'
        ? 'gog auth login'
        : null)

  const focusScopeEditor = (): void => {
    setScopeEditorOpen(true)
    requestAnimationFrame(() => {
      if (connectorId === 'github') repoInputRef.current?.focus()
      else if (connectorId === 'google') accountInputRef.current?.focus()
      else composioSlugInputRef.current?.focus()
    })
  }

  const handleAddRepos = (): void => {
    const incoming = splitRepos(repoInput)
    if (incoming.length === 0) return
    const merged = splitRepos([...configuredRepos, ...incoming].join(','))
    setRepoInput('')
    void onUpdateGitHub({ repos: merged })
  }

  const handleRemoveRepo = (repo: string): void => {
    const next = configuredRepos.filter((entry) => entry !== repo)
    void onUpdateGitHub({ repos: next })
  }

  const handleCommitGoogleAccount = (): void => {
    const next = accountDraft.trim()
    const current = effective.google.account ?? ''
    if (next === current) return
    void onUpdateGoogle({ account: next || null })
  }

  const handleCopyCommand = async (command: string): Promise<void> => {
    await clipboardApi.writeText(command)
    toast.success('已复制命令')
  }

  const handleSaveComposioKey = async (): Promise<void> => {
    const apiKey = apiKeyDraft.trim()
    if (!apiKey || composioLoading) return
    const result = await saveComposioKey(apiKey)
    if (result.ok) {
      setApiKeyDraft('')
      setAccountGuideOpen(false)
      toast.success('已校验并加密保存 Composio API Key')
    } else {
      toast.error('无法校验并保存 Composio API Key', { description: result.message })
    }
  }

  const handleDeleteComposioKey = async (): Promise<void> => {
    if (composioLoading) return
    const result = await deleteComposioKey()
    if (result.ok) {
      toast.success('已清除 Composio API Key')
    } else {
      toast.error('无法清除 Composio API Key', { description: result.message })
    }
  }

  const handleConnectComposioApp = async (rawSlug: string): Promise<void> => {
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

  const handleToggleComposioApp = (slug: string, allowed: boolean): void => {
    if (saving) return
    const next = allowed
      ? Array.from(new Set([...effective.composio.apps, slug])).sort()
      : effective.composio.apps.filter((app) => app !== slug)
    void onUpdateComposio({ apps: next })
  }

  const addScopeLabel =
    connectorId === 'github'
      ? '添加仓库或组织'
      : connectorId === 'google'
        ? '配置关联邮箱'
        : '连接新应用'

  const addAccountLabel =
    connectorId === 'composio' ? '添加另一个账户' : `添加另一个 ${providerName} 账户`

  return (
    <div data-testid={`connector-detail-${connectorId}`} className="flex flex-col gap-4">
      {/* Top Breadcrumb */}
      <button
        type="button"
        data-testid="connector-detail-back"
        onClick={onBack}
        className={cn(
          'inline-flex w-fit items-center gap-1 rounded-md px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground',
          FOCUS_RING_CLASS
        )}
      >
        <ChevronLeft size={14} aria-hidden="true" />
        <span>连接器</span>
      </button>

      {/* Detail Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <ConnectorBadgeIcon id={connectorId} size="lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h3
              data-testid="connector-detail-title"
              className="truncate text-sm font-semibold leading-5 text-foreground"
            >
              {primaryTitle}
            </h3>
            <p
              data-testid="connector-detail-subtitle"
              className="truncate text-xs leading-4 tabular-nums text-muted-foreground"
            >
              {subtitle}
            </p>
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="连接器更多操作"
              data-testid="connector-detail-menu-trigger"
              className={cn(
                'inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem data-testid="connector-menu-add-scope" onSelect={focusScopeEditor}>
              <Plus size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span>{addScopeLabel}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="connector-menu-add-account"
              onSelect={() => setAccountGuideOpen((open) => !open)}
            >
              <Plus size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span>{addAccountLabel}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              data-testid="connector-menu-refresh"
              disabled={refreshing}
              onSelect={() => void onRefresh()}
            >
              <RefreshCw
                size={14}
                aria-hidden="true"
                className={cn(
                  'shrink-0 text-muted-foreground',
                  refreshing && 'animate-spin motion-reduce:animate-none'
                )}
              />
              <span>刷新</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="connector-menu-remove"
              className="text-destructive focus:text-destructive"
              onSelect={() => setRemoveConfirmOpen(true)}
            >
              <Unlink size={14} aria-hidden="true" className="shrink-0" />
              <span>从 {botName} 移除…</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Inline account switch / login guidance */}
      {accountGuideOpen || (connectorId !== 'composio' && !status?.connected) ? (
        <div
          data-testid="connector-account-guidance"
          className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card px-3.5 py-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {connectorId === 'composio'
                ? '切换 Composio 账户'
                : status?.connected
                  ? `切换或添加 ${providerName} 账户`
                  : `登录 ${providerName}`}
            </span>
            {accountGuideOpen ? (
              <button
                type="button"
                aria-label="收起登录指引"
                onClick={() => setAccountGuideOpen(false)}
                className={cn(
                  'inline-flex size-5 items-center justify-center rounded text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {connectorId === 'composio' ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs leading-relaxed text-muted-foreground">
                可在 Composio 控制台切换项目 API Key，清除当前 Key 后即可重新校验绑定。
              </p>
              {composioConfigured ? (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  data-testid="connector-composio-reset-key"
                  disabled={composioLoading}
                  onClick={() => void handleDeleteComposioKey()}
                >
                  清除并更换 API Key
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {status?.guidance ||
                  (connectorId === 'github'
                    ? '在终端运行以下命令完成登录或切换账号，然后点击右上角菜单中的「刷新」。'
                    : '在终端完成 Google 账号认证后，点击右上角菜单中的「刷新」同步登录态。')}
              </p>
              {defaultLoginCommand ? (
                <div className="flex items-center justify-between gap-2 rounded-md bg-muted/60 px-2.5 py-1.5">
                  <code className="truncate font-mono text-xs text-foreground">
                    {defaultLoginCommand}
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void handleCopyCommand(defaultLoginCommand)}
                  >
                    <Copy size={12} aria-hidden="true" />
                    复制
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {/* Provider-Specific Body */}
      {connectorId === 'github' ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">关联仓库或组织</span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {configuredRepos.length > 0 ? `已选 ${configuredRepos.length} 项` : '所有仓库'}
            </span>
          </div>
          <div className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-card px-3.5 py-3">
            {configuredRepos.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                当前允许访问已登录账号下的所有仓库；添加指定仓库后将仅限定为所选范围。
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {configuredRepos.map((repo) => (
                  <span
                    key={repo}
                    data-testid={`connector-repo-chip-${repo}`}
                    className="inline-flex items-center gap-1 rounded-md bg-foreground/[0.06] px-2 py-1 font-mono text-xs text-foreground"
                  >
                    <span>{repo}</span>
                    <button
                      type="button"
                      aria-label={`移除仓库 ${repo}`}
                      disabled={saving}
                      onClick={() => handleRemoveRepo(repo)}
                      className={cn(
                        'inline-flex size-4 items-center justify-center rounded text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/10 hover:text-foreground',
                        FOCUS_RING_CLASS
                      )}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Label htmlFor="bot-connectors-github-repos" className="sr-only">
                添加仓库或组织
              </Label>
              <Input
                ref={repoInputRef}
                id="bot-connectors-github-repos"
                aria-label="添加仓库或组织"
                data-testid="connector-github-repo-input"
                value={repoInput}
                disabled={saving}
                placeholder="owner/repo，多项可用逗号分隔"
                className="h-8 flex-1 font-mono text-xs"
                onChange={(event) => setRepoInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleAddRepos()
                  }
                }}
              />
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="connector-github-repo-add"
                disabled={saving || repoInput.trim().length === 0}
                onClick={handleAddRepos}
              >
                添加
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {connectorId === 'google' ? (
        <div className="flex flex-col gap-2">
          <Label
            htmlFor="bot-connectors-google-account"
            className="text-xs font-medium text-muted-foreground"
          >
            关联账号邮箱
          </Label>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-card px-3.5 py-3">
            <Input
              ref={accountInputRef}
              id="bot-connectors-google-account"
              type="email"
              data-testid="connector-google-account-input"
              value={accountDraft}
              disabled={saving}
              placeholder="name@gmail.com"
              className="h-8 flex-1 text-xs"
              onChange={(event) => setAccountDraft(event.target.value)}
              onBlur={handleCommitGoogleAccount}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleCommitGoogleAccount()
              }}
            />
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="connector-google-account-save"
              disabled={saving || accountDraft.trim() === (effective.google.account ?? '')}
              onClick={handleCommitGoogleAccount}
            >
              保存
            </Button>
          </div>
        </div>
      ) : null}

      {connectorId === 'composio' ? (
        <div className="flex flex-col gap-3">
          {composioError ? (
            <p data-testid="composio-error" className="text-xs text-destructive">
              {composioError}
            </p>
          ) : null}

          {!composioConfigured ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card px-3.5 py-3">
              <Label
                htmlFor="detail-composio-api-key"
                className="text-xs font-medium text-foreground"
              >
                Composio API Key
              </Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="detail-composio-api-key"
                  type="password"
                  autoComplete="off"
                  data-testid="composio-api-key-input"
                  aria-label="Composio API Key"
                  value={apiKeyDraft}
                  disabled={composioLoading}
                  placeholder="粘贴 Composio API Key"
                  className="h-8 flex-1 font-mono text-xs"
                  onChange={(event) => setApiKeyDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void handleSaveComposioKey()
                  }}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  data-testid="composio-key-save"
                  disabled={composioLoading || apiKeyDraft.trim().length === 0}
                  onClick={() => void handleSaveComposioKey()}
                >
                  {composioLoading ? '校验中…' : '保存并校验'}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid="composio-key-guide"
                  onClick={() => void openerApi.openUrlWithSystemBrowser(COMPOSIO_KEY_GUIDE_URL)}
                >
                  获取 Key
                  <ExternalLink size={12} aria-hidden="true" />
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">已连接应用白名单</span>
                <div className="flex flex-col divide-y-[0.5px] divide-border/70 rounded-lg border border-border/70 bg-card">
                  {composioApps.length === 0 ? (
                    <p
                      data-testid="composio-accounts-empty"
                      className="px-3.5 py-3 text-xs text-muted-foreground"
                    >
                      尚未检测到已连接应用，可在下方通过浏览器 OAuth 连接新应用。
                    </p>
                  ) : (
                    composioApps.map((row) => {
                      const checked = effective.composio.apps.includes(row.slug)
                      return (
                        <div
                          key={row.slug}
                          data-testid={`composio-connected-app-${row.slug}`}
                          className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-xs font-medium text-foreground">
                              {row.label}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {connectedAppSummary(row)}
                            </span>
                          </div>
                          <Switch
                            size="sm"
                            aria-label={`允许 ${row.slug} 应用`}
                            data-testid={`composio-app-toggle-${row.slug}`}
                            checked={checked}
                            disabled={saving || (!row.active && !checked)}
                            onCheckedChange={(next) => handleToggleComposioApp(row.slug, next)}
                          />
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              {scopeEditorOpen || composioApps.length === 0 ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card px-3.5 py-3">
                  <span className="text-xs font-medium text-foreground">
                    连接新应用（浏览器 OAuth）
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {COMPOSIO_QUICK_APPS.map((app) => (
                      <Button
                        key={app.slug}
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`composio-connect-${app.slug}`}
                        disabled={connectingSlug !== null}
                        onClick={() => void handleConnectComposioApp(app.slug)}
                      >
                        {connectingSlug === app.slug ? `${app.label} 授权中…` : app.label}
                      </Button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Input
                      ref={composioSlugInputRef}
                      aria-label="自定义 Composio 应用标识"
                      data-testid="composio-app-slug-input"
                      value={customSlug}
                      disabled={connectingSlug !== null}
                      placeholder="自定义 app slug，如 linear"
                      className="h-8 flex-1 font-mono text-xs"
                      onChange={(event) => setCustomSlug(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void handleConnectComposioApp(customSlug)
                      }}
                    />
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      data-testid="composio-oauth-start"
                      disabled={connectingSlug !== null || customSlug.trim().length === 0}
                      onClick={() => void handleConnectComposioApp(customSlug)}
                    >
                      {connectingSlug ? '授权中…' : '连接新应用'}
                    </Button>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      <ConfirmDialog
        isOpen={removeConfirmOpen}
        title={`从 ${botName} 移除 ${providerName}`}
        message={`确认从 ${botName} 移除 ${providerName} 连接器？移除后该 Bot 将不再使用此连接器。`}
        confirmLabel="移除"
        cancelLabel="取消"
        variant="danger"
        isLoading={saving}
        onConfirm={() => {
          setRemoveConfirmOpen(false)
          void onRemoveConnector()
        }}
        onCancel={() => setRemoveConfirmOpen(false)}
      />
    </div>
  )
}
