import {
  MCP_CATALOG_MAX_QUERY_CHARS,
  MCP_CATALOG_MAX_QUERY_TERMS,
  MCP_REGISTRY_URL,
  type McpCatalogSync
} from '@shared/types/mcp-catalog.types'
import { useId, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowRight, ChevronDown, ExternalLink, Search, X } from '@/components/icons'
import { CatalogGrid, type CatalogInstall } from '@/components/settings/McpCatalogCard'
import { McpCatalogInstallDialog } from '@/components/settings/McpCatalogInstallDialog'
import {
  SETTINGS_CARD_CLASS,
  SettingsCard,
  SettingsGroup
} from '@/components/settings/SettingsGroup'
import { useSettingsSectionVisible } from '@/components/settings/SettingsLayout'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { type StatusTone, StatusWord } from '@/components/settings/StatusWord'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS, QUIET_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { useMcpCatalogInstall } from '@/hooks/use-mcp-catalog-install'
import { type McpCatalogResults, useMcpCatalogSearch } from '@/hooks/use-mcp-catalog-search'
import {
  type McpCatalogStatusHandle,
  useMcpCatalogStatus,
  useSearchFollowsCatalog
} from '@/hooks/use-mcp-catalog-status'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { openerApi } from '@/lib/api'
import { useT } from '@/lib/i18n'
import {
  formatCatalogNumber,
  type McpInstallBlock,
  mcpCatalogSampleText,
  mcpCatalogSyncErrorText,
  mcpCatalogSyncText,
  mcpCatalogUpdatedText,
  mcpInstallBlockText
} from '@/lib/mcp-catalog-copy'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useProjectStore } from '@/stores/project-store'
import type { AppLanguage } from '@/types/settings'

const SYNC_TONE: Record<McpCatalogSync['state'], StatusTone> = {
  disabled: 'muted',
  idle: 'success',
  syncing: 'muted',
  failed: 'danger'
}

interface CuratedTopic {
  query: string
  label: string
  category: string
  description: string
}

const CURATED_TOPICS: readonly CuratedTopic[] = [
  {
    query: 'github',
    label: 'GitHub',
    category: 'Code & PRs',
    description: 'Repositories, pull requests, issues, and code search.'
  },
  {
    query: 'playwright',
    label: 'Playwright',
    category: 'Browser',
    description: 'Browser automation, DOM inspection, and end-to-end testing.'
  },
  {
    query: 'filesystem',
    label: 'Filesystem',
    category: 'Local files',
    description: 'Structured file reads, edits, and directory search.'
  },
  {
    query: 'postgres',
    label: 'PostgreSQL',
    category: 'Database',
    description: 'Inspect database schemas and run read-only SQL queries.'
  },
  {
    query: 'context7',
    label: 'Context7',
    category: 'Docs',
    description: 'Up-to-date library documentation and API references.'
  },
  {
    query: 'linear',
    label: 'Linear',
    category: 'Issues',
    description: 'Track issues, projects, and sprint updates from chat.'
  }
]

const QUICK_FILTER_CHIPS: ReadonlyArray<{ query: string; label: string }> = [
  { query: 'github', label: 'GitHub' },
  { query: 'playwright', label: 'Playwright' },
  { query: 'filesystem', label: 'Filesystem' },
  { query: 'postgres', label: 'Postgres' },
  { query: 'context7', label: 'Context7' },
  { query: 'docker', label: 'Docker' },
  { query: 'notion', label: 'Notion' },
  { query: 'figma', label: 'Figma' }
]

function summary(results: McpCatalogResults, language: AppLanguage): string {
  const formatted = formatCatalogNumber(results.total, language)
  if (language === 'zh-CN') {
    return results.query ? `找到 ${formatted} 个匹配` : `共 ${formatted} 个服务器`
  }
  const noun = results.query
    ? results.total === 1
      ? 'match'
      : 'matches'
    : results.total === 1
      ? 'server'
      : 'servers'
  return `${formatted} ${noun}`
}

function openLink(url: string, failure: string): void {
  void openerApi.openUrlWithSystemBrowser(url).then((result) => {
    if (!result.success) toast.error(failure)
  })
}

/** One text line of the placeholder: `line` is the line box, `bar` the bar. */
function PlaceholderLine({ line, bar }: { line: string; bar: string }): React.JSX.Element {
  return (
    <div className={cn('flex items-center', line)}>
      <Skeleton className={cn('max-w-full', bar)} />
    </div>
  )
}

