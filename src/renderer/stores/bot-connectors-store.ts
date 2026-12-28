/**
 * Shared live state for Bot connectors (connector ≠ MCP). Both the Bot
 * Settings → 连接器 page and the chat composer's bottom-right Connectors
 * button read this store, so toggling a connector immediately updates the
 * composer of the running Bot and switching Bots loads that Bot's own binding.
 *
 * Concurrency rules:
 * - a Bot's config must finish loading before any write is allowed, so a
 *   toggle can never save an empty fallback over the Bot's other bindings;
 * - saves for one Bot are serialized (queued), while different Bots stay
 *   independent;
 * - stale reads/status responses are discarded instead of overwriting newer
 *   results;
 * - failed initial reads leave the config absent and expose a retryable error.
 */

import { create } from 'zustand'
import {
  type BotConnectorsConfig,
  type ComposioStatus,
  type ConnectorStatus,
  deleteComposioKey as deleteComposioKeyApi,
  emptyBotConnectorsConfig,
  getComposioStatus,
  listConnectorStatuses,
  normalizeBotConnectorsConfig,
  readBotConnectors,
  saveBotConnectors,
  saveComposioKey as saveComposioKeyApi
} from '@/lib/bots-api'

export interface BotConnectorsSaveResult {
  ok: boolean
  config?: BotConnectorsConfig
  message?: string
}

export interface ComposioActionResult {
  ok: boolean
  status?: ComposioStatus
  message?: string
}

const EMPTY_COMPOSIO_STATUS: ComposioStatus = { configured: false, accounts: [] }

function patchComposioStatusRow(
  statuses: ConnectorStatus[] | null,
  composio: ComposioStatus
): ConnectorStatus[] | null {
  if (!statuses) return null
  return statuses.map((status) => {
    if (status.id !== 'composio') return status
    return {
      ...status,
      state: composio.configured ? 'connected' : 'not_connected',
      connected: composio.configured,
      available: true,
      detail: composio.configured ? '已加密托管 API Key' : null
    }
  })
}

// Request/save ordering lives outside React state so concurrent actions never
// lose their ordering when a render happens between awaits.
const configLoadSeq = new Map<string, number>()
const saveTokenBySlug = new Map<string, number>()
const saveChainsBySlug = new Map<string, Promise<unknown>>()
const confirmedConfigs = new Map<string, BotConnectorsConfig>()
let requestId = 0
let epoch = 0
let statusesSeq = 0
let composioSeq = 0

function clearTracking(): void {
  configLoadSeq.clear()
  saveTokenBySlug.clear()
  saveChainsBySlug.clear()
  confirmedConfigs.clear()
  ++epoch
  ++statusesSeq
  ++composioSeq
}

interface BotConnectorsState {
  /** Host probe results, or null before the first probe completes. */
  statuses: ConnectorStatus[] | null
  statusesLoading: boolean
  statusesError: string | null
  /** Persisted per-Bot binding, keyed by bot slug. Absent until a read succeeds. */
  configs: Record<string, BotConnectorsConfig>
  configLoading: Record<string, boolean>
  configErrors: Record<string, string | null>
  saving: Record<string, boolean>
  /** Host Composio key custody + connected accounts, shared with the composer. */
  composio: ComposioStatus | null
  composioLoading: boolean
  composioError: string | null

  refreshConnectors: () => Promise<void>
  loadStatuses: (refresh?: boolean) => Promise<ConnectorStatus[]>
  loadConfig: (slug: string, force?: boolean) => Promise<BotConnectorsConfig>
  saveConfig: (
    slug: string,
    config: BotConnectorsConfig | ((current: BotConnectorsConfig) => BotConnectorsConfig)
  ) => Promise<BotConnectorsSaveResult>
  loadComposioStatus: (force?: boolean) => Promise<ComposioStatus | null>
  saveComposioKey: (apiKey: string) => Promise<ComposioActionResult>
  deleteComposioKey: () => Promise<ComposioActionResult>
  reset: () => void
}

