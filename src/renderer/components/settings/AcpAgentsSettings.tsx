import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { CustomAcpAgentDialog, exportAgentConfig } from '@/components/agents/CustomAcpAgentDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ChevronDown, Clipboard, Edit, ExternalLink, Plus, RefreshCw } from '@/components/icons'
import { SettingsFilter } from '@/components/settings/SettingsFilter'
import {
  SETTINGS_CARD_CLASS,
  SettingsCard,
  SettingsGroup
} from '@/components/settings/SettingsGroup'
import { type StatusTone, StatusWord } from '@/components/settings/StatusWord'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { useAcpRegistryCatalog } from '@/hooks/use-acp-registry-catalog'
import { useSupportedAcpAgentCatalog } from '@/hooks/use-resolved-supported-acp-agents'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { agentPolicy } from '@/lib/agents/acp-registry'
import { useAgentIconCatalog } from '@/lib/agents/agent-icon-catalog'
import { installSupportedAgent, isInstallable, RUNTIME_HELP_URLS } from '@/lib/agents/agent-setup'
import {
  type AgentUpdate,
  deriveAgentUpdates,
  deriveSpawnBasis
} from '@/lib/agents/agent-update-utils'
import { normalizeAgentIconValue, sanitizeInlineAgentSvg } from '@/lib/agents/sanitize-agent-icon'
import {
  filterSupportedAcpAgents,
  isCustomAgentEntry,
  type SupportedAcpAgentEntry,
  visibleAgentEntries
} from '@/lib/agents/supported-acp-agents'
import { dialogApi, openerApi } from '@/lib/api'
import { copyTextWithToast } from '@/lib/copy-text'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { useAcpStore, useConfigWarmState } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import type { AppLanguage } from '@/types/settings'

function agentUpdatesLabel(count: number, language: AppLanguage): string {
  if (language === 'zh-CN') return `${count} 项智能体更新`
  return `${count} agent update${count === 1 ? '' : 's'}`
}

function formatCheckedAt(iso: string, language: AppLanguage): string {
  const locale = language === 'zh-CN' ? 'zh-CN' : 'en-US'
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso)
  )
}

/** Render a sanitized SVG icon string inline (theme-aware via currentColor). */
function InlineIcon({ svg }: { svg: string }): React.JSX.Element {
  const sanitized = useMemo(() => sanitizeInlineAgentSvg(svg), [svg])
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 w-5 shrink-0 text-foreground/80 [&_svg]:h-full [&_svg]:w-full"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: icon SVG is sanitized via sanitizeInlineAgentSvg (DOMPurify)
      dangerouslySetInnerHTML={{ __html: sanitized ?? '' }}
    />
  )
}

/** A stored custom icon: inline SVG, or a raster avatar data URI. */
function AgentIconTile({ icon }: { icon: string }): React.JSX.Element | null {
  const normalized = normalizeAgentIconValue(icon)
  if (normalized?.kind === 'dataUri') {
    return <img src={normalized.url} alt="" className="size-5 object-contain" />
  }
  if (normalized?.kind === 'svg') return <InlineIcon svg={normalized.svg} />
  return null
}

/**
 * Manual-install copy from the registry policy (S2-TS): managed-npm agents
 * carry their canonical reason string in the policy; every other manual-install
 * agent gets the generic "point Trellis at the binary" guidance.
 */
function manualInstallCopy(entry: SupportedAcpAgentEntry): string {
  const install = agentPolicy(entry.id).install
  if (install.kind === 'managed-npm') return install.manualInstallReason
  return 'Open Agent Chat and save the path to your installed binary.'
}

/** The command a manual-install agent expects on this machine, if the catalog carries one. */
function manualInstallCommand(entry: SupportedAcpAgentEntry): string | null {
  const manual = entry.manualInstall
  if (!manual) return null
  const command = [manual.cmd, ...manual.args].filter((part) => part.length > 0).join(' ')
  return command.length > 0 ? command : null
}

