/**
 * Config slice — extracted from ../acp-store.ts (spec-04 PR B). Pure move, no logic changes.
 */

import { PersistenceKeys } from '@shared/types/persistence.types'
import type { StateCreator } from 'zustand'
import { flattenConfigOptionValues } from '@/components/chat/chat-input-bar-config'
import {
  loadAgentConfigs as loadAgentConfigsFromDisk,
  normalizeAgentConfigs,
  type StoredAgentConfig,
  saveAgentConfigs as saveAgentConfigsToDisk
} from '@/lib/acp-agents-persistence'
import type { SessionConfigOption, SessionId } from '@/lib/acp-api'
import { type AgentId, acpApi } from '@/lib/acp-api'
import {
  loadAuthMethodMemory as loadAuthMethodMemoryFromDisk,
  normalizeAuthMethodMemory
} from '@/lib/acp-auth-method-memory'
import { agentConfigIdentityKey } from '@/lib/agents/acp-config-identity'
import { agentPolicyForConfigId } from '@/lib/agents/acp-registry'
import { findStoredAgentConfig } from '@/lib/agents/agent-aliases'
import { registryConfigId } from '@/lib/agents/registry-config-id'
import {
  COMMAND_CODE_AGENT_ID,
  legacyCommandCodeConfigs,
  migrateRetiredCodexConfig
} from '@/lib/agents/supported-acp-agents'
import { persistenceApi } from '@/lib/api'
import { commandCodeAccountListEpoch } from '@/lib/commandcode-account-list'
import { logFrontendError } from '@/lib/log-api'
import { syncSharedKey } from '@/lib/shared-key-sync'
import { configIdFromReuseKey, isDetachedReuseKey, parseReuseKey } from '../../acp-reuse-keys'
import {
  type AgentUpdateStoreDeps,
  applyAgentUpdateFlow,
  detachAgentForNewCredentials as detachAgentForNewCredentialsFlow
} from '../../agent-update-orchestration'
import { derivedBotConfig } from '../bot-agent-config'
import {
  isConfigWriteQueueIdle,
  markConfigWritesBusy,
  markConfigWritesIdle,
  reportConfigWriteFailure,
  waitForConfigWritesIdle
} from '../config-write-signal'
import {
  agentConfigIdentityChanged,
  cacheOptionsFromSession,
  configIdForAgentId,
  invalidateAgentOptionsCache,
  normalizeCwd,
  prepareChatKey,
  reapOrphanPreparedSession
} from '../helpers'
import { hydrateOptionsCacheFromCatalog, restorePersistedModelCatalog } from '../model-catalog'
import {
  agentHasLiveWork,
  ensureLiveAgent,
  inFlightPrepared,
  inFlightWarms,
  isEphemeralAcpSession,
  reclaimAgentIfUnused
} from '../shared-state'
import type { AcpGet, AcpSession, AcpSet, AcpState, TurnEndSetter } from '../types'
import {
  forgetAuthMethodForConfig,
  forgottenAuthMethodConfigs,
  rememberedAuthMethods
} from './agent'

/**
 * Store-provided collaborators for the agent-update orchestration module
 * (which owns `applyAgentUpdate` / `detachAgentForNewCredentials` /
 * `teardownConfigForUpdate` — see `agent-update-orchestration.ts`).
 */
function agentUpdateDeps(get: AcpGet, set: AcpSet): AgentUpdateStoreDeps {
  return {
    get,
    set,
    inFlightWarms,
    inFlightPrepared,
    isEphemeralSession: isEphemeralAcpSession,
    invalidateOptionsCache: invalidateAgentOptionsCache
  }
}

let sharedConfigSyncStarted = false

type ConfigWriteEntry =
  | {
      kind: 'save'
      config: StoredAgentConfig
      apply: (list: StoredAgentConfig[]) => StoredAgentConfig[]
      resolve: () => void
      reject: (err: unknown) => void
    }
  | {
      kind: 'delete'
      apply: (list: StoredAgentConfig[]) => StoredAgentConfig[]
      resolve: () => void
      reject: (err: unknown) => void
    }
  | {
      kind: 'migration'
      apply: (list: StoredAgentConfig[]) => StoredAgentConfig[]
      buildTarget: (base: StoredAgentConfig[]) => StoredAgentConfig[] | Promise<StoredAgentConfig[]>
      resolve: () => void
      reject: (err: unknown) => void
    }