/**
 * Line-for-line stand-in for the source card while the first status loads. The
 * sync row is the real one (disabled), not a skeleton, so its description wraps
 * to the same height at every width. The loaded card can still be taller (a
 * sample note, a long sync error), which is why the card sits below the list.
 */
function CatalogSourcePlaceholder(): React.JSX.Element {
  const t = useT()
  return (
    <SettingsCard aria-busy="true" data-testid="mcp-catalog-source-placeholder">
      <div aria-hidden className="flex flex-col gap-1 px-4 py-3">
        <PlaceholderLine line="h-5" bar="h-3.5 w-56" />
        <PlaceholderLine line="h-4" bar="h-3 w-44" />
        <PlaceholderLine line="h-4" bar="h-3 w-24" />
      </div>
      {/* Visual stand-in only: the real checked state is unknown until status
          loads, so hide this row from assistive tech. The card is already
          aria-busy. */}
      <div aria-hidden>
        <SettingsSwitchRow
          id="mcp-catalog-sync"
          label={t('Keep the catalog up to date')}
          description={t('The host downloads the official MCP Registry and checks it for changes.')}
          checked
          disabled
          onToggle={() => {}}
        />
      </div>
    </SettingsCard>
  )
}

function CatalogSource({ state, setSync }: McpCatalogStatusHandle): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()
  if (state.status === 'loading') return <CatalogSourcePlaceholder />
  if (state.status === 'unavailable') {
    return (
      <p className="text-xs text-muted-foreground">
        {t("Trellis couldn't check where the catalog comes from.")}
      </p>
    )
  }
  const { catalog, requested } = state
  const sample = mcpCatalogSampleText(catalog, language)
  const sync = mcpCatalogSyncText(catalog, new Date(), language)
  return (
    <SettingsCard>
      <div className="flex flex-col gap-1 px-4 py-3 text-xs text-muted-foreground">
        <p className="text-xs font-medium text-foreground">
          {language === 'zh-CN' ? '数据来源：' : 'From the '}
          <Button
            type="button"
            variant="link"
            className="h-auto gap-1 p-0 text-xs"
            onClick={() => openLink(MCP_REGISTRY_URL, t("Couldn't open the MCP Registry link."))}
          >
            {t('official MCP Registry')}
            <ExternalLink size={12} aria-hidden />
          </Button>
        </p>
        <p>{mcpCatalogUpdatedText(catalog.updatedAt, language)}</p>
        {sample && <p>{sample}</p>}
        {sync && (
          <StatusWord
            tone={SYNC_TONE[catalog.sync.state]}
            pending={catalog.sync.state === 'syncing'}
          >
            {sync}
          </StatusWord>
        )}
      </div>
      <SettingsSwitchRow
        id="mcp-catalog-sync"
        label={t('Keep the catalog up to date')}
        description={t('The host downloads the official MCP Registry and checks it for changes.')}
        checked={requested ?? catalog.sync.state !== 'disabled'}
        disabled={requested !== null}
        onToggle={(enabled) => {
          void setSync(enabled).then((result) => {
            if (!result.success) toast.error(mcpCatalogSyncErrorText(result.code, language))
          })
        }}
      />
    </SettingsCard>
  )
}

/**
 * Search-first MCP catalog discovery: shows curated developer starter topics
 * immediately with zero stall on mount, searches the official MCP Registry on
 * demand, and offers an explicit "Browse full catalog" toggle when wanted.
 */