/** What the in-place Install button will do for a host-installable agent. */
function installRequiredCopy(entry: SupportedAcpAgentEntry): string {
  if (entry.install?.kind === 'managed-npm') {
    return `Trellis will install the pinned ${entry.install.package} package in its host cache.`
  }
  if (entry.install?.kind === 'archive')
    return `Trellis downloads and installs ${entry.agent.name}.`
  if (entry.runtimeLauncher === 'npx') {
    return 'Not installed locally. Runs via npx once configured.'
  }
  if (entry.runtimeLauncher === 'uvx') {
    return 'Not installed locally. Runs via uvx once configured.'
  }
  return 'Open Agent Chat and choose Install before first use.'
}

/** The runtime a needs-runtime entry is missing, for its help link. */
function missingRuntime(entry: SupportedAcpAgentEntry): 'npx' | 'uvx' {
  return entry.runtimeLauncher === 'uvx' ? 'uvx' : 'npx'
}

function AgentPathEditor({
  entry,
  onDone
}: {
  entry: SupportedAcpAgentEntry
  onDone?: () => void
}): React.JSX.Element | null {
  const t = useT()
  const saveAgentConfig = useAcpStore((s) => s.saveAgentConfig)
  const deleteAgentConfig = useAcpStore((s) => s.deleteAgentConfig)
  const [path, setPath] = useState(entry.config?.command ?? '')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setPath(entry.config?.command ?? '')
  }, [entry.config?.command])

  if (!entry.config) return null

  const savePath = async (): Promise<void> => {
    const base = entry.config
    if (!base) return
    const command = path.trim()
    if (!command) {
      toast.error(t('Enter the path to the ACP binary.'))
      return
    }
    setSaving(true)
    try {
      // If the generated config was launcher-backed (npx/uvx), its args are the
      // package-manager invocation (e.g. `-y @scope/agent`). Browsing to a real
      // binary must clear those args or the saved command/args pair will not
      // launch correctly.
      const wasLauncherBacked = base.command === 'npx' || base.command === 'uvx'
      await saveAgentConfig({
        ...base,
        command,
        args: wasLauncherBacked ? [] : base.args
      })
      toast.success(t(`${entry.agent.name} path updated`))
      onDone?.()
    } catch (err) {
      toast.error(String(err))
    } finally {
      setSaving(false)
    }
  }

  const clearPath = async (): Promise<void> => {
    setSaving(true)
    try {
      // Delete by the persisted record's `id` (not `configId`): a custom agent
      // pasted with an exported `configId` keeps that configId but gets a fresh
      // stored `id`, so deleting by configId would miss it. Catalog overrides
      // have id == configId (`acp-registry:<id>`), so this is equivalent there.
      // `entry.config` is guaranteed non-null here (AgentPathEditor returns
      // null when it is absent).
      await deleteAgentConfig(entry.config!.id)
      toast.success(t(`${entry.agent.name} custom path cleared`))
      onDone?.()
    } catch (err) {
      toast.error(String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid={`agent-path-editor-${entry.id}`}
      className="mt-2 rounded-md border-[0.5px] border-border bg-muted/35 p-2.5"
    >
      <div className="flex items-center gap-2">
        <Input
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder={t('Path to ACP binary')}
          aria-label={`${entry.agent.name} ${t('executable path')}`}
          className="h-7 flex-1 bg-card font-mono text-xs"
          disabled={saving}
        />
        {isTauriContext() ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={() =>
              void dialogApi
                .selectFile({ title: t('Select ACP agent executable') })
                .then((result) => {
                  if (result.success && result.data) setPath(result.data)
                })
            }
          >
            {t('Browse')}
          </Button>
        ) : null}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={saving || path.trim().length === 0}
          onClick={() => void savePath()}
        >
          {t('Save path')}
        </Button>
        {/* Custom agents are removed from the row's Remove action (with confirm). */}
        {!isCustomAgentEntry(entry) && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={saving}
            onClick={() => void clearPath()}
          >
            {t('Clear saved path')}
          </Button>
        )}
        {onDone && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ml-auto text-muted-foreground"
            disabled={saving}
            onClick={onDone}
          >
            {t('Cancel')}
          </Button>
        )}
      </div>
    </div>
  )
}