const configWriteQueue: ConfigWriteEntry[] = []
let configWriteBase: StoredAgentConfig[] | null = null
let configWriteDraining = false
let configWriteVersion = 0

function upsertAgentConfig(
  list: readonly StoredAgentConfig[],
  config: StoredAgentConfig
): StoredAgentConfig[] {
  const idx = list.findIndex((entry) => entry.id === config.id)
  return idx === -1
    ? [...list, config]
    : list.map((entry) => (entry.id === config.id ? config : entry))
}

function applyPendingConfigWrites(
  base: readonly StoredAgentConfig[],
  entries: readonly ConfigWriteEntry[]
): StoredAgentConfig[] {
  let list = [...base]
  for (const entry of entries) {
    if (entry.kind !== 'migration') list = entry.apply(list)
  }
  return list
}

function setConfigStateSafely(
  set: TurnEndSetter,
  next: StoredAgentConfig[],
  context: string
): void {
  try {
    set({ agentConfigs: next })
  } catch (err) {
    void logFrontendError({
      level: 'warn',
      source: 'acp-store.configWrite',
      message: `failed to apply config state after ${context}: ${err instanceof Error ? err.message : String(err)}`
    })
  }
}

async function drainConfigWrites(set: TurnEndSetter, get: AcpGet): Promise<void> {
  if (configWriteDraining) return
  configWriteDraining = true
  try {
    while (configWriteQueue.length > 0) {
      const base = configWriteBase ?? get().agentConfigs
      const entry = configWriteQueue[0]
      let target: StoredAgentConfig[]
      try {
        target = entry.kind === 'migration' ? await entry.buildTarget(base) : entry.apply(base)
      } catch (err) {
        configWriteQueue.shift()
        configWriteBase = base
        setConfigStateSafely(
          set,
          applyPendingConfigWrites(base, configWriteQueue),
          'target build failure'
        )
        reportConfigWriteFailure(err)
        entry.reject(err)
        continue
      }
      try {
        await saveAgentConfigsToDisk(target)
      } catch (err) {
        configWriteQueue.shift()
        configWriteBase = base
        setConfigStateSafely(set, applyPendingConfigWrites(base, configWriteQueue), 'write failure')
        reportConfigWriteFailure(err)
        entry.reject(err)
        continue
      }
      // The write is committed: shift before any post-commit cache/state side
      // effect so a throwing subscriber can never make the failure path shift
      // the entry behind this one.
      configWriteQueue.shift()
      configWriteBase = target
      try {
        if (entry.kind === 'save') {
          const prev = base.find((c) => c.id === entry.config.id)
          if (agentConfigIdentityChanged(prev, entry.config)) {
            invalidateAgentOptionsCache(set, entry.config.id)
          }
        } else if (entry.kind === 'migration') {
          set({ agentConfigs: applyPendingConfigWrites(target, configWriteQueue) })
        }
      } catch (err) {
        void logFrontendError({
          level: 'warn',
          source: 'acp-store.configWrite',
          message: `config write committed but post-commit update failed: ${err instanceof Error ? err.message : String(err)}`
        })
      }
      entry.resolve()
    }
  } finally {
    configWriteDraining = false
    if (configWriteQueue.length === 0) {
      configWriteBase = null
      markConfigWritesIdle()
    } else {
      void drainConfigWrites(set, get)
    }
  }
}

function enqueueConfigSave(
  set: TurnEndSetter,
  get: AcpGet,
  config: StoredAgentConfig
): Promise<void> {
  if (configWriteQueue.length === 0) configWriteBase = [...get().agentConfigs]
  set({ agentConfigs: upsertAgentConfig(get().agentConfigs, config) })
  configWriteVersion += 1
  markConfigWritesBusy()
  return new Promise((resolve, reject) => {
    configWriteQueue.push({
      kind: 'save',
      config,
      apply: (list) => upsertAgentConfig(list, config),
      resolve,
      reject
    })
    void drainConfigWrites(set, get)
  })
}