export function McpCatalogBrowser(): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()
  const visible = useSettingsSectionVisible()
  const [query, setQuery] = useState('')
  const [browseAll, setBrowseAll] = useState(false)
  const [installableOnly, setInstallableOnly] = useState(false)
  const search = useMcpCatalogSearch(query, visible, { allowEmptyQuery: browseAll })
  const { state, canLoadMore, loadMore, retry } = search
  const status = useMcpCatalogStatus(visible)
  useSearchFollowsCatalog(status.state.status === 'ready' ? status.state.catalog : null, search)
  const hintId = useId()
  const install = useMcpCatalogInstall()
  const admitsWrites = useServerAdmitsRemoteWrites()
  const activeProjectId = useProjectStore((state) => state.activeProjectId)
  const mcpServers = useAcpStore((state) => state.mcpServers)
  const mcpServersLoaded = useAcpStore((state) => state.mcpServersLoaded)
  const installed = useMemo(
    () => new Set(mcpServers.flatMap((server) => (server.catalog ? [server.catalog.name] : []))),
    [mcpServers]
  )
  const block: McpInstallBlock | null = !admitsWrites
    ? 'view-only'
    : !isTauriContext() && !activeProjectId
      ? 'no-project'
      : !mcpServersLoaded
        ? 'loading'
        : null
  const cardInstall: CatalogInstall = {
    installed,
    block: block && { reason: block, hintId },
    onInstall: install.start
  }
  const syncOff = status.state.status === 'ready' && status.state.catalog.sync.state === 'disabled'

  const results =
    state.status === 'ready' ? state.results : state.status === 'loading' ? state.previous : null
  const more = state.status === 'ready' ? state.more : 'idle'

  const displayRows = useMemo(() => {
    if (!results) return []
    if (!installableOnly) return results.rows
    return results.rows.filter((row) => row.state === 'installable' || installed.has(row.name))
  }, [installableOnly, installed, results])

  const normalizedQuery = query.trim().toLowerCase()
  const catalogTotal = status.state.status === 'ready' ? status.state.catalog.servers : null

  return (
    <SettingsGroup
      title={t('From the catalog')}
      description={t(
        'Search the official MCP Registry by tool name or workflow, or pick a common developer integration below.'
      )}
      layout="stacked"
      meta={results ? <span aria-live="polite">{summary(results, language)}</span> : undefined}
      footnote={block && <span id={hintId}>{mcpInstallBlockText(block, language)}</span>}
    >
      {/* Search well + quick filter chips */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search
              size={14}
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
              }}
              maxLength={MCP_CATALOG_MAX_QUERY_CHARS}
              placeholder={t('Search the MCP catalog')}
              aria-label={t('Search the MCP catalog')}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              className={cn(
                'h-8 w-full rounded-md border-[0.5px] border-field-border bg-card pl-8 pr-8 text-xs font-medium text-foreground placeholder:text-muted-foreground',
                'pointer-coarse:h-11 pointer-coarse:text-base',
                FOCUS_RING_CLASS
              )}
            />
            {state.status === 'loading' && results !== null ? (
              <Spinner
                size={13}
                label={t('Searching')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2"
              />
            ) : query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label={t('Clear search')}
                className={cn(
                  QUIET_ICON_BUTTON_CLASS,
                  'absolute right-1 top-1/2 flex size-6 -translate-y-1/2'
                )}
              >
                <X size={13} />
              </button>
            ) : null}
          </div>

          {state.status !== 'idle' && (
            <button
              type="button"
              aria-pressed={installableOnly}
              onClick={() => setInstallableOnly((prev) => !prev)}
              className={cn(
                'inline-flex h-8 shrink-0 items-center rounded-md border-[0.5px] px-2.5 text-xs font-medium transition-colors duration-150 ease-out',
                installableOnly
                  ? 'border-foreground/20 bg-foreground/10 text-foreground'
                  : 'border-border bg-card text-secondary-foreground hover:bg-foreground/[0.04] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              {t('Installable only')}
            </button>
          )}
        </div>

        <fieldset
          className="flex flex-wrap items-center gap-1.5 border-0 p-0"
          aria-label={t('Popular topics')}
        >
          {QUICK_FILTER_CHIPS.map((chip) => {
            const active = normalizedQuery === chip.query
            return (
              <button
                key={chip.query}
                type="button"
                onClick={() => {
                  setBrowseAll(false)
                  setQuery(active ? '' : chip.query)
                }}
                className={cn(
                  'inline-flex h-6 items-center rounded-md px-2 text-xs font-medium transition-colors duration-150 ease-out',
                  active
                    ? 'bg-foreground/10 text-foreground'
                    : 'bg-muted/70 text-secondary-foreground hover:bg-foreground/[0.06] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                {chip.label}
              </button>
            )
          })}
          {browseAll && normalizedQuery.length === 0 ? (
            <button
              type="button"
              onClick={() => setBrowseAll(false)}
              className={cn(
                'ml-auto inline-flex h-6 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              {t('Back to curated')}
            </button>
          ) : null}
        </fieldset>
      </div>

      {state.status === 'idle' ? (
        <div data-testid="mcp-catalog-curated" className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {CURATED_TOPICS.map((topic) => (
              <button
                key={topic.query}
                type="button"
                onClick={() => {
                  setBrowseAll(false)
                  setQuery(topic.query)
                }}
                className={cn(
                  'group flex items-start justify-between gap-3 p-3.5 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
                  SETTINGS_CARD_CLASS,
                  FOCUS_RING_CLASS
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {topic.label}
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-px text-3xs text-muted-foreground">
                      {t(topic.category)}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs leading-4 text-muted-foreground">
                    {t(topic.description)}
                  </p>
                </div>
                <ArrowRight
                  size={14}
                  aria-hidden="true"
                  className="mt-0.5 shrink-0 text-muted-foreground transition-colors duration-150 ease-out group-hover:text-foreground"
                />
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground">
            <span>
              {catalogTotal !== null
                ? language === 'zh-CN'
                  ? `官方注册表共收录 ${formatCatalogNumber(catalogTotal, language)} 个服务器，建议优先按关键词检索。`
                  : `${formatCatalogNumber(catalogTotal, language)} servers indexed in the official registry. Search above for best results.`
                : t('Search above or pick a starter integration to query the official registry.')}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-secondary-foreground"
              onClick={() => setBrowseAll(true)}
            >
              {t('Browse full catalog')}
            </Button>
          </div>
        </div>
      ) : state.status === 'too-many-terms' ? (
        <SettingsNotice tone="warning">
          {language === 'zh-CN'
            ? `请使用不超过 ${MCP_CATALOG_MAX_QUERY_TERMS} 个关键词进行搜索。`
            : `Search with ${MCP_CATALOG_MAX_QUERY_TERMS} words or fewer.`}
        </SettingsNotice>
      ) : state.status === 'failed' ? (
        <SettingsNotice
          tone="danger"
          action={
            <Button type="button" size="xs" variant="secondary" onClick={retry}>
              {t('Try again')}
            </Button>
          }
        >
          {t("Trellis couldn't load the MCP catalog.")}
        </SettingsNotice>
      ) : results === null ? (
        <div
          className={cn(
            'flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground',
            SETTINGS_CARD_CLASS
          )}
        >
          <Spinner size={13} decorative />
          {t('Loading the catalog…')}
        </div>
      ) : (
        <>
          {results.updatedAt === null ? (
            <SettingsNotice tone="warning">
              {t('No catalog is loaded yet, so there is nothing to browse.')}
            </SettingsNotice>
          ) : displayRows.length === 0 ? (
            <div className={cn('flex flex-col items-center gap-3 px-4 py-8', SETTINGS_CARD_CLASS)}>
              <p className="text-xs text-muted-foreground">
                {installableOnly && results.rows.length > 0
                  ? t('No installable servers in the current results.')
                  : language === 'zh-CN'
                    ? `没有匹配“${results.query}”的服务器。`
                    : `No servers match "${results.query}".`}
              </p>
              <div className="flex items-center gap-2">
                {installableOnly && results.rows.length > 0 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => setInstallableOnly(false)}
                  >
                    {t('Show all results')}
                  </Button>
                )}
                {results.query && (
                  <Button type="button" size="xs" variant="secondary" onClick={() => setQuery('')}>
                    {t('Clear search')}
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div aria-busy={state.status === 'loading'}>
              <CatalogGrid
                rows={displayRows}
                install={cardInstall}
                onNearEnd={canLoadMore && more === 'idle' ? loadMore : undefined}
              />
            </div>
          )}
          {results.nextCursor !== null && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {canLoadMore && more === 'loading' && <Spinner size={13} label={t('Loading more')} />}
              {canLoadMore && more !== 'loading' && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-secondary-foreground"
                  onClick={loadMore}
                >
                  {more === 'failed' ? t('Try again') : t('Load more')}
                  {more !== 'failed' && <ChevronDown size={12} />}
                </Button>
              )}
              <span>
                {language === 'zh-CN'
                  ? `已显示 ${formatCatalogNumber(results.rows.length, language)} / ${formatCatalogNumber(results.total, language)} 项。${!canLoadMore ? ' 请输入关键词缩小范围。' : ''}`
                  : `Showing ${formatCatalogNumber(results.rows.length, language)} of ${formatCatalogNumber(results.total, language)}.${!canLoadMore ? ' Search to narrow the list.' : ''}`}
              </span>
              {more === 'failed' && <span>{t("Couldn't load more servers.")}</span>}
            </div>
          )}
        </>
      )}
      <CatalogSource {...status} />
      <McpCatalogInstallDialog
        install={install}
        onEnableSync={
          syncOff
            ? () => {
                void status.setSync(true).then((result) => {
                  if (!result.success) toast.error(mcpCatalogSyncErrorText(result.code, language))
                })
              }
            : null
        }
      />
    </SettingsGroup>
  )
}
