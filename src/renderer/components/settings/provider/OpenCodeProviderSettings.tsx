/**
 * Settings → Accounts → API accounts: endpoints (OpenAI-compatible or
 * Anthropic) authenticated by API key and paired with a locally installed,
 * protocol-compatible coding agent.
 *
 * Layout discipline:
 * - `+ Add API account` stays anchored in the left column aligned with every
 *   OAuth group above, whether 0, 1 or N API accounts exist (zero jump).
 * - Each account's coding agent selector lives in the left column aligned with
 *   OAuth groups' `Agent: ...` slot (single account inline beside the `API`
 *   badge; multiple accounts in a crisp per-account mapping stack), leaving
 *   the right-side cards spacious for Base URL, quota/balance, health & Test.
 * - Left column includes the shared usage timestamp + refresh trigger that
 *   refreshes generic API quota/balance across all saved API accounts.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import {
  AlertCircle,
  Check,
  ExternalLink,
  MoreHorizontal,
  Plus,
  RefreshCw
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { useSupportedAcpAgentCatalog } from '@/hooks/use-resolved-supported-acp-agents'
import { useAgentIconCatalog } from '@/lib/agents/agent-icon-catalog'
import { sanitizeInlineAgentSvg } from '@/lib/agents/sanitize-agent-icon'
import {
  getInstalledCompatibleAgents,
  type SupportedAcpAgentEntry
} from '@/lib/agents/supported-acp-agents'
import { isApiProviderSchedulable } from '@/lib/api-provider-compat'
import { refreshModelCatalogsForApiProviders } from '@/lib/api-provider-model-sync'
import {
  type ApiProviderHealth,
  type ApiProviderKind,
  type ApiProviderOutcome,
  type ApiProviderView,
  COMPATIBLE_PROVIDER_AGENT_IDS,
  checkApiProviderHealth,
  DEFAULT_PROVIDER_AGENT_ID,
  deleteApiProvider,
  PROVIDER_KIND_LABEL,
  providerAgentLabel,
  providerAgentOptionLabel,
  saveApiProvider
} from '@/lib/api-providers'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import type { AppLanguage } from '@/types/settings'
import { SETTINGS_SPLIT_GROUP_CLASS } from '../SettingsGroup'
import { ApiProviderQuotaView } from './ApiProviderQuotaView'
import type { ApiProviderQuota } from './api-provider-quota'
import { ProviderAccountRow } from './ProviderAccountRow'
import {
  ProviderAccountsCard,
  ProviderCardSkeleton,
  ProviderErrorCard
} from './ProviderSectionChrome'

/** The slimmed editor draft: endpoint, protocol, paired installed agent, and write-only key. */
export interface ProviderDraft {
  id?: string
  name: string
  kind: ApiProviderKind
  baseUrl: string
  apiKey: string
  hasApiKey: boolean
  /** An explicit "remove the stored key": an empty field alone keeps it. */
  clearKey: boolean
  /** The locally installed compatible coding agent id (empty when none is installed). */
  agentId: string
  /** Existing saved models preserved transparently on edit; omitted on new accounts. */
  models?: string[]
  /** Existing default model preserved transparently on edit; omitted on new accounts. */
  defaultModel?: string | null
}

interface HealthVerdict {
  ok: boolean
  message: string
}

const EMPTY_DRAFT: ProviderDraft = {
  name: '',
  kind: 'openai-compatible',
  baseUrl: '',
  apiKey: '',
  hasApiKey: false,
  clearKey: false,
  agentId: ''
}

/** A saved provider as an editable draft. The key field always starts empty. */
export function draftOf(provider: ApiProviderView): ProviderDraft {
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    apiKey: '',
    hasApiKey: provider.hasApiKey,
    clearKey: false,
    agentId: (provider.effectiveAgentId ?? provider.agentId ?? '').trim(),
    models: provider.models,
    defaultModel: provider.defaultModel ?? null
  }
}

/**
 * Client-side validation mirroring the host: a non-empty name and an http(s)
 * base URL. Models are optional and no longer collected in the dialog.
 */
export function draftErrors(
  draft: Pick<ProviderDraft, 'name' | 'baseUrl'>
): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!draft.name.trim()) errors.name = 'A provider needs a name.'
  if (!/^https?:\/\/.+/.test(draft.baseUrl.trim())) {
    errors.baseUrl = 'The base URL must start with http:// or https://.'
  }
  return errors
}