function enqueueConfigDelete(set: TurnEndSetter, get: AcpGet, id: string): Promise<void> {
  if (configWriteQueue.length === 0) configWriteBase = [...get().agentConfigs]
  set({ agentConfigs: get().agentConfigs.filter((c) => c.id !== id) })
  configWriteVersion += 1
  markConfigWritesBusy()
  return new Promise((resolve, reject) => {
    configWriteQueue.push({
      kind: 'delete',
      apply: (list) => list.filter((c) => c.id !== id),
      resolve,
      reject
    })
    void drainConfigWrites(set, get)
  })
}

function enqueueConfigMigration(
  set: TurnEndSetter,
  get: AcpGet,
  loadedBase: readonly StoredAgentConfig[],
  optimistic: StoredAgentConfig[],
  buildTarget: (base: StoredAgentConfig[]) => StoredAgentConfig[] | Promise<StoredAgentConfig[]>
): Promise<void> {
  configWriteBase = [...loadedBase]
  set({ agentConfigs: optimistic })
  configWriteVersion += 1
  markConfigWritesBusy()
  return new Promise((resolve, reject) => {
    configWriteQueue.push({
      kind: 'migration',
      apply: (list) => list,
      buildTarget,
      resolve,
      reject
    })
    void drainConfigWrites(set, get)
  })
}

/**
 * Show agent configs and remembered auth methods that another device or tab
 * saved. Started once, after the first load: the sync reports nothing before
 * the key was read. Applying only updates memory, it never saves.
 */
function startSharedConfigSync(set: AcpSet, get: AcpGet): void {
  if (sharedConfigSyncStarted) return
  sharedConfigSyncStarted = true
  syncSharedKey<unknown>(PersistenceKeys.acpAgents, (change) => {
    const previous = get().agentConfigs
    const next = (change.exists ? normalizeAgentConfigs(change.data) : []).map(
      (config) => migrateRetiredCodexConfig(config) ?? config
    )
    set(() => ({ agentConfigs: next }))
    for (const config of next) {
      const before = previous.find((c) => c.id === config.id)
      if (agentConfigIdentityChanged(before, config)) invalidateAgentOptionsCache(set, config.id)
    }
  })
  // Merge only (like the load): an entry this page just remembered or forgot
  // may not have reached the host yet. A deleted key forgets every method.
  syncSharedKey<unknown>(PersistenceKeys.acpAuthMethods, (change) => {
    if (!change.exists) {
      rememberedAuthMethods.clear()
      return
    }
    for (const [configId, methodId] of Object.entries(normalizeAuthMethodMemory(change.data))) {
      if (!forgottenAuthMethodConfigs.has(configId)) rememberedAuthMethods.set(configId, methodId)
    }
  })
}

function optionOffersValue(
  option: SessionConfigOption,
  value: SessionConfigOption['currentValue']
) {
  if (option.type === 'boolean') return value === true || value === false
  if (typeof value !== 'string') return false
  return flattenConfigOptionValues(option).some((entry) => entry.value === value)
}

function preserveConfigOptionValue(
  previous: SessionConfigOption | undefined,
  next: SessionConfigOption
): SessionConfigOption {
  if (!previous || previous.currentValue === next.currentValue) return next
  return optionOffersValue(next, previous.currentValue)
    ? { ...next, currentValue: previous.currentValue }
    : next
}

/** Apply a freshly fetched option snapshot to a live chat while keeping its chosen values. */
function mergeRefreshedLiveOptions(
  live: AcpSession,
  probe: AcpSession
): Pick<AcpSession, 'models' | 'modes' | 'configOptions'> {
  const models =
    probe.models && probe.models.availableModels.length > 0
      ? {
          ...probe.models,
          currentModelId:
            live.models &&
            probe.models.availableModels.some(
              (model) => model.modelId === live.models?.currentModelId
            )
              ? live.models.currentModelId
              : probe.models.currentModelId
        }
      : live.models
  const modes =
    probe.modes && probe.modes.availableModes.length > 0
      ? {
          ...probe.modes,
          currentModeId:
            live.modes &&
            probe.modes.availableModes.some((mode) => mode.id === live.modes?.currentModeId)
              ? live.modes.currentModeId
              : probe.modes.currentModeId
        }
      : live.modes
  const configOptions =
    probe.configOptions.length > 0
      ? probe.configOptions.map((option) =>
          preserveConfigOptionValue(
            live.configOptions.find((previous) => previous.id === option.id),
            option
          )
        )
      : live.configOptions
  return { models, modes, configOptions }
}