interface AgentRowProps {
  entry: SupportedAcpAgentEntry
  /** Per-agent Update Check drift (advisory), when one exists. */
  update?: AgentUpdate
  /** No drift for this agent after a completed check (spawn version matches). */
  latest?: boolean
  onUpdate: (entry: SupportedAcpAgentEntry, update: AgentUpdate) => void
  /** Opens the edit dialog for a custom agent. */
  onEdit: (config: StoredAgentConfig) => void
  /** Re-resolves the host catalog after an in-place install succeeds. */
  onCatalogRefresh: () => void
}

function AgentRow({
  entry,
  update,
  latest,
  onUpdate,
  onEdit,
  onCatalogRefresh
}: AgentRowProps): React.JSX.Element {
  const t = useT()
  const warmState = useConfigWarmState(entry.configId)
  const deleteAgentConfig = useAcpStore((s) => s.deleteAgentConfig)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [showInstallGuide, setShowInstallGuide] = useState(false)
  const [showPathEditor, setShowPathEditor] = useState(false)
  const catalog = useAgentIconCatalog()
  const iconEntry = useMemo(() => catalog.byKey(`acp:${entry.agent.id}`), [catalog, entry.agent.id])
  // Prefer a persisted custom icon (bundled or uploaded) over the catalog.
  const customIcon = entry.config?.icon

  const installed = entry.installed
  const status: { label: string; tone: StatusTone; pending?: boolean } = installed
    ? warmState.sessionReady
      ? { label: 'Session ready', tone: 'success' }
      : warmState.warming || warmState.warmingSession
        ? { label: 'Warming…', tone: 'muted', pending: true }
        : warmState.connected
          ? { label: 'Warm', tone: 'success' }
          : entry.status === 'ready'
            ? { label: 'Available', tone: 'success' }
            : { label: 'Unavailable', tone: 'muted' }
    : entry.status === 'install-required'
      ? { label: 'Not installed', tone: 'muted' }
      : entry.status === 'needs-runtime'
        ? {
            label: entry.runtimeLauncher === 'uvx' ? 'Needs uv' : 'Needs Node.js',
            tone: 'warning'
          }
        : entry.status === 'manual-install'
          ? { label: 'Manual install', tone: 'muted' }
          : { label: 'Unavailable', tone: 'muted' }

  const installable = !installed && entry.status === 'install-required' && isInstallable(entry)
  const hasPathEditor =
    installed &&
    entry.status === 'ready' &&
    Boolean(entry.config) &&
    entry.config?.command !== 'npx' &&
    entry.config?.command !== 'uvx'
  const manualCommand = manualInstallCommand(entry)
  const runtime = missingRuntime(entry)
  const runtimeName = runtime === 'uvx' ? 'uv' : 'Node.js'

  const handleInstall = async (): Promise<void> => {
    if (installing || !isInstallable(entry)) return
    setInstalling(true)
    try {
      // Reuse the host-owned verified install; it saves the launch config to the
      // ACP store before resolving, so the row re-resolves to ready immediately.
      await installSupportedAgent(entry)
      void logFrontendError({
        level: 'info',
        source: 'AcpAgentsSettings:install',
        message: `Installed ${entry.agent.id}`
      })
      toast.success(t(`${entry.agent.name} installed`))
      onCatalogRefresh()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      void logFrontendError({
        level: 'warn',
        source: 'AcpAgentsSettings:install',
        message: `Install of ${entry.agent.id} failed: ${message}`
      })
      toast.error(t(`Failed to install ${entry.agent.name}`), { description: message })
    } finally {
      setInstalling(false)
    }
  }

  const handleCopyJson = async (): Promise<void> => {
    if (!entry.config) {
      toast.error(t('No saved config to copy.'))
      return
    }
    try {
      // `exportAgentConfig` can throw (e.g. a missing `configId` guard) — keep
      // it inside the try so serialization failures hit the same error path as
      // clipboard failures (log + toast), not an uncaught rejection.
      const json = exportAgentConfig(entry.config)
      await navigator.clipboard.writeText(json)
      toast.success(t(`Copied ${entry.agent.name} config JSON`))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      void logFrontendError({
        level: 'error',
        source: 'AcpAgentsSettings:copyJson',
        message: `Failed to copy custom agent config "${entry.agent.name}": ${message}`
      })
      toast.error(t('Failed to copy JSON to clipboard.'))
    }
  }

  const handleRemove = async (): Promise<void> => {
    if (!entry.config) return
    setRemoving(true)
    try {
      // Delete by the persisted record's `id`, same as the path editor's clear.
      await deleteAgentConfig(entry.config.id)
      toast.success(t(`${entry.agent.name} removed`))
      setRemoveOpen(false)
    } catch (err) {
      toast.error(String(err))
    } finally {
      setRemoving(false)
    }
  }

  const iconTile = (
    <span
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-md bg-muted transition-opacity duration-150 ease-out',
        !installed && 'opacity-75 group-hover/agent:opacity-100'
      )}
    >
      {customIcon && normalizeAgentIconValue(customIcon) ? (
        <AgentIconTile icon={customIcon} />
      ) : iconEntry ? (
        <InlineIcon svg={iconEntry.svg} />
      ) : (
        <span className="text-xs font-semibold uppercase text-muted-foreground">
          {entry.agent.name.charAt(0)}
        </span>
      )}
    </span>
  )
  const editableConfig = isCustomAgentEntry(entry) ? entry.config : undefined

  return (
    <div
      data-testid={`agent-row-${entry.id}`}
      className="group/agent flex items-start gap-3 px-4 py-3 transition-colors duration-150 ease-out hover:bg-foreground/[0.02]"
    >
      {editableConfig ? (
        <button
          type="button"
          onClick={() => onEdit(editableConfig)}
          title={t('Edit agent')}
          aria-label={t(`Edit ${entry.agent.name}`)}
          className="shrink-0 rounded-md transition-shadow hover:ring-1 hover:ring-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {iconTile}
        </button>
      ) : (
        iconTile
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className={cn(
              'truncate text-sm font-medium',
              installed ? 'text-foreground' : 'text-secondary-foreground'
            )}
          >
            {entry.agent.name}
          </span>
          {entry.agent.version && (
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              v{entry.agent.version}
            </span>
          )}
          {installed && update && (
            <span
              className="shrink-0 rounded bg-muted px-1.5 py-px font-mono text-3xs text-connection"
              data-testid={`agent-update-${entry.id}`}
            >
              {update.fromVersion} → {update.toVersion}
            </span>
          )}
          {installed && latest && !update && (
            // Positive drift-free signal (user trust): a check has run, this
            // agent has a spawn version, and it matches the target registry.
            <span
              className="shrink-0 rounded bg-muted px-1.5 py-px text-3xs text-success"
              data-testid={`agent-latest-${entry.id}`}
            >
              {t('Latest')}
            </span>
          )}
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <StatusWord tone={status.tone} pending={status.pending}>
              {t(status.label)}
            </StatusWord>
            {installable && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={installing}
                onClick={() => void handleInstall()}
              >
                {installing && <Spinner size={12} decorative />}
                {installing ? t('Installing…') : t('Install')}
              </Button>
            )}
            {entry.status === 'manual-install' && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={showInstallGuide}
                onClick={() => setShowInstallGuide((open) => !open)}
              >
                {t('How to install')}
                <ChevronDown
                  size={12}
                  aria-hidden="true"
                  className={cn(
                    'transition-transform duration-150 ease-out motion-reduce:transition-none',
                    showInstallGuide && 'rotate-180'
                  )}
                />
              </Button>
            )}
            {entry.status === 'needs-runtime' && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => void openerApi.openUrlWithSystemBrowser(RUNTIME_HELP_URLS[runtime])}
              >
                {t(`Install ${runtimeName}`)}
                <ExternalLink size={12} aria-hidden="true" />
              </Button>
            )}
            {hasPathEditor && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={showPathEditor}
                data-testid={`agent-path-toggle-${entry.id}`}
                onClick={() => setShowPathEditor((open) => !open)}
              >
                {t('Path')}
                <ChevronDown
                  size={12}
                  aria-hidden="true"
                  className={cn(
                    'transition-transform duration-150 ease-out motion-reduce:transition-none',
                    showPathEditor && 'rotate-180'
                  )}
                />
              </Button>
            )}
            {installed && update && entry.config && (
              // Agent language only: one action. The click absorbs the registry
              // opt-in on the user's behalf (explicit consent preserved) and
              // rewrites the pin.
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => onUpdate(entry, update)}
                aria-label={`${t(`Update to ${update.toVersion}`)} (${entry.agent.name})`}
              >
                {t(`Update to ${update.toVersion}`)}
              </Button>
            )}
          </span>
        </div>
        {entry.agent.description && (
          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
            {entry.agent.description}
          </p>
        )}
        {(!installed || entry.status !== 'ready') && (
          <p
            className={cn(
              'mt-1 text-xs',
              entry.status === 'needs-runtime' ? 'text-warning' : 'text-muted-foreground'
            )}
          >
            {t(
              entry.status === 'install-required'
                ? installRequiredCopy(entry)
                : entry.status === 'manual-install'
                  ? manualInstallCopy(entry)
                  : (entry.unavailableReason ?? '')
            )}
          </p>
        )}
        {entry.status === 'manual-install' && showInstallGuide && (
          <div className="mt-1.5 rounded-md border-[0.5px] border-border bg-muted/40 px-2.5 py-2">
            {manualCommand ? (
              <>
                <p className="text-xs text-muted-foreground">
                  {t('Run this command in a terminal, then come back to this page.')}
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <code className="min-w-0 select-text break-all font-mono text-2xs text-foreground">
                    {manualCommand}
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void copyTextWithToast(manualCommand, {
                        title: t('Command copied'),
                        failureTitle: t("Couldn't copy command"),
                        logSource: 'AcpAgentsSettings:copyInstallCommand'
                      })
                    }
                  >
                    <Clipboard size={12} />
                    {t('Copy command')}
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('Install it from the vendor, then come back to this page.')}
              </p>
            )}
          </div>
        )}
        {hasPathEditor && showPathEditor && (
          <AgentPathEditor entry={entry} onDone={() => setShowPathEditor(false)} />
        )}
        {isCustomAgentEntry(entry) && entry.config && (
          <div className="mt-1.5 flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onEdit(entry.config as StoredAgentConfig)}
            >
              <Edit size={12} />
              {t('Edit')}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => void handleCopyJson()}>
              <Clipboard size={12} />
              {t('Copy JSON')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground hover:text-destructive"
              disabled={removing}
              onClick={() => setRemoveOpen(true)}
            >
              {t('Remove')}
            </Button>
            <ConfirmDialog
              isOpen={removeOpen}
              title={t('Remove custom agent')}
              message={t(
                `Remove "${entry.agent.name}" from Agent chats? Its saved configuration will be deleted. This action cannot be undone.`
              )}
              confirmLabel={t('Remove')}
              cancelLabel={t('Cancel')}
              variant="danger"
              isLoading={removing}
              onConfirm={() => void handleRemove()}
              onCancel={() => setRemoveOpen(false)}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Status-only ACP agent list. Agent Chat derives these supported agents without
 * requiring a Preferences toggle; this view only shows availability/debug state.
 */
export function AcpAgentsSettings(): React.JSX.Element {
  const t = useT()
  const language = useAppLanguage()
  const [filter, setFilter] = useState('')
  const [customDialogOpen, setCustomDialogOpen] = useState(false)
  const [editingAgent, setEditingAgent] = useState<StoredAgentConfig | null>(null)
  const {
    usingRemoteRegistry,
    remoteAvailable,
    advisorySummary,
    checking,
    lastCheckedAt,
    checkForUpdates,
    applyRemoteRegistry,
    activeRegistry,
    remoteRegistry
  } = useAcpRegistryCatalog()
  const agentConfigs = useAcpStore((s) => s.agentConfigs)
  const applyAgentUpdate = useAcpStore((s) => s.applyAgentUpdate)
  const { entries: supportedAgents, recheck: recheckCatalog } =
    useSupportedAcpAgentCatalog(agentConfigs)

  // Per-agent Update Check: drift between each agent's spawn version and the
  // target registry — the applied registry when opted in, otherwise the
  // advisory Remote Snapshot (button hidden until the registry is applied).
  const updates = useMemo(() => {
    const target = usingRemoteRegistry ? activeRegistry : remoteRegistry
    if (target.length === 0) return []
    return deriveAgentUpdates({
      registry: target,
      spawnBasis: deriveSpawnBasis(supportedAgents)
    })
  }, [usingRemoteRegistry, activeRegistry, remoteRegistry, supportedAgents])
  const updateByConfigId = useMemo(() => new Map(updates.map((u) => [u.configId, u])), [updates])
  // "Latest" set: a target registry is present and this agent's spawn version
  // matches it (no drift). Drives the positive per-row signal.
  const latestConfigIds = useMemo(() => {
    const target = usingRemoteRegistry ? activeRegistry : remoteRegistry
    if (target.length === 0) return new Set<string>()
    const updateIds = new Set(updates.map((u) => u.configId))
    return new Set(
      deriveSpawnBasis(supportedAgents)
        .map((basis) => basis.configId ?? `acp-registry:${basis.agentId}`)
        .filter((configId) => !updateIds.has(configId))
    )
  }, [usingRemoteRegistry, activeRegistry, remoteRegistry, supportedAgents, updates])

  const handleAgentUpdate = (entry: SupportedAcpAgentEntry, update: AgentUpdate): void => {
    void (async () => {
      try {
        // One click absorbs the registry opt-in — the click IS the explicit
        // consent ADR-0001 requires — then rewrites this agent's pin.
        if (!usingRemoteRegistry) await applyRemoteRegistry()
        await applyAgentUpdate(entry.configId, entry.agent)
        toast.success(
          `${entry.agent.name} updated to ${update.toVersion} — your next chat with this agent uses the new version.`
        )
      } catch (err) {
        toast.error(String(err))
      }
    })()
  }

  const visible = useMemo(
    () => filterSupportedAcpAgents(visibleAgentEntries(supportedAgents), filter),
    [filter, supportedAgents]
  )
  const { installedEntries, uninstalledEntries } = useMemo(() => {
    const installed: SupportedAcpAgentEntry[] = []
    const uninstalled: SupportedAcpAgentEntry[] = []
    for (const entry of visible) {
      if (entry.installed) installed.push(entry)
      else uninstalled.push(entry)
    }
    return { installedEntries: installed, uninstalledEntries: uninstalled }
  }, [visible])
  const hasFilter = filter.trim().length > 0

  const handleCheckUpdates = (): void => {
    void (async () => {
      try {
        const summary = await checkForUpdates('manual')
        if (!summary) {
          toast.error(t('Could not check for agent updates.'))
          return
        }
        if (summary.registryUnreachable) {
          const formattedTime = summary.fetchedAt
            ? formatCheckedAt(summary.fetchedAt, language)
            : null
          if (language === 'zh-CN') {
            const cachedAt = formattedTime ? `（${formattedTime}）` : ''
            const found =
              summary.updatedCount === 0
                ? '无可用更新'
                : agentUpdatesLabel(summary.updatedCount, language)
            toast.warning(t("Couldn't reach the agent registry."), {
              description: `缓存结果${cachedAt}显示：${found}。`
            })
            return
          }
          const cachedAt = formattedTime ? ` from ${formattedTime}` : ''
          const found =
            summary.updatedCount === 0
              ? 'no updates'
              : agentUpdatesLabel(summary.updatedCount, language)
          toast.warning("Couldn't reach the agent registry.", {
            description: `Cached results${cachedAt} show ${found}.`
          })
          return
        }
        if (summary.updatedCount === 0) {
          toast.success(t('All agents are up to date.'))
          return
        }
        toast.success(
          language === 'zh-CN'
            ? `有 ${agentUpdatesLabel(summary.updatedCount, language)}可用。`
            : `${agentUpdatesLabel(summary.updatedCount, language)} available.`
        )
      } catch (err) {
        toast.error(String(err))
      }
    })()
  }

  const updateMeta = useMemo(() => {
    if (!lastCheckedAt) return undefined
    const checked = formatCheckedAt(lastCheckedAt, language)
    const count = remoteAvailable ? (advisorySummary?.updatedCount ?? 0) : 0
    if (language === 'zh-CN') {
      const lead = count > 0 ? `${count} 项智能体更新可用` : '所有智能体已是最新'
      return `${lead} · 检查于 ${checked}`
    }
    const lead =
      count > 0
        ? `${count} agent update${count === 1 ? '' : 's'} available`
        : 'All agents up to date'
    return `${lead} · Checked ${checked}`
  }, [advisorySummary?.updatedCount, language, lastCheckedAt, remoteAvailable])

  return (
    <SettingsGroup
      id="settings-available-agents"
      className="scroll-mt-4"
      title={t('Available agents')}
      description={t('Installed coding agents and registry updates.')}
      meta={updateMeta}
      actions={
        <>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={checking}
            onClick={handleCheckUpdates}
          >
            {checking ? <Spinner size={12} decorative /> : <RefreshCw size={12} />}
            {t('Check for updates')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => {
              setEditingAgent(null)
              setCustomDialogOpen(true)
            }}
          >
            <Plus size={12} />
            {t('Add custom agent')}
          </Button>
        </>
      }
    >
      <SettingsFilter label={t('Filter agents')} value={filter} onValueChange={setFilter} />

      {visible.length === 0 && hasFilter ? (
        <div
          className={cn(
            'flex flex-col items-center gap-3 px-4 py-8 text-center',
            SETTINGS_CARD_CLASS
          )}
        >
          <p className="text-xs text-muted-foreground">
            {language === 'zh-CN'
              ? `没有匹配“${filter.trim()}”的智能体。`
              : `No agents match "${filter.trim()}".`}
          </p>
          <Button type="button" size="xs" variant="secondary" onClick={() => setFilter('')}>
            {t('Clear filter')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {(installedEntries.length > 0 || !hasFilter) && (
            <div data-testid="agents-group-installed" className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-xs font-medium leading-4 text-secondary-foreground">
                  {t('Installed')}
                </span>
                <span className="text-xs tabular-nums leading-4 text-muted-foreground">
                  {installedEntries.length}
                </span>
              </div>
              {installedEntries.length > 0 ? (
                <SettingsCard>
                  {installedEntries.map((entry) => (
                    <AgentRow
                      key={entry.id}
                      entry={entry}
                      update={updateByConfigId.get(entry.configId)}
                      latest={latestConfigIds.has(entry.configId)}
                      onUpdate={handleAgentUpdate}
                      onEdit={(config) => {
                        setEditingAgent(config)
                        setCustomDialogOpen(true)
                      }}
                      onCatalogRefresh={recheckCatalog}
                    />
                  ))}
                </SettingsCard>
              ) : (
                <div
                  className={cn(
                    'px-4 py-5 text-center text-xs leading-relaxed text-muted-foreground',
                    SETTINGS_CARD_CLASS
                  )}
                >
                  {t('No agents installed yet. Install one below or add a custom agent.')}
                </div>
              )}
            </div>
          )}

          {uninstalledEntries.length > 0 && (
            <div data-testid="agents-group-not-installed" className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <span className="text-xs font-medium leading-4 text-muted-foreground">
                  {t('Not installed')}
                </span>
                <span className="text-xs tabular-nums leading-4 text-muted-foreground">
                  {uninstalledEntries.length}
                </span>
              </div>
              <SettingsCard>
                {uninstalledEntries.map((entry) => (
                  <AgentRow
                    key={entry.id}
                    entry={entry}
                    update={updateByConfigId.get(entry.configId)}
                    latest={latestConfigIds.has(entry.configId)}
                    onUpdate={handleAgentUpdate}
                    onEdit={(config) => {
                      setEditingAgent(config)
                      setCustomDialogOpen(true)
                    }}
                    onCatalogRefresh={recheckCatalog}
                  />
                ))}
              </SettingsCard>
            </div>
          )}
        </div>
      )}

      <CustomAcpAgentDialog
        open={customDialogOpen || editingAgent !== null}
        editingAgent={editingAgent}
        onOpenChange={(next) => {
          setCustomDialogOpen(next)
          if (!next) setEditingAgent(null)
        }}
      />
    </SettingsGroup>
  )
}