/** Normalized origin (scheme + host + port) of an http(s) URL, or null. */
export function baseUrlOrigin(raw: string): string | null {
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

/** Whether two base URLs share an origin (the scope a saved key belongs to). */
export function sameBaseUrlOrigin(left: string, right: string): boolean {
  const a = baseUrlOrigin(left)
  const b = baseUrlOrigin(right)
  return a !== null && b !== null && a === b
}

/** Keep a default model only when the new model list still contains it. */
export function reconcileDefaultModel(
  models: readonly string[] | undefined,
  current: string | null | undefined
): string | null | undefined {
  if (!models) return current
  if (current && models.includes(current)) return current
  return models[0] ?? null
}

/** Choose a valid installed agent id for `kind`, preferring `current`, then OpenCode, then first. */
function pickInstalledAgentId(
  installed: readonly SupportedAcpAgentEntry[],
  current?: string | null
): string {
  const trimmed = current?.trim() ?? ''
  if (trimmed && installed.some((entry) => entry.id === trimmed)) return trimmed
  if (installed.some((entry) => entry.id === DEFAULT_PROVIDER_AGENT_ID)) {
    return DEFAULT_PROVIDER_AGENT_ID
  }
  return installed[0]?.id ?? ''
}

/** Human-readable list of protocol-compatible agent names, for empty-state guidance only. */
function protocolCompatibleNames(kind: ApiProviderKind, language: AppLanguage): string {
  const sep = language === 'zh-CN' ? '、' : ', '
  return (COMPATIBLE_PROVIDER_AGENT_IDS[kind] ?? []).map((id) => providerAgentLabel(id)).join(sep)
}

/** Format the live API health handshake verdict for clear display in both EN and zh-CN. */
export function formatHealthVerdict(
  outcome: ApiProviderOutcome<ApiProviderHealth>,
  language: AppLanguage
): HealthVerdict {
  const zh = language === 'zh-CN'
  if (outcome.ok && outcome.data?.ok) {
    const { latencyMs, modelCount, message } = outcome.data
    if (typeof modelCount === 'number') {
      return {
        ok: true,
        message: zh
          ? `连接成功（延迟 ${latencyMs} ms · 检测到 ${modelCount} 个模型）`
          : `Connected (${latencyMs} ms · ${modelCount} ${modelCount === 1 ? 'model' : 'models'} detected)`
      }
    }
    if (/model list/i.test(message ?? '') || /manually/i.test(message ?? '')) {
      return {
        ok: true,
        message: zh
          ? `端点连通（延迟 ${latencyMs} ms；该服务未开放模型列表自动探测，请手动填写模型 ID）。`
          : `Endpoint reachable (${latencyMs} ms). This service does not expose a model list; enter the model ID manually.`
      }
    }
    return {
      ok: true,
      message: zh ? `连接成功（延迟 ${latencyMs} ms）` : `Connected (${latencyMs} ms)`
    }
  }

  const data = outcome.data
  const statusCode = data?.statusCode
  const rawMessage = data?.message || outcome.message || ''

  if (statusCode === 401) {
    return {
      ok: false,
      message: zh
        ? 'API 密钥无效（HTTP 401），请检查密钥与协议类型。'
        : 'Invalid API key (HTTP 401). Check your key and protocol.'
    }
  }
  if (statusCode === 403) {
    return {
      ok: false,
      message: zh
        ? '访问被拒绝（HTTP 403），当前密钥无权访问该端点。'
        : 'Access denied (HTTP 403). This key lacks permission for this endpoint.'
    }
  }
  if (statusCode === 404) {
    return {
      ok: false,
      message: zh
        ? '端点不存在（HTTP 404），请检查 Base URL 路径。'
        : 'Endpoint not found (HTTP 404). Check the base URL path.'
    }
  }
  if (typeof statusCode === 'number') {
    return {
      ok: false,
      message: zh
        ? `连接失败（HTTP ${statusCode}），请检查 Base URL 与 API 密钥。`
        : rawMessage || `Provider answered with HTTP ${statusCode}. Check the base URL and API key.`
    }
  }
  if (/timed out/i.test(rawMessage)) {
    return {
      ok: false,
      message: zh ? '连接超时，请检查 Base URL、网络或代理设置。' : rawMessage
    }
  }
  if (/could not reach/i.test(rawMessage)) {
    return {
      ok: false,
      message: zh ? '无法连接到该地址，请检查 Base URL、网络或代理设置。' : rawMessage
    }
  }
  if (/no api key/i.test(rawMessage)) {
    return {
      ok: false,
      message: zh ? '未检测到可用 API 密钥，请填写后再测试。' : rawMessage
    }
  }
  return {
    ok: false,
    message: rawMessage || (zh ? '无法连接到该 API 端点。' : 'Could not reach the API endpoint.')
  }
}

function useSanitizedOpenCodeIcon(): string | null {
  const catalog = useAgentIconCatalog()
  return useMemo(() => {
    const entry = catalog.byKey('acp:opencode')
    return entry ? sanitizeInlineAgentSvg(entry.svg) : null
  }, [catalog])
}

export function OpenCodeProviderSettings(): React.JSX.Element {
  const titleId = useId()
  const language = useAppLanguage()
  const agentConfigs = useAcpStore((s) => s.agentConfigs)
  const { entries: catalogEntries, checking: catalogChecking } =
    useSupportedAcpAgentCatalog(agentConfigs)
  const setAppPage = useSettingsModalStore((s) => s.setAppPage)
  const iconSvg = useSanitizedOpenCodeIcon()

  const [providers, setProviders] = useState<ApiProviderView[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editor, setEditor] = useState<ProviderDraft | null>(null)
  const [removing, setRemoving] = useState<ApiProviderView | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [agentBusyId, setAgentBusyId] = useState<string | null>(null)
  /** The last live health-check verdict per saved provider id. */
  const [verdicts, setVerdicts] = useState<Record<string, HealthVerdict>>({})
  /** Generic quota / balance state is shared with the Rail quota popover. */
  const quotas = useQuotaStore((s) => s.api.quotas)
  const sharedProviders = useQuotaStore((s) => s.api.providers)
  const apiLoaded = useQuotaStore((s) => s.api.loaded)
  const loadApiProviders = useQuotaStore((s) => s.loadApiProviders)
  const refreshApiQuotas = useQuotaStore((s) => s.refreshApiQuotas)
  const removeApiQuota = useQuotaStore((s) => s.removeApiQuota)
  const [refreshingQuota, setRefreshingQuota] = useState(false)
  const [lastQuotaCheckedAt, setLastQuotaCheckedAt] = useState<number | null>(null)
  const quotaRequestRef = useRef(0)

  const refreshAccounts = useCallback(
    async (list: readonly ApiProviderView[], options: { probeHealth: boolean }): Promise<void> => {
      quotaRequestRef.current += 1
      const requestId = quotaRequestRef.current
      if (list.length === 0) {
        await refreshApiQuotas([])
        setLastQuotaCheckedAt(null)
        setRefreshingQuota(false)
        return
      }
      const eligible = list.filter(isApiProviderSchedulable)
      setRefreshingQuota(true)
      const [quotaEntries, healthEntries] = await Promise.all([
        refreshApiQuotas(eligible),
        options.probeHealth
          ? Promise.all(
              eligible.map(async (provider) => {
                const outcome = await checkApiProviderHealth({
                  providerId: provider.id,
                  kind: provider.kind,
                  baseUrl: provider.baseUrl
                })
                return [provider.id, outcome] as const
              })
            )
          : Promise.resolve([])
      ])
      if (quotaRequestRef.current !== requestId) return
      const next: Record<string, ApiProviderQuota> = quotaEntries
      let earliest: number | null = null
      for (const quota of Object.values(next)) {
        if (quota.checkedAt && quota.checkedAt > 0) {
          earliest = earliest === null ? quota.checkedAt : Math.min(earliest, quota.checkedAt)
        }
      }
      if (options.probeHealth) {
        const nextVerdicts: Record<string, HealthVerdict> = {}
        const discovered = new Map<string, string[]>()
        for (const [id, outcome] of healthEntries) {
          nextVerdicts[id] = formatHealthVerdict(outcome, language)
          if (outcome.ok && outcome.data?.ok && outcome.data.models?.length) {
            discovered.set(id, outcome.data.models)
          }
        }
        setVerdicts((current) => ({ ...current, ...nextVerdicts }))
        if (discovered.size > 0) {
          let updated: ApiProviderView[] = []
          setProviders((current) => {
            updated = current.map((provider) => {
              if (provider.models.length > 0) return provider
              const models = discovered.get(provider.id)
              if (!models) return provider
              return {
                ...provider,
                models,
                defaultModel: provider.defaultModel ?? models[0] ?? null
              }
            })
            return updated
          })
          // Models discovered by the probe are persisted by the host; refresh
          // the chat/Bot model catalogs immediately (no app restart needed).
          const merged = list.map((provider) => {
            const models = discovered.get(provider.id)
            if (!models || provider.models.length > 0) return provider
            return {
              ...provider,
              models,
              defaultModel: provider.defaultModel ?? models[0] ?? null
            }
          })
          void refreshModelCatalogsForApiProviders(merged.length > 0 ? merged : updated)
        }
      }
      setLastQuotaCheckedAt(earliest ?? Date.now())
      setRefreshingQuota(false)
    },
    [language, refreshApiQuotas]
  )

  const refresh = useCallback(async (): Promise<ApiProviderView[]> => {
    await loadApiProviders()
    const state = useQuotaStore.getState().api
    setLoading(false)
    if (state.error) {
      setLoadError(state.error)
      setProviders([])
      toast.error('Could not read the API accounts', { description: state.error })
      return []
    }
    setLoadError(null)
    const loaded = state.providers
    setProviders(loaded)
    void refreshAccounts(loaded, { probeHealth: false })
    return loaded
  }, [loadApiProviders, refreshAccounts])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (!apiLoaded || loadError) return
    setProviders(sharedProviders)
  }, [apiLoaded, sharedProviders, loadError])

  const openAgentsSettings = useCallback(() => {
    setEditor(null)
    setAppPage('ai-agents')
  }, [setAppPage])

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return
    const target = removing
    setRemoveBusy(true)
    const outcome = await deleteApiProvider(target.id)
    setRemoveBusy(false)
    if (!outcome.ok) {
      toast.error(`Could not delete ${target.name}`, { description: outcome.message })
      return
    }
    setRemoving(null)
    setVerdicts((current) => {
      const next = { ...current }
      delete next[target.id]
      return next
    })
    removeApiQuota(target.id)
    const loaded = await refresh()
    void refreshModelCatalogsForApiProviders(loaded)
    toast.success(`Deleted ${target.name} and its key`)
  }

  const save = async (draft: ProviderDraft): Promise<boolean> => {
    const outcome = await saveApiProvider({
      id: draft.id,
      name: draft.name.trim(),
      kind: draft.kind,
      baseUrl: draft.baseUrl.trim(),
      ...(draft.id || (draft.models?.length ?? 0) > 0
        ? { models: draft.models ?? [], defaultModel: draft.defaultModel ?? null }
        : {}),
      ...(draft.agentId.trim() ? { agentId: draft.agentId.trim() } : {}),
      // Omitted keeps the stored key; an explicit clear sends the empty string.
      apiKey: draft.clearKey ? '' : draft.apiKey ? draft.apiKey : undefined
    })
    if (!outcome.ok) {
      toast.error('Could not save the API account', { description: outcome.message })
      return false
    }
    const loaded = await refresh()
    void refreshModelCatalogsForApiProviders(loaded)
    return true
  }

  const changeAgent = async (provider: ApiProviderView, agentId: string): Promise<void> => {
    const installed = getInstalledCompatibleAgents(catalogEntries, provider.kind)
    if (!installed.some((entry) => entry.id === agentId)) return
    const currentAgent = (provider.effectiveAgentId ?? provider.agentId ?? '').trim()
    if (agentId === currentAgent) return
    setAgentBusyId(provider.id)
    // Optimistic update; a refused save restores the previous body cleanly.
    setProviders((current) =>
      current.map((item) =>
        item.id === provider.id ? { ...item, agentId, effectiveAgentId: agentId } : item
      )
    )
    let outcome: Awaited<ReturnType<typeof saveApiProvider>>
    try {
      outcome = await saveApiProvider({
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        models: provider.models,
        defaultModel: provider.defaultModel ?? null,
        agentId,
        // Omitted keeps the stored key.
        apiKey: undefined
      })
    } catch (error) {
      outcome = { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    setAgentBusyId(null)
    if (!outcome.ok) {
      setProviders((current) => current.map((item) => (item.id === provider.id ? provider : item)))
      toast.error(`Could not change the agent for ${provider.name}`, {
        description: outcome.message
      })
      return
    }
    const saved = outcome.data
    setProviders((current) =>
      current.map((item) =>
        item.id === provider.id
          ? { ...item, ...(saved ?? {}), agentId, effectiveAgentId: agentId }
          : item
      )
    )
    toast.success(`${provider.name} now runs on ${providerAgentLabel(agentId)}`)
  }

  const failed = !loading && loadError !== null && providers.length === 0
  const isEmpty = !loading && !failed && providers.length === 0
  const addButton = !failed && (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-testid="add-api-account-button"
      onClick={() => setEditor(EMPTY_DRAFT)}
    >
      <Plus />
      Add API account
    </Button>
  )

  return (
    <div className="contents">
      {loading && (
        <section
          data-testid="api-accounts-settings"
          aria-label="API accounts"
          className={SETTINGS_SPLIT_GROUP_CLASS}
        >
          <div className="@[52rem]/settings:pt-0.5" />
          <div className="flex min-w-0 flex-col gap-2.5">
            <ProviderCardSkeleton rows={1} label="Loading API accounts…" />
          </div>
        </section>
      )}

      {failed && (
        <section
          data-testid="api-accounts-settings"
          aria-label="API accounts"
          className={SETTINGS_SPLIT_GROUP_CLASS}
        >
          <div className="@[52rem]/settings:pt-0.5" />
          <div className="flex min-w-0 flex-col gap-2.5">
            <ProviderErrorCard
              title="API accounts are not available right now"
              description="Could not load saved API accounts. Existing chats keep running."
              onRetry={() => {
                setLoading(true)
                void refresh()
              }}
            />
          </div>
        </section>
      )}

      {isEmpty && (
        <section
          data-testid="api-accounts-settings"
          data-empty="true"
          aria-label="API accounts"
          className={SETTINGS_SPLIT_GROUP_CLASS}
        >
          <div
            data-slot="api-accounts-left-column"
            className="flex min-w-0 flex-col items-start gap-2.5 @[52rem]/settings:pt-0.5"
          >
            <div data-slot="provider-group-row-4" className="flex min-w-0 flex-nowrap items-center">
              {addButton}
            </div>
          </div>
          <div className="hidden @[52rem]/settings:block" />
        </section>
      )}

      {!loading && !failed && providers.length > 0 && (
        <section
          aria-labelledby={titleId}
          data-testid="api-accounts-settings"
          className={SETTINGS_SPLIT_GROUP_CLASS}
        >
          {/* Shared left column aligned identically with OAuth ProviderGroup */}
          <div
            data-slot="api-accounts-left-column"
            className="flex min-w-0 flex-col gap-2.5 @[52rem]/settings:pt-0.5"
          >
            {/* Row 1: identity & count */}
            <div
              data-slot="provider-group-row-1"
              className="flex min-w-0 flex-nowrap items-center gap-2"
            >
              {iconSvg && (
                <span
                  aria-hidden="true"
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-foreground/[0.04] text-foreground/90 ring-1 ring-inset ring-foreground/[0.08] [&_svg]:size-3.5"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: bundled icon SVG sanitized via sanitizeInlineAgentSvg (DOMPurify)
                  dangerouslySetInnerHTML={{ __html: iconSvg }}
                />
              )}
              <h3
                id={titleId}
                title="API accounts"
                className="min-w-0 truncate whitespace-nowrap text-sm font-medium leading-5 tracking-[-0.01em] text-foreground"
              >
                API accounts
              </h3>
              <span className="ml-auto shrink-0 whitespace-nowrap text-xs tabular-nums leading-4 text-muted-foreground">
                {providers.length === 1 ? '1 account' : `${providers.length} accounts`}
              </span>
            </div>

            {/* Row 2: left-column interactive agent pairing (no duplicate API pill) */}
            {providers.length === 1 ? (
              <div
                data-slot="provider-group-row-2"
                className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden"
              >
                <LeftColumnAgentPicker
                  provider={providers[0]}
                  catalogEntries={catalogEntries}
                  catalogChecking={catalogChecking}
                  disabled={agentBusyId === providers[0].id}
                  saving={agentBusyId === providers[0].id}
                  onChange={(agentId) => void changeAgent(providers[0], agentId)}
                  onOpenAgents={openAgentsSettings}
                />
              </div>
            ) : (
              <div
                data-testid="api-accounts-left-agent-list"
                className="flex min-w-0 flex-col gap-1.5"
              >
                {providers.map((provider) => (
                  <div
                    key={provider.id}
                    className="flex min-w-0 items-center justify-between gap-2"
                  >
                    <span
                      title={provider.name}
                      className="min-w-0 truncate text-xs leading-4 text-muted-foreground"
                    >
                      {provider.name}
                    </span>
                    <LeftColumnAgentPicker
                      provider={provider}
                      catalogEntries={catalogEntries}
                      catalogChecking={catalogChecking}
                      disabled={agentBusyId === provider.id}
                      saving={agentBusyId === provider.id}
                      compact
                      onChange={(agentId) => void changeAgent(provider, agentId)}
                      onOpenAgents={openAgentsSettings}
                    />
                  </div>
                ))}
              </div>
            )}

            {/* Primary action */}
            <div
              data-slot="provider-group-row-action"
              className="flex min-w-0 flex-nowrap items-center gap-2 pt-0.5"
            >
              {addButton}
            </div>
          </div>

          {/* Right column: clean API account cards with footer usage refresh */}
          <div className="flex min-w-0 flex-col gap-2.5">
            <ProviderAccountsCard
              lastChecked={lastQuotaCheckedAt}
              refreshing={refreshingQuota}
              onRefresh={() => void refreshAccounts(providers, { probeHealth: true })}
              refreshLabel="Refresh API accounts usage"
            >
              {providers.map((provider) => (
                <ApiAccountRow
                  key={provider.id}
                  provider={provider}
                  agentSaving={agentBusyId === provider.id}
                  verdict={verdicts[provider.id]}
                  quota={quotas[provider.id]}
                  onEdit={() => setEditor(draftOf(provider))}
                  onRequestDelete={() => setRemoving(provider)}
                />
              ))}
            </ProviderAccountsCard>
          </div>
        </section>
      )}

      {editor && (
        <ProviderDialog
          key={editor.id ?? 'add'}
          draft={editor}
          catalogEntries={catalogEntries}
          catalogChecking={catalogChecking}
          language={language}
          onSave={save}
          onClose={() => setEditor(null)}
          onOpenAgents={openAgentsSettings}
        />
      )}

      <ConfirmDialog
        isOpen={removing !== null}
        title={removing ? `Delete ${removing.name}?` : 'Delete API account?'}
        message="Trellis removes this API account and its saved key from this host. Its chat history stays."
        confirmLabel="Delete"
        variant="danger"
        isLoading={removeBusy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
      />
    </div>
  )
}

/** Interactive installed compatible agent selector placed in the left column. */
function LeftColumnAgentPicker({
  provider,
  catalogEntries,
  catalogChecking,
  disabled,
  saving,
  compact = false,
  onChange,
  onOpenAgents
}: {
  provider: ApiProviderView
  catalogEntries: readonly SupportedAcpAgentEntry[]
  catalogChecking: boolean
  disabled: boolean
  saving: boolean
  compact?: boolean
  onChange: (agentId: string) => void
  onOpenAgents: () => void
}): React.JSX.Element {
  const installedAgents = useMemo(
    () => getInstalledCompatibleAgents(catalogEntries, provider.kind),
    [catalogEntries, provider.kind]
  )
  const value = (provider.effectiveAgentId ?? provider.agentId ?? '').trim()

  if (catalogChecking && installedAgents.length === 0) {
    return (
      <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-muted/80 px-1.5 text-xs leading-4 text-muted-foreground">
        <Spinner size={11} decorative />
        <span>Checking…</span>
      </span>
    )
  }

  if (installedAgents.length === 0) {
    return (
      <button
        type="button"
        onClick={onOpenAgents}
        data-testid={`api-provider-no-agent-${provider.id}`}
        className="inline-flex h-6 min-w-0 shrink items-center gap-1 rounded-md bg-warning/10 px-1.5 text-xs leading-4 text-warning ring-1 ring-inset ring-warning/25 transition-colors duration-150 ease-out hover:bg-warning/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <AlertCircle size={11} aria-hidden="true" className="shrink-0" />
        <span className="truncate">No compatible agent</span>
        <ExternalLink size={10} aria-hidden="true" className="shrink-0 opacity-80" />
      </button>
    )
  }

  const hasCurrent = installedAgents.some((entry) => entry.id === value)

  return (
    <span
      className={cn(
        'inline-flex h-6 min-w-0 items-center gap-1 rounded-md bg-muted/80 px-1.5 text-xs leading-4 text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
        compact ? 'shrink-0' : 'shrink'
      )}
    >
      {saving && <Spinner size={11} decorative />}
      {!compact && <span className="shrink-0 text-muted-foreground">Agent:</span>}
      <Select value={hasCurrent ? value : undefined} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          aria-label={`Agent for ${provider.name}`}
          className="h-auto w-auto min-w-0 gap-1 rounded-none border-0 bg-transparent p-0 text-xs font-medium leading-4 text-foreground shadow-none focus-visible:ring-0 disabled:opacity-60"
        >
          <SelectValue placeholder="Choose agent" />
        </SelectTrigger>
        <SelectContent>
          {installedAgents.map((entry) => (
            <SelectItem key={entry.id} value={entry.id}>
              {providerAgentOptionLabel(entry.id)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </span>
  )
}

/** Row action menu (⋯) matching OAuth accounts: Edit + danger Delete. */
function ApiAccountActionsMenu({
  accountName,
  disabled,
  onEdit,
  onDelete
}: {
  accountName: string
  disabled: boolean
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={`Actions for ${accountName}`}
          disabled={disabled}
          className="text-muted-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
        >
          <MoreHorizontal size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={onDelete}
          className="text-destructive focus:bg-destructive/10 focus:text-destructive"
        >
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** One saved API account rendered with the shared ProviderAccountRow chrome. */
function ApiAccountRow({
  provider,
  agentSaving,
  verdict,
  quota,
  onEdit,
  onRequestDelete
}: {
  provider: ApiProviderView
  agentSaving: boolean
  verdict?: HealthVerdict
  quota?: ApiProviderQuota
  onEdit: () => void
  onRequestDelete: () => void
}): React.JSX.Element {
  const busy = agentSaving
  const modelCount = provider.models.length
  const modelCountLabel = modelCount === 1 ? '1 model' : `${modelCount} models`
  const meta = `${provider.hasApiKey ? 'Key saved' : 'No key'} · ${PROVIDER_KIND_LABEL[provider.kind]}`

  return (
    <ProviderAccountRow
      testId={`api-provider-${provider.id}`}
      accountName={provider.name}
      isDefault={false}
      tone={provider.hasApiKey ? 'ok' : 'signed-out'}
      badges={
        <span className="shrink-0 whitespace-nowrap rounded-md bg-foreground/[0.05] px-1.5 py-0.5 text-xs font-medium leading-4 text-secondary-foreground ring-1 ring-inset ring-border/75">
          API
        </span>
      }
      meta={meta}
      body={
        <div className="flex min-w-0 flex-col gap-1">
          <span
            title={provider.baseUrl}
            className="min-w-0 truncate font-mono text-xs leading-4 text-secondary-foreground"
          >
            {provider.baseUrl}
          </span>
          {modelCount > 0 && (
            <div className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
              <span className="shrink-0 tabular-nums">{modelCountLabel}</span>
              {provider.defaultModel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    title={provider.defaultModel}
                    className="min-w-0 truncate rounded bg-muted/80 px-1.5 py-0.5 font-mono text-xs leading-none text-secondary-foreground"
                  >
                    {provider.defaultModel}
                  </span>
                </>
              )}
            </div>
          )}
          <ApiProviderQuotaView quota={quota} />
          {verdict && (
            <div
              role="status"
              className={cn(
                'mt-1 flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs leading-4',
                verdict.ok
                  ? 'border-success/25 bg-success/10 text-success'
                  : 'border-destructive/25 bg-destructive/10 text-destructive'
              )}
            >
              {verdict.ok ? (
                <Check size={12} aria-hidden="true" className="shrink-0" />
              ) : (
                <AlertCircle size={12} aria-hidden="true" className="shrink-0" />
              )}
              <span className="min-w-0 break-words">{verdict.message}</span>
            </div>
          )}
        </div>
      }
      menu={
        <ApiAccountActionsMenu
          accountName={provider.name}
          disabled={busy}
          onEdit={onEdit}
          onDelete={onRequestDelete}
        />
      }
    />
  )
}

/** Slimmed add/edit dialog: endpoint, protocol + installed compatible agent, key, and live health check. */
function ProviderDialog({
  draft,
  catalogEntries,
  catalogChecking,
  language,
  onSave,
  onClose,
  onOpenAgents
}: {
  draft: ProviderDraft
  catalogEntries: readonly SupportedAcpAgentEntry[]
  catalogChecking: boolean
  language: AppLanguage
  onSave: (draft: ProviderDraft) => Promise<boolean>
  onClose: () => void
  onOpenAgents: () => void
}): React.JSX.Element {
  const fieldId = useId()
  const [form, setForm] = useState<ProviderDraft>(() => ({
    ...draft,
    agentId: pickInstalledAgentId(
      getInstalledCompatibleAgents(catalogEntries, draft.kind),
      draft.agentId
    )
  }))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [testingHealth, setTestingHealth] = useState(false)
  const [healthVerdict, setHealthVerdict] = useState<HealthVerdict | null>(null)
  /** True once the user picks a protocol by hand; auto-detect only overrides it on failure. */
  const [kindManual, setKindManual] = useState(false)
  const [autoDetectedKind, setAutoDetectedKind] = useState<ApiProviderKind | null>(null)

  const installedAgents = useMemo(
    () => getInstalledCompatibleAgents(catalogEntries, form.kind),
    [catalogEntries, form.kind]
  )
  const checkingAgents = catalogChecking && catalogEntries.length === 0
  const detectedKindLabel = (kind: ApiProviderKind): string =>
    language === 'zh-CN'
      ? kind === 'anthropic'
        ? 'Anthropic'
        : 'OpenAI 兼容'
      : PROVIDER_KIND_LABEL[kind]

  // Keep the selected agent aligned with the live installed catalog as it resolves.
  useEffect(() => {
    if (checkingAgents) return
    setForm((current) => {
      const nextAgent = pickInstalledAgentId(installedAgents, current.agentId || draft.agentId)
      return nextAgent === current.agentId ? current : { ...current, agentId: nextAgent }
    })
  }, [checkingAgents, installedAgents, draft.agentId])

  const originChanged =
    Boolean(form.id) &&
    Boolean(form.hasApiKey) &&
    Boolean(baseUrlOrigin(form.baseUrl)) &&
    Boolean(baseUrlOrigin(draft.baseUrl)) &&
    !sameBaseUrlOrigin(form.baseUrl, draft.baseUrl)
  const requiresFreshKey = originChanged && !form.clearKey && !form.apiKey.trim()
  const freshKeyMessage =
    language === 'zh-CN'
      ? 'Base URL 已切换到另一个来源地址，已保存的密钥不会跨源发送。请为新的地址重新输入 API 密钥。'
      : 'The Base URL now points to a different origin. The saved key is never sent cross-origin — enter the API key again for this address.'

  const update = (patch: Partial<ProviderDraft>, resetHealth = false): void => {
    setForm((current) => ({ ...current, ...patch }))
    setErrors({})
    if (resetHealth) {
      setHealthVerdict(null)
      setAutoDetectedKind(null)
    }
  }

  /** Switching protocol keeps a still-installed compatible body or picks the first installed one. */
  const changeKind = (kind: ApiProviderKind): void => {
    const nextInstalled = getInstalledCompatibleAgents(catalogEntries, kind)
    setForm((current) => ({
      ...current,
      kind,
      agentId: pickInstalledAgentId(nextInstalled, current.agentId)
    }))
    setKindManual(true)
    setAutoDetectedKind(null)
    setErrors({})
    setHealthVerdict(null)
  }

  const canProbe = (): boolean => {
    const typedKey = form.apiKey.trim()
    const canUseStoredKey = Boolean(form.id) && form.hasApiKey && !form.clearKey && !originChanged
    return Boolean(typedKey) || canUseStoredKey
  }

  /**
   * Run the health probe with protocol auto-detection. A manually chosen
   * protocol is tried first; if it fails, the host's auto-detect finds the
   * other dialect. On success the form switches to the detected protocol and
   * adopts its model list.
   */
  const probeHealth = async (): Promise<{
    outcome: ApiProviderOutcome<ApiProviderHealth>
    detectedKind?: ApiProviderKind
    models?: string[]
  }> => {
    const baseUrl = form.baseUrl.trim()
    const typedKey = form.apiKey.trim()
    // A changed origin never borrows the stored key: without a fresh key the
    // dialog must not carry the old providerId to the new address at all.
    const canAttachProviderId = Boolean(form.id) && !form.clearKey && !(originChanged && !typedKey)
    const shared = {
      baseUrl,
      ...(typedKey ? { apiKey: typedKey } : {}),
      ...(canAttachProviderId ? { providerId: form.id } : {})
    }
    let outcome: ApiProviderOutcome<ApiProviderHealth>
    if (kindManual) {
      outcome = await checkApiProviderHealth({ ...shared, kind: form.kind })
      if (!(outcome.ok && outcome.data?.ok)) {
        const auto = await checkApiProviderHealth({ ...shared, autoDetect: true })
        if (auto.ok && auto.data?.ok) outcome = auto
      }
    } else {
      outcome = await checkApiProviderHealth({ ...shared, autoDetect: true })
    }
    const data = outcome.ok && outcome.data?.ok ? outcome.data : undefined
    const detectedKind = data?.detectedKind
    const models = data?.models?.length ? data.models : undefined
    if (detectedKind) {
      const switched = detectedKind !== form.kind
      setAutoDetectedKind(!kindManual || switched ? detectedKind : null)
      const detected = detectedKind
      const nextInstalled = getInstalledCompatibleAgents(catalogEntries, detected)
      setForm((current) => {
        const switching = current.kind !== detected
        const adoptingModels = Boolean(models && current.models?.length !== models.length)
        if (!switching && !adoptingModels) return current
        return {
          ...current,
          ...(switching
            ? { kind: detected, agentId: pickInstalledAgentId(nextInstalled, current.agentId) }
            : {}),
          ...(models
            ? { models, defaultModel: reconcileDefaultModel(models, current.defaultModel) }
            : {})
        }
      })
    }
    return { outcome, detectedKind, models }
  }

  const submit = async (): Promise<void> => {
    const found = draftErrors(form)
    if (requiresFreshKey) found.apiKey = freshKeyMessage
    setErrors(found)
    if (Object.keys(found).length > 0) return
    setSaving(true)
    let draftToSave = form
    if (canProbe()) {
      const probed = await probeHealth()
      if (probed.detectedKind && probed.detectedKind !== draftToSave.kind) {
        const nextInstalled = getInstalledCompatibleAgents(catalogEntries, probed.detectedKind)
        draftToSave = {
          ...draftToSave,
          kind: probed.detectedKind,
          agentId: pickInstalledAgentId(nextInstalled, draftToSave.agentId),
          ...(probed.models
            ? {
                models: probed.models,
                defaultModel: reconcileDefaultModel(probed.models, draftToSave.defaultModel)
              }
            : {})
        }
      } else if (probed.models && !draftToSave.models?.length) {
        draftToSave = {
          ...draftToSave,
          models: probed.models,
          defaultModel: reconcileDefaultModel(probed.models, draftToSave.defaultModel)
        }
      } else if (probed.models) {
        draftToSave = {
          ...draftToSave,
          models: probed.models,
          defaultModel: reconcileDefaultModel(probed.models, draftToSave.defaultModel)
        }
      }
    }
    const saved = await onSave(draftToSave)
    setSaving(false)
    if (saved) onClose()
  }

  const testHealth = async (): Promise<void> => {
    const baseUrl = form.baseUrl.trim()
    if (!/^https?:\/\/.+/.test(baseUrl)) {
      setErrors((current) => ({
        ...current,
        baseUrl: 'The base URL must start with http:// or https://.'
      }))
      setHealthVerdict({
        ok: false,
        message:
          language === 'zh-CN'
            ? '请先填写以 http:// 或 https:// 开头的 Base URL。'
            : 'The base URL must start with http:// or https://.'
      })
      return
    }
    if (requiresFreshKey) {
      setErrors((current) => ({ ...current, apiKey: freshKeyMessage }))
      setHealthVerdict({ ok: false, message: freshKeyMessage })
      return
    }
    if (!canProbe()) {
      setHealthVerdict({
        ok: false,
        message:
          language === 'zh-CN'
            ? '请先填写 API 密钥再测试连接。'
            : 'Enter an API key first to test the connection.'
      })
      return
    }
    setTestingHealth(true)
    const { outcome } = await probeHealth()
    setTestingHealth(false)
    setHealthVerdict(formatHealthVerdict(outcome, language))
  }

  const errorText = (key: string): React.JSX.Element | null =>
    errors[key] ? (
      <p id={`${fieldId}-${key}-error`} className="text-xs text-destructive">
        {errors[key]}
      </p>
    ) : null

  const supportedNames = protocolCompatibleNames(form.kind, language)

  return (
    <Dialog open onOpenChange={(next) => !next && !saving && onClose()}>
      <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto overscroll-contain">
        <DialogHeader>
          <DialogTitle>{draft.id ? 'Edit API account' : 'New API account'}</DialogTitle>
          <DialogDescription>
            Save an API endpoint, verify connectivity, and pair it with an installed coding agent.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-name`} className="text-xs">
              Name
            </Label>
            <Input
              id={`${fieldId}-name`}
              value={form.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="e.g. Work relay"
              aria-invalid={Boolean(errors.name)}
              className="h-9"
            />
            {errorText('name')}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-kind`} className="text-xs">
                API
              </Label>
              <Select
                value={form.kind}
                onValueChange={(value) => changeKind(value as ApiProviderKind)}
              >
                <SelectTrigger id={`${fieldId}-kind`} className="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="openai-compatible">OpenAI-compatible</SelectItem>
                  <SelectItem value="anthropic">Anthropic</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-agent`} className="text-xs">
                Coding agent
              </Label>
              {checkingAgents ? (
                <div className="flex h-9 items-center gap-2 rounded-lg border border-field-border bg-card px-3 text-xs text-muted-foreground">
                  <Spinner size={12} decorative />
                  <span>Checking installed agents…</span>
                </div>
              ) : installedAgents.length > 0 ? (
                <Select value={form.agentId} onValueChange={(value) => update({ agentId: value })}>
                  <SelectTrigger id={`${fieldId}-agent`} className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {installedAgents.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {providerAgentOptionLabel(entry.id)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div
                  data-testid="api-dialog-no-compatible-agents"
                  className="flex h-9 items-center justify-between gap-2 rounded-lg border border-border bg-muted/45 px-2.5 text-xs text-muted-foreground"
                >
                  <span className="truncate">No compatible agent</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={onOpenAgents}
                    className="shrink-0"
                  >
                    Go to Agents
                  </Button>
                </div>
              )}
            </div>
          </div>

          {autoDetectedKind && (
            <p
              data-testid="api-auto-detected-notice"
              className="-mt-2 text-xs leading-relaxed text-muted-foreground"
            >
              {language === 'zh-CN'
                ? `已自动识别为 ${detectedKindLabel(autoDetectedKind)}`
                : `Automatically detected ${detectedKindLabel(autoDetectedKind)}.`}
            </p>
          )}

          {!checkingAgents && installedAgents.length === 0 ? (
            <div className="-mt-1.5 flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
              <AlertCircle size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1">
                {language === 'zh-CN'
                  ? `当前协议尚未安装兼容智能体（支持 ${supportedNames}）。请先前往「设置 → 智能体」安装后再搭配使用。`
                  : `No installed agent supports ${PROVIDER_KIND_LABEL[form.kind]} yet (compatible: ${supportedNames}). Install one in Settings → Agents.`}
              </div>
            </div>
          ) : (
            <p className="-mt-2 text-xs leading-relaxed text-muted-foreground">
              Only locally installed agents compatible with this API protocol are listed.
            </p>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-url`} className="text-xs">
              Base URL
            </Label>
            <Input
              id={`${fieldId}-url`}
              value={form.baseUrl}
              onChange={(event) => update({ baseUrl: event.target.value }, true)}
              placeholder="https://api.example.com/v1"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="h-9 font-mono text-xs"
              aria-invalid={Boolean(errors.baseUrl)}
            />
            {errorText('baseUrl')}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-key`} className="text-xs">
              API key{' '}
              <span className="font-normal text-muted-foreground">
                {form.hasApiKey
                  ? originChanged
                    ? '(required for the new origin)'
                    : '(saved; leave empty to keep it)'
                  : '(optional here)'}
              </span>
            </Label>
            <Input
              id={`${fieldId}-key`}
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={form.clearKey ? '' : form.apiKey}
              onChange={(event) => update({ apiKey: event.target.value, clearKey: false }, true)}
              disabled={form.clearKey}
              placeholder={form.hasApiKey && !originChanged ? 'Unchanged' : 'sk-…'}
              className="h-9 font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              Stored in this host&apos;s vault, never shown again. Leaving the field empty keeps a
              saved key.
            </p>
            {requiresFreshKey && (
              <p
                role="alert"
                data-testid="api-origin-key-required"
                className="flex items-start gap-1.5 text-xs leading-relaxed text-warning"
              >
                <AlertCircle size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
                <span>{freshKeyMessage}</span>
              </p>
            )}
            {errorText('apiKey')}
            {form.hasApiKey && (
              <Button
                type="button"
                size="xs"
                variant={form.clearKey ? 'destructive' : 'ghost'}
                aria-pressed={form.clearKey}
                onClick={() => update({ clearKey: !form.clearKey, apiKey: '' }, true)}
              >
                {form.clearKey ? 'Key will be removed' : 'Remove saved key'}
              </Button>
            )}
          </div>

          <div className="space-y-2 border-t-[0.5px] border-border pt-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                Verify the endpoint and API key before saving.
              </span>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={testingHealth || saving}
                onClick={() => void testHealth()}
              >
                {testingHealth ? (
                  <>
                    <Spinner size={12} decorative />
                    Testing…
                  </>
                ) : (
                  <>
                    <RefreshCw size={12} />
                    Test connection
                  </>
                )}
              </Button>
            </div>
            {healthVerdict && (
              <div
                role="status"
                data-testid="api-health-verdict"
                className={cn(
                  'flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed',
                  healthVerdict.ok
                    ? 'border-success/25 bg-success/10 text-success'
                    : 'border-destructive/25 bg-destructive/10 text-destructive'
                )}
              >
                {healthVerdict.ok ? (
                  <Check size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
                ) : (
                  <AlertCircle size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
                )}
                <span className="min-w-0 flex-1 break-words tabular-nums">
                  {healthVerdict.message}
                </span>
              </div>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" size="sm" onClick={() => void submit()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