let modelRefreshSequence = 0
const inFlightModelRefreshes = new Map<string, { promise: Promise<boolean> }>()
const latestModelRefreshByConfig = new Map<string, number>()
const COMMAND_CODE_CONFIG_ID = registryConfigId(COMMAND_CODE_AGENT_ID)

function isCommandCodeConfig(configId: string, config: StoredAgentConfig | null): boolean {
  return configId === COMMAND_CODE_CONFIG_ID || config?.templateId === COMMAND_CODE_AGENT_ID
}

type ConfigSliceState = Pick<
  AcpState,
  | 'agentConfigs'
  | 'configToLiveAgent'
  | 'warmingConfigs'
  | 'agentOptionsCache'
  | 'refreshingAgentModels'
  | 'selectedAgentConfigId'
  | 'loadAgentConfigs'
  | 'saveAgentConfig'
  | 'applyAgentUpdate'
  | 'deleteAgentConfig'
  | 'invalidateModelCatalogs'
  | 'prewarmAgent'
  | 'detachAgentForNewCredentials'
  | 'testConnection'
  | 'setSelectedAgentConfigId'
  | 'retargetWarmPool'
  | 'refreshAgentModels'
>

export const createConfigSlice: StateCreator<AcpState, [], [], ConfigSliceState> = (set, get) => ({
  agentConfigs: [],
  configToLiveAgent: {},
  warmingConfigs: {},
  agentOptionsCache: {},
  refreshingAgentModels: {},
  selectedAgentConfigId: null,

  loadAgentConfigs: async () => {
    try {
      let loaded: StoredAgentConfig[] = []
      for (;;) {
        await waitForConfigWritesIdle()
        // Re-check synchronously after the await: a save issued in the same
        // stack before this continuation resumed already made the queue busy.
        if (!isConfigWriteQueueIdle()) continue
        const versionAtRead = configWriteVersion
        loaded = await loadAgentConfigsFromDisk()
        if (configWriteVersion === versionAtRead && isConfigWriteQueueIdle()) break
      }
      // Command Code used to be a pasted custom agent. It is a built-in row
      // now, so its saved custom configs are dropped once at load: two rows for
      // one CLI is a duplicate, and new chats launch the built-in config.
      const legacyCommandCode = new Set(legacyCommandCodeConfigs(loaded).map((config) => config.id))
      let changed = legacyCommandCode.size > 0
      const configs = loaded
        .filter((config) => !legacyCommandCode.has(config.id))
        .map((config) => {
          const migrated = migrateRetiredCodexConfig(config)
          if (!migrated) return config
          changed = true
          return migrated
        })
      if (legacyCommandCode.size > 0) {
        try {
          await enqueueConfigMigration(set, get, loaded, configs, () => configs)
          void logFrontendError({
            level: 'info',
            source: 'acp.loadAgentConfigs',
            message: `Command Code is a built-in agent now; dropped ${legacyCommandCode.size} saved custom config(s)`
          })
        } catch (error) {
          void logFrontendError({
            level: 'warn',
            source: 'acp.loadAgentConfigs',
            message: `Command Code config cleanup was not saved and was rolled back: ${error instanceof Error ? error.message : String(error)}`
          })
        }
      } else if (changed) {
        const migratedById = new Map(
          configs.flatMap((config, index) =>
            config !== loaded[index] ? [[config.id, config] as const] : []
          )
        )
        try {
          await enqueueConfigMigration(set, get, loaded, configs, async () => {
            const fresh = await loadAgentConfigsFromDisk()
            return fresh.map((config) => {
              const migrated = migratedById.get(config.id)
              if (!migrated) return config
              const original = loaded.find((item) => item.id === config.id)
              if (original && JSON.stringify(original) === JSON.stringify(config)) return migrated
              return config
            })
          })
        } catch (error) {
          void logFrontendError({
            level: 'warn',
            source: 'acp.loadAgentConfigs',
            message: `Codex config migration was not saved and was rolled back: ${error instanceof Error ? error.message : String(error)}`
          })
        }
      } else {
        set({ agentConfigs: configs })
      }
    } catch {
      // A real storage/backend error is surfaced by the persistence layer; at the
      // store level we log and leave the list empty rather than crashing app
      // mount. (A missing key already returns [] without throwing.) Routed
      // through log-api rather than console.* — an async console write that
      // lands after a test run's last tick races vitest's worker RPC teardown
      // ("onUserConsoleLog pending") and has failed CI on otherwise green runs
      // (seen on #689 and #690's CI runs).
      void logFrontendError({
        level: 'warn',
        source: 'acp.loadAgentConfigs',
        message: 'failed to load agent configs; leaving the list empty'
      })
    }
    startSharedConfigSync(set, get)
    for (const config of get().agentConfigs) hydrateOptionsCacheFromCatalog(set, config)
    // The remembered auth-method map (spec-acp-persistent-auth-reuse) rides the
    // same init boundary so `authenticateBeforeSession` can auto-authenticate a
    // multi-method agent on demand. Its failure must not fail the config load —
    // an empty memory just falls back to the method picker.
    try {
      const remembered = await loadAuthMethodMemoryFromDisk()
      // Merge, never replace: this runs on every activeProjectId change and a
      // clear+repopulate could wipe a just-remembered entry whose
      // `persistAuthMethodMemory` write has not landed on disk yet. In-memory
      // entries win; tombstoned (forgotten) keys are never resurrected.
      for (const [configId, methodId] of Object.entries(remembered)) {
        if (forgottenAuthMethodConfigs.has(configId)) continue
        if (!rememberedAuthMethods.has(configId)) {
          rememberedAuthMethods.set(configId, methodId)
        }
      }
    } catch {
      void logFrontendError({
        level: 'warn',
        source: 'acp.loadAgentConfigs',
        message: 'failed to load remembered auth methods; auto-auth falls back to the picker'
      })
    }
  },

  // Whole-list persistence writes are serialized by the config writer; only
  // one snapshot is in flight, and each target is built from the last committed
  // base plus its own operation so failed changes never ride a later write.
  // Invalidate options cache only on identity-changing fields (cmd/args/env).
  // Do not kill warm agents here; that remains deleteAgentConfig's job.
  saveAgentConfig: (config) => enqueueConfigSave(set, get, config),
  applyAgentUpdate: (configId, agent) =>
    // Delegated to the agent-update orchestration module (in-flight dedupe,
    // managed-npm/archive/runnable derivation, teardown + pending-restart
    // bookkeeping live there).
    applyAgentUpdateFlow(agentUpdateDeps(get, set), configId, agent),

  deleteAgentConfig: async (id) => {
    await enqueueConfigDelete(set, get, id)
    // Tear down every per-project warmed process for this config so none can be
    // reused stale. The reuse map and warm map are keyed by config+cwd, so a
    // single config may own several live processes (one per project/cwd).
    // Await each in-flight warm first: its spawn may not have registered the
    // agent id yet, and without this the just-spawned process would leak.
    const reuseKeys = new Set<string>([
      ...Object.keys(get().configToLiveAgent),
      ...inFlightWarms.keys()
    ])
    const targets = [...reuseKeys].filter((k) => configIdFromReuseKey(k) === id)
    const warmAgents: AgentId[] = []
    for (const key of targets) {
      const pending = inFlightWarms.get(key)
      const warm = pending ? await pending : get().configToLiveAgent[key]
      if (warm) warmAgents.push(warm)
    }
    if (warmAgents.length > 0) {
      set((s) => {
        const map = { ...s.configToLiveAgent }
        for (const key of targets) delete map[key]
        return { configToLiveAgent: map }
      })
      for (const warm of warmAgents) {
        try {
          await get().killAgent(warm)
        } catch {
          /* best-effort cleanup */
        }
      }
    }
    // Drop prepared sessions for this config so a later re-enable can't consume
    // stale prepare keys (prepareChatKey also starts with configId\0…).
    const prepareKeys = new Set<string>([
      ...Object.keys(get().preparedSessions),
      ...Object.keys(get().preparingChatKeys),
      ...Object.keys(get().prepareChatErrors),
      ...inFlightPrepared.keys()
    ])
    for (const key of prepareKeys) {
      if (configIdFromReuseKey(key) !== id) continue
      get().cancelPreparedChat(key)
    }
    // Orphaned memory (spec-acp-persistent-auth-reuse): a deleted config's
    // remembered sign-in method must not stay on disk and be inherited by a
    // recreated config that reuses the same id.
    forgetAuthMethodForConfig(id)
    invalidateAgentOptionsCache(set, id)
  },

  invalidateModelCatalogs: async (configIds) => {
    const ids = new Set(configIds.map((id) => id.trim()).filter(Boolean))
    if (ids.size === 0) return
    for (const configId of ids) {
      const state = get()
      const prepareKeys = new Set<string>([
        ...Object.keys(state.preparedSessions ?? {}),
        ...Object.keys(state.preparingChatKeys ?? {}),
        ...Object.keys(state.prepareChatErrors ?? {}),
        ...inFlightPrepared.keys()
      ])
      for (const key of prepareKeys) {
        if (configIdFromReuseKey(key) === configId) get().cancelPreparedChat(key)
      }
      // Detach every live OpenCode process for this config so the next
      // session spawns a fresh overlay carrying the newly discovered models.
      const cwds = new Set<string>()
      for (const key of Object.keys(get().configToLiveAgent)) {
        if (isDetachedReuseKey(key) || configIdFromReuseKey(key) !== configId) continue
        cwds.add(parseReuseKey(key).cwd)
      }
      for (const cwd of cwds) {
        get().detachAgentForNewCredentials(configId, cwd)
      }
      invalidateAgentOptionsCache(set, configId)
      await persistenceApi.delete(PersistenceKeys.agentModelCatalog(configId)).catch(() => {})
    }
  },

  prewarmAgent: async (configId, cwd, projectId, bot) => {
    let effectiveConfigId = configId
    if (bot && bot.extraArgs.length > 0) {
      // A flagged bot runs a derived config id; warm that exact process key
      // so its launcher/chat start reuses it instead of spawning a second.
      const base = findStoredAgentConfig(get().agentConfigs, configId)
      const derived = base ? derivedBotConfig(base, bot.slug, bot.extraArgs) : null
      if (base && derived) {
        set((s) => ({
          agentConfigs: [
            ...s.agentConfigs.filter((entry) => entry.id !== derived.id),
            { ...base, ...derived }
          ]
        }))
        effectiveConfigId = derived.id
      }
    }
    await ensureLiveAgent(get, set, effectiveConfigId, cwd, {
      registerWarmUi: true,
      silentSpawnFailure: true,
      projectId
    })
  },

  detachAgentForNewCredentials: (configId, cwd) => {
    // Delegated to the agent-update orchestration module: cancels prepared
    // work for the reuse key and re-maps a superseded live process under a
    // detached reuse key (see `acp-reuse-keys.ts`).
    detachAgentForNewCredentialsFlow(agentUpdateDeps(get, set), configId, cwd)
  },

  testConnection: async (config) => {
    let agentId: AgentId | null = null
    try {
      // The spawn response now carries the authoritative capabilities
      // (CAP-4: the response — not the async event — is the source of truth),
      // so the former 3s store-poll wait is unnecessary: capabilities are
      // available synchronously from `result.capabilities`.
      const result = await acpApi.spawnAgent(config)
      agentId = result.agentId
      return result.capabilities
    } finally {
      // Always clean up the test process.
      if (agentId) {
        try {
          await acpApi.killAgent(agentId)
        } catch {
          /* best-effort cleanup */
        }
        const id = agentId
        set((s) => {
          const agents = { ...s.agents }
          const agentStatus = { ...s.agentStatus }
          delete agents[id]
          delete agentStatus[id]
          return { agents, agentStatus }
        })
      }
    }
  },

  setSelectedAgentConfigId: (configId) => set({ selectedAgentConfigId: configId }),

  refreshAgentModels: (args) => {
    const { configId, quick = false, sessionId = null, signal } = args
    const trimmedCwd = args.cwd.trim()
    const projectId = quick ? '' : (args.projectId ?? '')
    if (!configId || trimmedCwd.length === 0 || signal?.aborted) return Promise.resolve(false)
    const existing = inFlightModelRefreshes.get(configId)
    if (existing) return existing.promise
    const requestId = ++modelRefreshSequence
    latestModelRefreshByConfig.set(configId, requestId)

    const run = async (): Promise<boolean> => {
      const configBefore = findStoredAgentConfig(get().agentConfigs, configId)
      if (!configBefore) return false
      const identityBefore = agentConfigIdentityKey(configBefore)
      const commandCode = isCommandCodeConfig(configId, configBefore)
      const accountEpochBefore = commandCode ? commandCodeAccountListEpoch() : 0
      const oldEntry = get().agentOptionsCache[configId]
      const key = prepareChatKey(configId, trimmedCwd, undefined)
      set((s) => ({
        refreshingAgentModels: { ...(s.refreshingAgentModels ?? {}), [configId]: true }
      }))

      const clearRefreshing = (): void => {
        if (latestModelRefreshByConfig.get(configId) !== requestId) return
        set((s) => {
          if (!s.refreshingAgentModels?.[configId]) return s
          const refreshingAgentModels = { ...s.refreshingAgentModels }
          delete refreshingAgentModels[configId]
          return { refreshingAgentModels }
        })
      }
      const restore = (): void => {
        if (latestModelRefreshByConfig.get(configId) !== requestId) return
        clearRefreshing()
        set((s) => {
          const agentOptionsCache = { ...s.agentOptionsCache }
          if (oldEntry) agentOptionsCache[configId] = oldEntry
          else delete agentOptionsCache[configId]
          return { agentOptionsCache }
        })
        restorePersistedModelCatalog(configId, oldEntry ?? null)
      }
      const stale = (): boolean => {
        if (signal?.aborted) return true
        if (latestModelRefreshByConfig.get(configId) !== requestId) return true
        const currentConfig = findStoredAgentConfig(get().agentConfigs, configId)
        if (!currentConfig || agentConfigIdentityKey(currentConfig) !== identityBefore) return true
        if (commandCode && commandCodeAccountListEpoch() !== accountEpochBefore) return true
        return false
      }
      const onAbort = (): void => {
        // Let an in-flight prepare finish/cancel cleanly; only touch the slot
        // when this request still owns it.
        if (
          get().preparedSessions[key] ||
          get().preparingChatKeys[key] ||
          inFlightPrepared.has(key)
        ) {
          get().cancelPreparedChat(key)
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const liveSession = sessionId ? get().sessions[sessionId] : undefined
        // A chat refresh on its own non-isolating agent asks that same process
        // for a throwaway session/new: the list matches the live chat's
        // credentials and the chosen model survives the merge.
        const liveConfigId = liveSession
          ? (configIdForAgentId(get(), liveSession.agentId) ??
            liveSession.launchConfigId ??
            get().sessionIndex.find((entry) => entry.id === sessionId)?.agentConfigId ??
            null)
          : null
        const sameLiveAgent = Boolean(
          !quick &&
            liveSession &&
            liveSession.status === 'active' &&
            liveConfigId === configId &&
            get().agentStatus[liveSession.agentId] === 'connected' &&
            agentPolicyForConfigId(configId).auth.isolateNewSessions !== true
        )
        if (sameLiveAgent && liveSession && sessionId) {
          let probeId: SessionId
          try {
            probeId = await get().createSession(
              liveSession.agentId,
              trimmedCwd,
              undefined,
              projectId,
              quick
                ? { ephemeral: true, kind: 'quick' as const }
                : { ephemeral: true, backendEphemeral: true, promotable: true }
            )
          } catch {
            restore()
            return false
          }
          if (stale()) {
            restore()
            void reapOrphanPreparedSession(get, set, probeId).catch(() => undefined)
            return false
          }
          const probe = get().sessions[probeId]
          const live = get().sessions[sessionId]
          if (probe && live && live.agentId === probe.agentId) {
            const merged = mergeRefreshedLiveOptions(live, probe)
            set((s) => {
              const current = s.sessions[sessionId]
              if (!current || current.agentId !== live.agentId) return s
              return { sessions: { ...s.sessions, [sessionId]: { ...current, ...merged } } }
            })
            cacheOptionsFromSession(set, get, sessionId)
          }
          void reapOrphanPreparedSession(get, set, probeId).catch(() => undefined)
          clearRefreshing()
          return true
        }
        // A refresh is a real new fetch, never a cache hit: drop the old draft first.
        if (
          get().preparedSessions[key] ||
          get().preparingChatKeys[key] ||
          inFlightPrepared.has(key)
        ) {
          get().cancelPreparedChat(key)
        }
        get().prepareChat(configId, trimmedCwd, undefined, projectId, { silent: true, quick })
        const task = inFlightPrepared.get(key)
        if (!task) {
          restore()
          return false
        }
        const preparedId = await task
        if (!preparedId) {
          restore()
          return false
        }
        if (stale()) {
          if (get().preparedSessions[key] === preparedId) get().cancelPreparedChat(key)
          restore()
          return false
        }
        if (sessionId) {
          const probe = get().sessions[preparedId]
          const live = get().sessions[sessionId]
          if (probe && live && live.agentId === probe.agentId) {
            const merged = mergeRefreshedLiveOptions(live, probe)
            set((s) => {
              const current = s.sessions[sessionId]
              if (!current || current.agentId !== live.agentId) return s
              return { sessions: { ...s.sessions, [sessionId]: { ...current, ...merged } } }
            })
            cacheOptionsFromSession(set, get, sessionId)
          }
          // A chat refresh only probes; drop the temporary prepared slot.
          if (get().preparedSessions[key] === preparedId) get().cancelPreparedChat(key)
        }
        clearRefreshing()
        return true
      } catch (err) {
        console.warn('[acp] refreshAgentModels failed', configId, err)
        restore()
        return false
      } finally {
        signal?.removeEventListener('abort', onAbort)
        clearRefreshing()
      }
    }
    const promise = run()
    const entry = { promise }
    inFlightModelRefreshes.set(configId, entry)
    void promise.finally(() => {
      if (inFlightModelRefreshes.get(configId) === entry) inFlightModelRefreshes.delete(configId)
    })
    return promise
  },

  retargetWarmPool: (configId, cwd, projectId) => {
    const trimmedCwd = cwd.trim()
    if (!configId || trimmedCwd.length === 0) return
    // Agent-switch drain (single-target): close + drop pooled sessions for THIS
    // cwd but a DIFFERENT agent. Sessions for other cwds stay warm so switching
    // projects back is instant (per-cwd warm, like processes). Idempotent: a
    // retarget to the same target drains nothing and `prepareChat` dedupes the seed.
    const state = get()
    const targetCwd = normalizeCwd(trimmedCwd)
    const drainedKeys = new Set<string>([
      ...Object.keys(state.preparedSessions),
      ...Object.keys(state.preparingChatKeys)
    ])
    for (const k of drainedKeys) {
      const { configId: kConfig, cwd: kCwd } = parseReuseKey(k)
      if (kConfig !== configId && normalizeCwd(kCwd) === targetCwd) {
        get().cancelPreparedChat(k, { reclaim: true })
      }
    }
    // A drained agent that only had an idle prewarm process (no prepared slot
    // left to cancel) is released here too, unless it serves another session.
    for (const [reuseKey, agentId] of Object.entries(get().configToLiveAgent)) {
      if (isDetachedReuseKey(reuseKey)) continue
      const parsed = parseReuseKey(reuseKey)
      if (parsed.configId === configId || normalizeCwd(parsed.cwd) !== targetCwd) continue
      if (agentHasLiveWork(get(), agentId)) continue
      void reclaimAgentIfUnused(get, set, agentId, { reason: 'warm pool retarget' })
    }
    // Seed the new target (fire-and-forget; prepareChat dedupes in-flight work
    // and is silent on failure — chat still lazy-spawns if the warm-up fails).
    void get().prepareChat(configId, trimmedCwd, undefined, projectId, { silent: true })
  }
})
