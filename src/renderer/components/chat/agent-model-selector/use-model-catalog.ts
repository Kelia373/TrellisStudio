import type { PersistedModelCatalog } from '@shared/types/persistence.types'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import type { PrepareChatError } from '@/lib/agents/acp-spawn-errors'
import { useApiProvidersRevision } from '@/lib/api-provider-events'
import { logFrontendError } from '@/lib/log-api'
import { QUICK_CHAT_AGENT_CWD } from '@/stores/acp-reuse-keys'
import { useAcpStore } from '@/stores/acp-store'
import { prepareChatKey } from '@/stores/acp-store/helpers'
import { readModelCatalog } from '@/stores/acp-store/model-catalog'
import { useQuotaStore } from '@/stores/quota-store'
import {
  baseAgentConfigId,
  catalogFromPersisted,
  catalogFromSessionState,
  type ModelCatalog,
  resolveAgentCatalog
} from './selector-model'

/**
 * Saved model lists, read on demand. `undefined` = not read yet; `null` = read,
 * nothing saved.
 */
const usePersistedCatalogs = create<{ byConfig: Record<string, PersistedModelCatalog | null> }>(
  () => ({ byConfig: {} })
)
const reading = new Set<string>()

/** Read a config's saved model list once per app run. */
export function loadPersistedCatalog(configId: string): void {
  if (configId in usePersistedCatalogs.getState().byConfig || reading.has(configId)) return
  reading.add(configId)
  void readModelCatalog(configId)
    .then((catalog) => {
      usePersistedCatalogs.setState((s) => ({ byConfig: { ...s.byConfig, [configId]: catalog } }))
    })
    .finally(() => reading.delete(configId))
}

/** Forget one config's in-memory saved catalog so the next load re-reads it. */
export function resetPersistedCatalog(configId: string): void {
  reading.delete(configId)
  usePersistedCatalogs.setState((s) => {
    if (!(configId in s.byConfig)) return s
    const byConfig = { ...s.byConfig }
    delete byConfig[configId]
    return { byConfig }
  })
}

/** Test seam: forget the saved lists read so far. */
export function resetPersistedCatalogsForTests(): void {
  usePersistedCatalogs.setState({ byConfig: {} })
  reading.clear()
}

/**
 * In-memory model state for configs other than the chat's own agent: the
 * prepared (warm) session for this cwd first, then the options cache. Returns
 * a flat tuple per config so `useShallow` keeps the result stable.
 */
function useMemoryState(
  cwd: string,
  configIds: readonly string[]
): Array<{
  models: Parameters<typeof catalogFromSessionState>[0]
  configOptions: Parameters<typeof catalogFromSessionState>[1]
}> {
  const flat = useAcpStore(
    useShallow((s) => {
      const out: unknown[] = []
      for (const configId of configIds) {
        const preparedId = cwd
          ? s.preparedSessions?.[prepareChatKey(configId, cwd, undefined)]
          : null
        const prepared = preparedId ? s.sessions?.[preparedId] : null
        const cache = s.agentOptionsCache?.[configId]
        out.push(
          prepared?.models ?? cache?.models ?? null,
          prepared?.configOptions ?? cache?.configOptions ?? null
        )
      }
      return out
    })
  )
  return useMemo(
    () =>
      configIds.map((_, i) => ({
        models: flat[i * 2] as Parameters<typeof catalogFromSessionState>[0],
        configOptions: flat[i * 2 + 1] as Parameters<typeof catalogFromSessionState>[1]
      })),
    [configIds, flat]
  )
}

/**
 * Model lists for several other agents, from memory or the saved lists only.
 * Never starts an agent (search uses this). Every list goes through the same
 * OpenCode provider projection as the current agent's list, so another tab or
 * a search result never falls back to stale unchecked built-in models.
 */
export function useKnownCatalogs(
  cwd: string,
  configIds: readonly string[]
): Array<ModelCatalog | null> {
  const memory = useMemoryState(cwd, configIds)
  const saved = usePersistedCatalogs(useShallow((s) => configIds.map((id) => s.byConfig[id])))
  const agentConfigs = useAcpStore((s) => s.agentConfigs)
  const apiProviders = useQuotaStore((s) => s.api.providers)
  return useMemo(
    () =>
      configIds.map((configId, i) => {
        const cached =
          catalogFromSessionState(memory[i].models, memory[i].configOptions) ??
          catalogFromPersisted(saved[i])
        const config =
          agentConfigs?.find((candidate) => candidate.id === baseAgentConfigId(configId)) ?? null
        return resolveAgentCatalog(cached, config, apiProviders)
      }),
    [configIds, memory, saved, agentConfigs, apiProviders]
  )
}

/** How long a tab stays open before its agent is started to read its models. */
export const AUTO_LOAD_SETTLE_MS = 300

/**
 * One temporary model-catalog probe at a time across the app. A probe is a
 * throwaway prepared session whose only job is to make the agent advertise its
 * model list; starting a newer one releases the previous probe so a burst of
 * tab/agent switches cannot accumulate warm processes beyond budget.
 */
let activeCatalogProbeKey: string | null = null

function storeHasActiveProbe(key: string): boolean {
  const state = useAcpStore.getState() as {
    preparedSessions?: Record<string, string>
    preparingChatKeys?: Record<string, boolean>
    prepareChatErrors?: Record<string, unknown>
  }
  return Boolean(
    state.preparedSessions?.[key] ||
      state.preparingChatKeys?.[key] ||
      key in (state.prepareChatErrors ?? {})
  )
}

