import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ChevronRight, Plug, Plus } from '@/components/icons'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import {
  type BotComposioBinding,
  type BotConnectorBinding,
  emptyBotConnectorsConfig
} from '@/lib/bots-api'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useBotConnectorsStore } from '@/stores/bot-connectors-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { ConnectorDetailView } from './connector-detail-view'
import {
  addedConnectorIds,
  ConnectorBadgeIcon,
  connectorPrimaryTitle,
  connectorSubtitle,
  type ManagedConnectorId
} from './connector-helpers'
import { ConnectorsCatalogDialog } from './connectors-catalog-dialog'
import { useBotSettingsSurface } from './surface-context'

/**
 * Bot Settings → 连接器: Orca-style two-level connectors view backed by real
 * host probes (`gh`, `gog`/Google OAuth, encrypted Composio key + OAuth).
 *
 * Level 1 lists only the connectors actually added to this Bot; `+ 添加`
 * opens the catalog modal; clicking an added connector opens its detail view
 * with scope management and a 4-action overflow menu.
 */
export function BotConnectorsSection({ botSlug }: { botSlug: string }): React.JSX.Element {
  const t = useT()
  const flat = useBotSettingsSurface() === 'flat'
  const botName = useBotWorkspaceStore(
    (state) => state.bots.find((bot) => bot.slug === botSlug)?.name?.trim() || botSlug
  )
  const statuses = useBotConnectorsStore((state) => state.statuses)
  const statusesLoading = useBotConnectorsStore((state) => state.statusesLoading)
  const statusesError = useBotConnectorsStore((state) => state.statusesError)
  const config = useBotConnectorsStore((state) => state.configs[botSlug])
  const configError = useBotConnectorsStore((state) => state.configErrors[botSlug])
  const configLoading = useBotConnectorsStore((state) => Boolean(state.configLoading[botSlug]))
  const saving = useBotConnectorsStore((state) => Boolean(state.saving[botSlug]))
  const composio = useBotConnectorsStore((state) => state.composio)
  const composioLoading = useBotConnectorsStore((state) => state.composioLoading)
  const loadStatuses = useBotConnectorsStore((state) => state.loadStatuses)
  const loadConfig = useBotConnectorsStore((state) => state.loadConfig)
  const saveConfig = useBotConnectorsStore((state) => state.saveConfig)
  const loadComposioStatus = useBotConnectorsStore((state) => state.loadComposioStatus)

  const [selectedId, setSelectedId] = useState<ManagedConnectorId | null>(null)
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [trackedBotSlug, setTrackedBotSlug] = useState(botSlug)

  if (trackedBotSlug !== botSlug) {
    setTrackedBotSlug(botSlug)
    setSelectedId(null)
    setCatalogOpen(false)
  }

  useEffect(() => {
    const state = useBotConnectorsStore.getState()
    if (state.statuses === null && !state.statusesLoading) void loadStatuses()
    void loadConfig(botSlug)
    void loadComposioStatus()
  }, [botSlug, loadStatuses, loadConfig, loadComposioStatus])

  const effective = config ?? emptyBotConnectorsConfig()
  // Writes stay disabled until this Bot's binding read succeeds; otherwise a
  // toggle built from the empty fallback would wipe other connector bindings.
  const configWritable = config !== undefined && !configLoading
  const writesDisabled = saving || !configWritable
  const statusList = statuses ?? []
  const statusById = useMemo(
    () => new Map(statusList.map((item) => [item.id, item] as const)),
    [statusList]
  )
  const addedIds = useMemo(() => addedConnectorIds(effective), [effective])

  const persist = async (
    id: ManagedConnectorId,
    patch: Partial<BotConnectorBinding> | Partial<BotComposioBinding>
  ): Promise<boolean> => {
    if (writesDisabled) return false
    const result = await saveConfig(botSlug, (current) => ({
      ...current,
      [id]: { ...current[id], ...patch }
    }))
    if (!result.ok) {
      toast.error('无法保存连接器配置', { description: result.message })
    }
    return result.ok
  }

  const updateGitHub = async (patch: Partial<BotConnectorBinding>): Promise<void> => {
    await persist('github', patch)
  }

  const updateGoogle = async (patch: Partial<BotConnectorBinding>): Promise<void> => {
    await persist('google', patch)
  }

  const updateComposio = async (patch: Partial<BotComposioBinding>): Promise<void> => {
    await persist('composio', patch)
  }

  const handleAddConnector = async (id: ManagedConnectorId): Promise<void> => {
    await persist(id, { enabled: true })
  }

  const handleRemoveConnector = async (id: ManagedConnectorId): Promise<void> => {
    if (await persist(id, { enabled: false })) setSelectedId(null)
  }

  const handleRefresh = useBotConnectorsStore((state) => state.refreshConnectors)

  return (
    <SettingsSection id="connectors" className={flat ? 'gap-4' : 'gap-4'}>
      {selectedId ? (
        <ConnectorDetailView
          connectorId={selectedId}
          botName={botName}
          effective={effective}
          status={statusById.get(selectedId)}
          saving={writesDisabled}
          refreshing={statusesLoading || composioLoading}
          onBack={() => setSelectedId(null)}
          onRefresh={handleRefresh}
          onUpdateGitHub={updateGitHub}
          onUpdateGoogle={updateGoogle}
          onUpdateComposio={updateComposio}
          onRemoveConnector={() => handleRemoveConnector(selectedId)}
        />
      ) : (
        <div data-testid="bot-connectors-list" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">连接器</h3>
            <button
              type="button"
              data-testid="bot-connectors-add"
              disabled={!configWritable}
              onClick={() => {
                if (configWritable) setCatalogOpen(true)
              }}
              className={cn(
                'inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
                FOCUS_RING_CLASS
              )}
            >
              <Plus size={13} aria-hidden="true" />
              <span>添加</span>
            </button>
          </div>

          {statusesError ? (
            <p data-testid="bot-connectors-error" className="text-xs text-destructive">
              {statusesError}
            </p>
          ) : null}
          {configError ? (
            <div className="flex items-center justify-between gap-2">
              <p data-testid="bot-connectors-config-error" className="text-xs text-destructive">
                {configError}
              </p>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="bot-connectors-config-retry"
                disabled={configLoading}
                onClick={() => void loadConfig(botSlug, true)}
              >
                {t('Try again')}
              </Button>
            </div>
          ) : null}

          {config === undefined ? (
            !configError ? (
              <p data-testid="bot-connectors-loading" className="text-xs text-muted-foreground">
                正在读取连接器配置…
              </p>
            ) : null
          ) : addedIds.length === 0 ? (
            <div
              data-testid="bot-connectors-empty"
              className="flex flex-col items-center gap-2.5 rounded-lg border border-border/60 bg-card px-4 py-6 text-center"
            >
              <span className="inline-flex size-8 items-center justify-center rounded-lg bg-foreground/[0.05] text-muted-foreground">
                <Plug size={16} aria-hidden="true" />
              </span>
              <p className="text-xs text-muted-foreground">暂未添加连接器</p>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                data-testid="bot-connectors-empty-add"
                disabled={!configWritable}
                onClick={() => {
                  if (configWritable) setCatalogOpen(true)
                }}
              >
                <Plus size={12} aria-hidden="true" />
                添加
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {addedIds.map((id) => {
                const status = statusById.get(id)
                const title = connectorPrimaryTitle(id, status, effective)
                const subtitle = connectorSubtitle(id, status, effective, composio)
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`bot-connector-card-${id}`}
                    onClick={() => setSelectedId(id)}
                    className={cn(
                      'flex w-full items-center gap-3 rounded-lg border border-border/60 bg-card px-3.5 py-3 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
                      FOCUS_RING_CLASS
                    )}
                  >
                    <ConnectorBadgeIcon id={id} />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-xs font-medium leading-4 text-foreground">
                        {title}
                      </span>
                      <span className="truncate text-xs leading-4 tabular-nums text-muted-foreground">
                        {subtitle}
                      </span>
                    </div>
                    <ChevronRight
                      size={14}
                      aria-hidden="true"
                      className="shrink-0 text-muted-foreground/75"
                    />
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <ConnectorsCatalogDialog
        open={catalogOpen}
        onOpenChange={setCatalogOpen}
        botName={botName}
        effective={effective}
        statuses={statusList}
        saving={writesDisabled}
        onAddConnector={handleAddConnector}
        onManageConnector={(id) => setSelectedId(id)}
        onUpdateComposio={updateComposio}
      />
    </SettingsSection>
  )
}