const INITIAL = {
  statuses: null as ConnectorStatus[] | null,
  statusesLoading: false,
  statusesError: null as string | null,
  configs: {} as Record<string, BotConnectorsConfig>,
  configLoading: {} as Record<string, boolean>,
  configErrors: {} as Record<string, string | null>,
  saving: {} as Record<string, boolean>,
  composio: null as ComposioStatus | null,
  composioLoading: false,
  composioError: null as string | null
}

export const useBotConnectorsStore = create<BotConnectorsState>((set, get) => ({
  ...INITIAL,

  refreshConnectors: async () => {
    const { loadStatuses, loadComposioStatus } = get()
    await Promise.all([loadStatuses(true), loadComposioStatus(true)])
  },

  loadStatuses: async (refresh = false) => {
    const seq = ++statusesSeq
    set({ statusesLoading: true, statusesError: null })
    const outcome = await listConnectorStatuses(refresh)
    if (seq !== statusesSeq) return get().statuses ?? []
    if (!outcome.ok) {
      set({ statusesLoading: false, statusesError: outcome.message ?? '无法读取连接器状态。' })
      return get().statuses ?? []
    }
    const verified = get().composio
    const statuses =
      (verified ? patchComposioStatusRow(outcome.data ?? [], verified) : outcome.data) ?? []
    set({ statuses, statusesLoading: false, statusesError: null })
    return statuses
  },

  loadConfig: async (slug, force = false) => {
    const existing = get().configs[slug]
    if (existing && (!force || get().saving[slug])) return existing
    const seq = ++requestId
    configLoadSeq.set(slug, seq)
    set((state) => ({
      configLoading: { ...state.configLoading, [slug]: true },
      configErrors: { ...state.configErrors, [slug]: null }
    }))
    const outcome = await readBotConnectors(slug)
    // A newer read or a save started while this read was in flight: drop the
    // stale response instead of overwriting the newer binding.
    if (configLoadSeq.get(slug) !== seq) {
      return get().configs[slug] ?? emptyBotConnectorsConfig()
    }
    if (!outcome.ok) {
      set((state) => ({
        configLoading: { ...state.configLoading, [slug]: false },
        configErrors: {
          ...state.configErrors,
          [slug]: outcome.message ?? '无法读取该 Bot 的连接器配置。'
        }
      }))
      return get().configs[slug] ?? emptyBotConnectorsConfig()
    }
    const config = normalizeBotConnectorsConfig(outcome.data)
    confirmedConfigs.set(slug, config)
    set((state) => ({
      configs: { ...state.configs, [slug]: config },
      configLoading: { ...state.configLoading, [slug]: false },
      configErrors: { ...state.configErrors, [slug]: null }
    }))
    return config
  },

  saveConfig: async (slug, config) => {
    // Writing before the read succeeds would save an empty fallback over the
    // Bot's other connector bindings.
    if (!get().configs[slug]) {
      const message = '连接器配置尚未读取完成，请稍后重试。'
      set((state) => ({
        configErrors: { ...state.configErrors, [slug]: message }
      }))
      return { ok: false, message }
    }
    const generation = epoch
    const token = ++requestId
    saveTokenBySlug.set(slug, token)
    // Invalidate an in-flight read for this Bot: it must not overwrite the
    // config the user just changed.
    configLoadSeq.set(slug, token)
    const previousConfig = confirmedConfigs.get(slug) ?? get().configs[slug]
    const apply = (current: BotConnectorsConfig): BotConnectorsConfig =>
      normalizeBotConnectorsConfig(typeof config === 'function' ? config(current) : config)
    const nextConfig = apply(get().configs[slug])
    set((state) => ({
      configs: { ...state.configs, [slug]: nextConfig },
      saving: { ...state.saving, [slug]: true },
      configLoading: { ...state.configLoading, [slug]: false },
      configErrors: { ...state.configErrors, [slug]: null }
    }))
    const run = async (): Promise<BotConnectorsSaveResult> => {
      if (generation !== epoch) return { ok: false }
      // Rebase queued edits on the last acknowledged binding, excluding any failed edit.
      const outcome = await saveBotConnectors(
        slug,
        apply(confirmedConfigs.get(slug) ?? previousConfig)
      )
      if (generation !== epoch) return { ok: false }
      if (!outcome.ok) {
        const message = outcome.message ?? '无法保存连接器配置。'
        if (saveTokenBySlug.get(slug) === token) {
          const rollback = confirmedConfigs.get(slug) ?? previousConfig
          set((state) => ({
            configs: { ...state.configs, [slug]: rollback },
            saving: { ...state.saving, [slug]: false },
            configErrors: { ...state.configErrors, [slug]: message }
          }))
        }
        return { ok: false, message }
      }
      const saved = normalizeBotConnectorsConfig(outcome.data)
      confirmedConfigs.set(slug, saved)
      if (saveTokenBySlug.get(slug) === token) {
        set((state) => ({
          configs: { ...state.configs, [slug]: saved },
          saving: { ...state.saving, [slug]: false },
          configErrors: { ...state.configErrors, [slug]: null }
        }))
      }
      return { ok: true, config: saved }
    }
    const prior = saveChainsBySlug.get(slug) ?? Promise.resolve()
    const queued = prior.catch(() => undefined).then(run)
    saveChainsBySlug.set(slug, queued)
    try {
      return await queued
    } finally {
      if (saveChainsBySlug.get(slug) === queued) saveChainsBySlug.delete(slug)
    }
  },

  loadComposioStatus: async (force = false) => {
    const existing = get().composio
    if (existing && !force) return existing
    const seq = ++composioSeq
    set({ composioLoading: true, composioError: null })
    const outcome = await getComposioStatus()
    if (seq !== composioSeq) return get().composio
    if (!outcome.ok) {
      set({
        composio: null,
        composioLoading: false,
        composioError: outcome.message ?? '无法读取 Composio 连接状态。'
      })
      return get().composio
    }
    const status = outcome.data ?? EMPTY_COMPOSIO_STATUS
    set((state) => ({
      composio: status,
      composioLoading: false,
      composioError: null,
      statuses: patchComposioStatusRow(state.statuses, status)
    }))
    return status
  },

  saveComposioKey: async (apiKey) => {
    const seq = ++composioSeq
    set({ composioLoading: true, composioError: null })
    const outcome = await saveComposioKeyApi(apiKey)
    if (seq !== composioSeq) return { ok: outcome.ok, message: outcome.message }
    if (!outcome.ok) {
      const message = outcome.message ?? '无法校验并保存 Composio API Key。'
      set({ composioLoading: false, composioError: message })
      return { ok: false, message }
    }
    const status = outcome.data ?? { configured: true, accounts: [] }
    set((state) => ({
      composio: status,
      composioLoading: false,
      composioError: null,
      statuses: patchComposioStatusRow(state.statuses, status)
    }))
    return { ok: true, status }
  },

  deleteComposioKey: async () => {
    const seq = ++composioSeq
    set({ composioLoading: true, composioError: null })
    const outcome = await deleteComposioKeyApi()
    if (seq !== composioSeq) return { ok: outcome.ok, message: outcome.message }
    if (!outcome.ok) {
      const message = outcome.message ?? '无法清除 Composio API Key。'
      set({ composioLoading: false, composioError: message })
      return { ok: false, message }
    }
    const status = outcome.data ?? EMPTY_COMPOSIO_STATUS
    set((state) => ({
      composio: status,
      composioLoading: false,
      composioError: null,
      statuses: patchComposioStatusRow(state.statuses, status)
    }))
    return { ok: true, status }
  },

  reset: () => {
    clearTracking()
    set({ ...INITIAL })
  }
}))

export function resetBotConnectorsStoreForTests(): void {
  clearTracking()
  useBotConnectorsStore.setState({ ...INITIAL })
}