function releaseCatalogProbe(key: string): void {
  const store = useAcpStore.getState() as {
    cancelPreparedChat?: (key: string) => void
  }
  if (typeof store.cancelPreparedChat === 'function' && storeHasActiveProbe(key)) {
    store.cancelPreparedChat(key)
  }
  if (activeCatalogProbeKey === key) activeCatalogProbeKey = null
}

/** Test seam: forget the active catalog probe between tests. */
export function resetModelCatalogProbesForTests(): void {
  activeCatalogProbeKey = null
}

/**
 * The model list for one other agent's tab. Uses memory, then the saved list.
 * When neither has a list and `autoLoad` is set, starts that agent silently
 * (`prepareChat`, the same warm prepare that arming a switch runs) once, after
 * the tab has stayed open for `AUTO_LOAD_SETTLE_MS`.
 */
export function useOtherAgentCatalog(
  workspace: { cwd: string; projectId: string; quick?: boolean },
  configId: string | null,
  autoLoad: boolean
): {
  catalog: ModelCatalog | null
  loading: boolean
  error: PrepareChatError | null
  retry: () => void
} {
  const providersRevision = useApiProvidersRevision()
  const ids = useMemo(() => (configId ? [configId] : []), [configId])
  const { projectId, quick } = workspace
  const cwd = quick ? QUICK_CHAT_AGENT_CWD : workspace.cwd
  const [known] = useKnownCatalogs(cwd, ids)
  const savedRead = usePersistedCatalogs((s) => (configId ? configId in s.byConfig : false))
  const key = configId && cwd ? prepareChatKey(configId, cwd, undefined) : null
  const loading = useAcpStore((s) => Boolean(key && s.preparingChatKeys?.[key]))
  const error = useAcpStore((s) => (key ? (s.prepareChatErrors?.[key] ?? null) : null))
  const probeReady = useAcpStore((s) => Boolean(key && s.preparedSessions?.[key]))
  const requested = useRef(new Set<string>())
  const ownedProbe = useRef<string | null>(null)

  const prepare = useCallback(() => {
    if (!configId || !cwd || !key) return
    const store = useAcpStore.getState()
    const hadExistingSlot = Boolean(store.preparedSessions?.[key] || store.preparingChatKeys?.[key])
    if (activeCatalogProbeKey && activeCatalogProbeKey !== key) {
      releaseCatalogProbe(activeCatalogProbeKey)
    }
    const previousOwned = ownedProbe.current
    if (previousOwned && previousOwned !== key) releaseCatalogProbe(previousOwned)
    ownedProbe.current = hadExistingSlot ? null : key
    if (!hadExistingSlot) activeCatalogProbeKey = key
    void logFrontendError({
      level: 'info',
      source: 'composer.selector.loadModels',
      message: `Starting ${configId} silently in ${cwd} to read its models`
    })
    store.prepareChat(configId, cwd, undefined, quick ? '' : projectId, {
      silent: true,
      quick
    })
  }, [configId, cwd, key, projectId, quick])

  const releaseOwnedProbe = useCallback((expected?: string | null) => {
    const owned = ownedProbe.current
    if (!owned || (expected !== undefined && owned !== expected)) return
    ownedProbe.current = null
    releaseCatalogProbe(owned)
  }, [])

  // The probe published its models: release the temporary host session (the
  // options cache already holds the list) instead of leaving an empty warm
  // slot behind.
  useEffect(() => {
    if (!key || !probeReady || ownedProbe.current !== key) return
    releaseOwnedProbe(key)
  }, [key, probeReady, releaseOwnedProbe])

  // Leaving the tab / switching its agent before the probe landed releases the
  // temporary probe too.
  useEffect(() => {
    return () => {
      releaseOwnedProbe(key)
    }
  }, [key, releaseOwnedProbe])

  useEffect(() => {
    // Re-read the saved catalog when an API account changes its models.
    void providersRevision
    if (configId) loadPersistedCatalog(configId)
  }, [configId, providersRevision])

  // An API-account probe/save changed the model list: allow this tab to load a
  // fresh catalog (and start a fresh prepared agent) without a restart.
  useEffect(() => {
    void providersRevision
    if (configId) requested.current.delete(configId)
  }, [configId, providersRevision])

  // Start the agent only once its tab stays open: arrowing across the tabs
  // shows each one but must not spawn every agent passed over.
  useEffect(() => {
    if (!autoLoad || !configId || known || !savedRead || loading || error) return
    if (requested.current.has(configId)) return
    const timer = setTimeout(() => {
      requested.current.add(configId)
      prepare()
    }, AUTO_LOAD_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [autoLoad, configId, known, savedRead, loading, error, prepare])

  useEffect(() => {
    if (!error || !configId) return
    void logFrontendError({
      level: 'warn',
      source: 'composer.selector.loadModels',
      message: `Could not read models for ${configId}: ${error.label}: ${error.detail}`
    })
  }, [error, configId])

  // "Try again" is the user's new intent: drop the recorded failure first so a
  // definite host rejection (AD-5) — which silent seeds never retry — runs again.
  const retry = useCallback(() => {
    if (key) useAcpStore.getState().cancelPreparedChat(key)
    prepare()
  }, [key, prepare])

  return {
    catalog: known ?? null,
    loading: loading && !known,
    error: known ? null : error,
    retry
  }
}
