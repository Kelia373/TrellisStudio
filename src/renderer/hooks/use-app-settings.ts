import type { IpcResult } from '@shared/types/ipc.types'
import { PersistenceKeys } from '@shared/types/persistence.types'
import { useCallback, useEffect } from 'react'
import { acpApi, persistenceApi } from '@/lib/api'
import { normalizeAppLanguage } from '@/lib/localized-release-notes'
import { logFrontendError } from '@/lib/log-api'
import { useSharedKeySync } from '@/lib/shared-key-sync'
import { isTauriContext } from '@/lib/tauri-runtime'
import { normalizeTerminalProfiles } from '@/lib/terminal-profiles'
import { getSystemAppearance, normalizeThemeFamilyId } from '@/lib/themes/theme-appearance'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { setSidebarVisible } from '@/stores/sidebar-store'
import { setSSHPanelVisible } from '@/stores/ssh-panel-store'
import type { AppLanguage, AppSettings, AppSettingsUpdate } from '@/types/settings'
import {
  DEFAULT_AGENT_IDLE_WINDOW_SECS,
  DEFAULT_APP_SETTINGS,
  QUOTA_PROBE_INTERVAL_OPTIONS,
  REGION_FONT_SIZE_MAX,
  REGION_FONT_SIZE_MIN
} from '@/types/settings'

type PanelSettingKey = 'sidebarVisible' | 'fileExplorerVisible' | 'sshPanelVisible'

let idleWindowEpoch = 0
let idleWindowQueue: Promise<void> = Promise.resolve()
let groupSettingsQueue: Promise<void> = Promise.resolve()

/** Serialize group-limit/reset host+writes so an older completion cannot overwrite a newer value. */
function serializeGroupSettings<T>(run: () => Promise<T>): Promise<T> {
  const next = groupSettingsQueue.then(run, run)
  groupSettingsQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sameSettingsExceptGroupMaxHops(a: AppSettings, b: AppSettings): boolean {
  return JSON.stringify({ ...a, groupMaxHops: 1 }) === JSON.stringify({ ...b, groupMaxHops: 1 })
}

async function persistAppSettings(settings: AppSettings): Promise<IpcResult<void>> {
  try {
    return await persistenceApi.write(PersistenceKeys.appSettings, settings)
  } catch (error) {
    return {
      success: false,
      code: 'GROUP_HOP_LIMIT_WRITE_FAILED',
      error: `Could not save app settings: ${errorMessage(error)}`
    }
  }
}

async function rollbackGroupMaxHops(previousLimit: number): Promise<string | null> {
  try {
    if (typeof acpApi.setGroupMaxHops !== 'function') {
      throw new Error('host cannot apply group chat limit')
    }
    await acpApi.setGroupMaxHops(previousLimit)
    return null
  } catch (error) {
    const message = errorMessage(error)
    void logFrontendError({
      level: 'error',
      source: 'groupMaxHops.rollbackHost',
      message: `Could not restore group chat limit ${previousLimit}: ${message}`
    })
    return message
  }
}

/** Push one idle-window choice. A newer choice skips an older push still in line. */
export function queueAgentIdleWindowPush(secs: number | null): Promise<void> {
  idleWindowEpoch += 1
  const epoch = idleWindowEpoch
  const run = idleWindowQueue.then(async () => {
    if (epoch !== idleWindowEpoch) return
    try {
      await acpApi.setAgentIdleWindow(secs)
    } catch (error) {
      void logFrontendError({
        level: 'error',
        source: 'queueAgentIdleWindowPush',
        message: `Failed to apply the agent idle window: ${error instanceof Error ? error.message : String(error)}`
      })
    }
  })
  idleWindowQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function queueSavedAgentIdleWindow(): void {
  if (idleWindowEpoch !== 0) return
  queueAgentIdleWindowPush(useAppSettingsStore.getState().settings.agentIdleWindowSecs)
}

function applyPanelVisibility(panel: PanelSettingKey, visible: boolean): void {
  if (panel === 'sidebarVisible') {
    setSidebarVisible(visible)
  } else if (panel === 'sshPanelVisible') {
    setSSHPanelVisible(visible)
  } else {
    useShellLayoutStore.getState().setSidePanelVisible(visible)
  }
}

/** Settings an older version persisted that no longer have any effect. */
const RETIRED_SETTING_KEYS = [
  'maxTerminalsPerProject',
  'orphanDetectionEnabled',
  'orphanDetectionTimeout'
] as const

/**
 * The UI language a first launch should start in. Only `normalizeAppLanguage`
 * decides which locale tags map to `zh-CN`; the system's preferred language
 * wins, falling back to the browser/WebView locale when the list is empty.
 */
function detectSystemAppLanguage(): AppLanguage {
  if (typeof navigator === 'undefined') return normalizeAppLanguage(undefined)
  const preferred = navigator.languages?.[0] || navigator.language
  return normalizeAppLanguage(preferred)
}

/**
 * Fills a stored settings record in from the defaults and drops or rewrites
 * what an older version wrote. `changed` tells that the stored record differs
 * from the result.
 */
function normalizeStoredSettings(data: AppSettings): { settings: AppSettings; changed: boolean } {
  // Merge with defaults to handle any missing keys from older versions
  let settings: AppSettings = {
    ...DEFAULT_APP_SETTINGS,
    ...data,
    terminalProfiles: normalizeTerminalProfiles(data.terminalProfiles),
    onboardingCompletedAt:
      typeof data.onboardingCompletedAt === 'string' ? data.onboardingCompletedAt : null
  }
  let changed = false

  // "Open links in" was terminal-only (`terminalUrlOpenMode`, 'termul' for the
  // Trellis browser) and is now app-wide (`linkOpenMode`). Keep the user's
  // choice, then drop the old key.
  const legacyLinkMode = (data as unknown as Record<string, unknown>).terminalUrlOpenMode
  if (legacyLinkMode !== undefined) {
    const current: Record<string, unknown> = { ...settings }
    delete current.terminalUrlOpenMode
    settings = current as unknown as AppSettings
    if ((data as Partial<AppSettings>).linkOpenMode === undefined) {
      settings = { ...settings, linkOpenMode: legacyLinkMode === 'termul' ? 'troupe' : 'system' }
    }
    changed = true
  }

  // The per-project terminal limit moved to the host, and a live PTY no
  // longer expires by inactivity. Drop the retired keys an older version
  // persisted so they are not carried forward.
  const retiredKeys = RETIRED_SETTING_KEYS.filter((key) => key in settings)
  if (retiredKeys.length > 0) {
    const current: Record<string, unknown> = { ...settings }
    for (const key of retiredKeys) delete current[key]
    settings = current as unknown as AppSettings
    changed = true
  }

  const rawAppearance = data.appearanceMode as string | undefined
  const hasLegacyLightThemeId = settings.colorTheme.endsWith('-light')

  if (hasLegacyLightThemeId) {
    settings = {
      ...settings,
      colorTheme: normalizeThemeFamilyId(settings.colorTheme),
      appearanceMode: settings.appearanceMode ?? 'light'
    }
    changed = true
  }

  if (rawAppearance === undefined && !hasLegacyLightThemeId) {
    settings = { ...settings, appearanceMode: 'dark' }
    changed = true
  }

  if (rawAppearance === 'system') {
    settings = { ...settings, appearanceMode: getSystemAppearance() }
    changed = true
  } else if (settings.appearanceMode !== 'light' && settings.appearanceMode !== 'dark') {
    settings = { ...settings, appearanceMode: 'dark' }
    changed = true
  }

  const storedLanguage = (data as Partial<AppSettings>).language
  if (storedLanguage === undefined) {
    // Older records predate the language field: derive it from the system
    // locale in memory (a write from another migration or any settings change
    // persists it; an untouched record keeps following the system until then).
    settings = { ...settings, language: detectSystemAppLanguage() }
  } else if (settings.language !== 'en' && settings.language !== 'zh-CN') {
    settings = { ...settings, language: 'en' }
    changed = true
  }

  if (
    !Number.isInteger(settings.groupMaxHops) ||
    settings.groupMaxHops < 1 ||
    settings.groupMaxHops > 0xffff_ffff
  ) {
    settings = { ...settings, groupMaxHops: DEFAULT_APP_SETTINGS.groupMaxHops }
    changed = true
  }

  if (
    typeof settings.quotaProbeInterval !== 'string' ||
    !QUOTA_PROBE_INTERVAL_OPTIONS.some((option) => option.value === settings.quotaProbeInterval)
  ) {
    settings = {
      ...settings,
      quotaProbeInterval: DEFAULT_APP_SETTINGS.quotaProbeInterval
    }
    changed = true
  }

  // Migrate persisted "canvas" renderer preference to "dom"
  // xterm 6.0 removed @xterm/addon-canvas; DOM is now the built-in fallback
  if ((settings as unknown as Record<string, unknown>).terminalRenderer === 'canvas') {
    settings = { ...settings, terminalRenderer: 'dom' as const }
    changed = true
  }

  // Clamp every region font size to the Ctrl+wheel bounds the same way the
  // Rune client does, so a corrupt or hand-edited value cannot break layout.
  const fontSizeKeys = [
    'terminalFontSize',
    'chatFontSize',
    'explorerFontSize',
    'editorFontSize',
    'sidebarFontSize'
  ] as const
  for (const key of fontSizeKeys) {
    const fallback = DEFAULT_APP_SETTINGS[key]
    const size = Number.isFinite(settings[key]) ? Math.round(settings[key]) : fallback
    const clamped = Math.min(REGION_FONT_SIZE_MAX, Math.max(REGION_FONT_SIZE_MIN, size))
    if (clamped !== settings[key]) {
      settings = { ...settings, [key]: clamped }
      changed = true
    }
  }
  return { settings, changed }
}

export function useAppSettingsLoader(): void {
  const setSettings = useAppSettingsStore((state) => state.setSettings)

  // A change another device or tab saved: show it without a reload.
  useSharedKeySync<AppSettings>(PersistenceKeys.appSettings, (change) => {
    if (change.exists && change.data) setSettings(normalizeStoredSettings(change.data).settings)
  })

  useEffect(() => {
    async function load(): Promise<void> {
      const result = await persistenceApi.read<AppSettings>(PersistenceKeys.appSettings)
      let settings: AppSettings

      if (result.success && result.data) {
        const normalized = normalizeStoredSettings(result.data)
        settings = normalized.settings
        setSettings(settings, 'found')
        if (normalized.changed) {
          void persistenceApi.writeDebounced(PersistenceKeys.appSettings, settings)
        }
      } else {
        const failedCode = result.success || result.code === 'KEY_NOT_FOUND' ? null : result.code
        settings =
          failedCode === null
            ? { ...DEFAULT_APP_SETTINGS, language: detectSystemAppLanguage() }
            : DEFAULT_APP_SETTINGS
        setSettings(settings, failedCode === null ? 'missing' : 'failed')
        if (failedCode !== null) {
          void logFrontendError({
            level: 'warn',
            source: 'useAppSettingsLoader',
            message: `App settings read failed (${failedCode}); using defaults`
          })
        }
      }

      // Push the ACP timeout overrides to the Rust core (desktop-only via the
      // transport; the WS transport no-ops on the standalone server, which
      // configures via the TERMUL_ACP_* env vars).
      try {
        await acpApi.setTurnTimeout(settings.acpTurnTimeoutSecs)
      } catch (error) {
        console.error('Failed to apply ACP turn timeout:', error)
      }
      try {
        await acpApi.setTurnIdleTimeout(settings.acpTurnIdleTimeoutSecs)
      } catch (error) {
        console.error('Failed to apply ACP turn idle timeout:', error)
      }
      try {
        await acpApi.setSessionNewTimeout(settings.acpSessionNewTimeoutSecs)
      } catch (error) {
        console.error('Failed to apply ACP session/new timeout:', error)
      }
      try {
        await acpApi.setSessionReopenTimeout(settings.acpSessionReopenTimeoutSecs)
      } catch (error) {
        console.error('Failed to apply ACP session reopen timeout:', error)
      }
      try {
        if (typeof acpApi.setGroupMaxHops !== 'function') {
          throw new Error('host cannot apply group chat limit')
        }
        await acpApi.setGroupMaxHops(settings.groupMaxHops)
      } catch (error) {
        useAppSettingsStore
          .getState()
          .updateSetting('groupMaxHops', DEFAULT_APP_SETTINGS.groupMaxHops)
        void logFrontendError({
          level: 'error',
          source: 'useAppSettingsLoader.groupMaxHops',
          message: `Failed to apply saved group chat limit ${settings.groupMaxHops}; showing default ${DEFAULT_APP_SETTINGS.groupMaxHops}: ${error instanceof Error ? error.message : String(error)}`
        })
      }
      try {
        if (isTauriContext()) {
          // One desktop process owns this window. Apply the saved choice at
          // startup. A choice made while this load is in flight stays ahead
          // of this push. The browser must not POST on load: that would
          // replace the server's shared value with whatever this page saved.
          queueSavedAgentIdleWindow()
        } else {
          const epoch = idleWindowEpoch
          const live = await acpApi.getAgentIdleWindow()
          if (epoch !== idleWindowEpoch) return
          if (live.source === 'setting' || live.source === 'default') {
            const next =
              live.source === 'default' || live.secs === DEFAULT_AGENT_IDLE_WINDOW_SECS
                ? null
                : live.secs
            if (next !== settings.agentIdleWindowSecs) {
              useAppSettingsStore.getState().updateSetting('agentIdleWindowSecs', next)
              await persistenceApi.writeDebounced(
                PersistenceKeys.appSettings,
                useAppSettingsStore.getState().settings
              )
            }
          }
        }
      } catch (error) {
        void logFrontendError({
          level: 'error',
          source: 'useAppSettingsLoader.agentIdleWindow',
          message: `Failed to apply the agent idle window: ${error instanceof Error ? error.message : String(error)}`
        })
      }
    }
    load()
  }, [setSettings])
}

export function useUpdateAppSetting<K extends keyof AppSettings>(): (
  key: K,
  value: AppSettings[K]
) => Promise<void> {
  const updateSetting = useAppSettingsStore((state) => state.updateSetting)

  return useCallback(
    async (key: K, value: AppSettings[K]) => {
      updateSetting(key, value)
      // Use callback to get the latest state after update
      // Note: Zustand updates are synchronous, so getState() after updateSetting() returns updated state
      const updatedSettings = useAppSettingsStore.getState().settings
      await persistenceApi.writeDebounced(PersistenceKeys.appSettings, updatedSettings)
    },
    [updateSetting]
  )
}

export function useUpdateAppSettings(): (updates: AppSettingsUpdate) => Promise<void> {
  const updateSettings = useAppSettingsStore((state) => state.updateSettings)

  return useCallback(
    async (updates: AppSettingsUpdate) => {
      updateSettings(updates)
      const updatedSettings = useAppSettingsStore.getState().settings
      await persistenceApi.writeDebounced(PersistenceKeys.appSettings, updatedSettings)
    },
    [updateSettings]
  )
}

/**
 * Applies `updates` and writes settings/app at once instead of debounced. The
 * immediate write supersedes a pending debounced write of the key, so the
 * stored record carries `updates` even if the app quits right after.
 */
export async function writeAppSettingsNow(updates: AppSettingsUpdate): Promise<IpcResult<void>> {
  useAppSettingsStore.getState().updateSettings(updates)
  return persistenceApi.write(PersistenceKeys.appSettings, useAppSettingsStore.getState().settings)
}

/**
 * Save and apply the group-chat bot reply ceiling. The host runtime is
 * updated first, then the existing `settings/app` record is written
 * immediately. A failed apply leaves both the store and saved record alone;
 * a failed write rolls the live host value back. The store only shows the new
 * value after both sides accepted it, so failures never look successful.
 */
export async function applyGroupMaxHopsSetting(limit: number): Promise<IpcResult<void>> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 0xffff_ffff) {
    return {
      success: false,
      code: 'GROUP_HOP_LIMIT_INVALID',
      error: 'Group chat limit must be a positive integer.'
    }
  }
  return serializeGroupSettings(async () => {
    const previousLimit = useAppSettingsStore.getState().settings.groupMaxHops
    if (previousLimit === limit) return { success: true, data: undefined }
    try {
      if (typeof acpApi.setGroupMaxHops !== 'function') {
        throw new Error('host cannot apply group chat limit')
      }
      await acpApi.setGroupMaxHops(limit)
    } catch (error) {
      return {
        success: false,
        code: 'GROUP_HOP_LIMIT_APPLY_FAILED',
        error: `Could not apply the group chat limit on the host: ${errorMessage(error)}`
      }
    }
    let wroteNewLimit = false
    for (let attempt = 0; attempt < 8; attempt += 1) {
      // Read the whole record now, not before the host await, so a concurrent
      // preference change is carried into this write instead of overwritten.
      const snapshot = { ...useAppSettingsStore.getState().settings, groupMaxHops: limit }
      const written = await persistAppSettings(snapshot)
      if (!written.success) {
        const hostRollback = await rollbackGroupMaxHops(previousLimit)
        let persistedRestoreError: string | null = null
        if (wroteNewLimit) {
          const restored = await persistAppSettings(useAppSettingsStore.getState().settings)
          if (!restored.success) {
            persistedRestoreError = restored.error || 'settings restore failed'
          }
        }
        const parts = [written.error || 'Could not save the group chat limit.']
        const rollbackFailed = hostRollback !== null || persistedRestoreError !== null
        if (!rollbackFailed) {
          parts.push(`The previous group chat limit ${previousLimit} was restored.`)
        }
        if (hostRollback !== null) {
          parts.push(
            `The host could not be restored to ${previousLimit}: ${hostRollback}. Reload Trellis or set the limit again to resynchronize the host.`
          )
        }
        if (persistedRestoreError !== null) {
          parts.push(
            `Saved settings could not be restored: ${persistedRestoreError}. Reload before changing settings.`
          )
        }
        return {
          success: false,
          code: rollbackFailed
            ? 'GROUP_HOP_LIMIT_ROLLBACK_FAILED'
            : written.code || 'GROUP_HOP_LIMIT_WRITE_FAILED',
          error: parts.join(' ')
        }
      }
      wroteNewLimit = true
      if (sameSettingsExceptGroupMaxHops(snapshot, useAppSettingsStore.getState().settings)) {
        useAppSettingsStore.getState().updateSetting('groupMaxHops', limit)
        return { success: true, data: undefined }
      }
      // Another preference changed during the write. Loop once more with the
      // fresh record; an immediate write supersedes its pending debounce.
    }
    const hostRollback = await rollbackGroupMaxHops(previousLimit)
    const restored = await persistAppSettings(useAppSettingsStore.getState().settings)
    const persistedRestoreError = restored.success
      ? null
      : restored.error || 'settings restore failed'
    const rollbackFailed = hostRollback !== null || persistedRestoreError !== null
    const parts = [
      'Settings changed repeatedly while saving the group chat limit; it was not committed.'
    ]
    if (!rollbackFailed) {
      parts.push(`The previous group chat limit ${previousLimit} was restored.`)
    }
    if (hostRollback !== null) {
      parts.push(
        `The host could not be restored to ${previousLimit}: ${hostRollback}. Reload Trellis or set the limit again to resynchronize the host.`
      )
    }
    if (persistedRestoreError !== null) {
      parts.push(
        `Saved settings could not be restored: ${persistedRestoreError}. Reload before changing settings.`
      )
    }
    return {
      success: false,
      code: rollbackFailed ? 'GROUP_HOP_LIMIT_ROLLBACK_FAILED' : 'GROUP_HOP_LIMIT_BUSY',
      error: parts.join(' ')
    }
  })
}

/**
 * Panel visibility lives in the shell-layout store (single owner); this hook
 * only dispatches to its actions, which keep their own hydration gate and
 * persistence. It never reads or writes `AppSettings`.
 */
export function useUpdatePanelVisibility(): (
  panel: PanelSettingKey,
  visible: boolean
) => Promise<void> {
  return useCallback(async (panel: PanelSettingKey, visible: boolean) => {
    applyPanelVisibility(panel, visible)
  }, [])
}

export function useResetAppSettings(): () => Promise<void> {
  const resetToDefaults = useAppSettingsStore((state) => state.resetToDefaults)

  return useCallback(async () => {
    await serializeGroupSettings(async () => {
      const previous = useAppSettingsStore.getState().settings
      resetToDefaults()
      const defaults = useAppSettingsStore.getState().settings

      // Track preference edits made while this reset awaits persistence or the
      // host. A failed reset must restore the previous reset-owned values
      // without overwriting those newer edits (or letting a late debounced
      // write put a stale group limit back).
      const concurrentChanges: Partial<AppSettings> = {}
      let concurrentVersion = 0
      let applyingRestore = false
      const unsubscribe = useAppSettingsStore.subscribe((state, prevState) => {
        if (applyingRestore || state.settings === prevState.settings) return
        let changed = false
        for (const key of Object.keys(state.settings) as Array<keyof AppSettings>) {
          if (state.settings[key] === prevState.settings[key]) continue
          ;(concurrentChanges as Record<string, unknown>)[key] = state.settings[key]
          changed = true
        }
        if (changed) concurrentVersion += 1
      })
      const buildRestored = (): AppSettings => ({
        ...previous,
        ...concurrentChanges,
        groupMaxHops: previous.groupMaxHops
      })
      const applyRestoredToStore = (settings: AppSettings): void => {
        applyingRestore = true
        try {
          useAppSettingsStore.getState().setSettings(settings)
        } finally {
          applyingRestore = false
        }
      }
      const restoreFailedReset = async (persistWhenUnchanged: boolean): Promise<string | null> => {
        applyRestoredToStore(buildRestored())
        if (!persistWhenUnchanged && concurrentVersion === 0) return null
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const version = concurrentVersion
          const snapshot = buildRestored()
          applyRestoredToStore(snapshot)
          const restored = await persistAppSettings(snapshot)
          if (!restored.success) {
            applyRestoredToStore(buildRestored())
            return restored.error || 'settings restore failed'
          }
          if (concurrentVersion === version) {
            applyRestoredToStore(snapshot)
            return null
          }
          // Another preference changed during the restore write. Loop with
          // the fresh merged record and supersede it with an immediate write.
        }
        applyRestoredToStore(buildRestored())
        return 'settings changed repeatedly while restoring them; reload before changing settings'
      }

      try {
        const written = await persistAppSettings(defaults)
        if (!written.success) {
          const restoredError = await restoreFailedReset(false)
          const parts = [`Could not reset settings: ${written.error || 'settings write failed'}`]
          if (restoredError !== null) {
            parts.push(
              `Saved settings could not be restored: ${restoredError}. Reload before changing settings.`
            )
          } else {
            parts.push('Your previous settings were restored.')
          }
          throw new Error(parts.join(' '))
        }
        let hostFailure: string | null = null
        try {
          if (typeof acpApi.setGroupMaxHops !== 'function') {
            throw new Error('host cannot apply group chat limit')
          }
          await acpApi.setGroupMaxHops(DEFAULT_APP_SETTINGS.groupMaxHops)
        } catch (error) {
          hostFailure = errorMessage(error)
        }
        if (hostFailure !== null) {
          let hostRollbackError: string | null = null
          if (previous.groupMaxHops !== DEFAULT_APP_SETTINGS.groupMaxHops) {
            hostRollbackError = await rollbackGroupMaxHops(previous.groupMaxHops)
          }
          const restoredError = await restoreFailedReset(true)
          const parts = [`Could not reset group chat limit: ${hostFailure}.`]
          if (restoredError !== null) {
            parts.push(
              `Saved settings could not be restored: ${restoredError}. Reload before changing settings.`
            )
          } else {
            parts.push('Your previous settings were restored.')
          }
          if (hostRollbackError !== null) {
            parts.push(
              `The host could not be restored to ${previous.groupMaxHops}: ${hostRollbackError}. Reload Trellis or set the limit again to resynchronize the host.`
            )
          }
          throw new Error(parts.join(' '))
        }
        // Reset returns the panels to their defaults through the shell-layout
        // actions: Rail and SSH section open, right panel closed (Paper 2.2).
        applyPanelVisibility('sidebarVisible', true)
        useShellLayoutStore.getState().resetSidePanelVisibility()
        applyPanelVisibility('sshPanelVisible', true)
        // Clear the in-process ACP timeout overrides too (mirrors the load
        // hook's push, so a reset doesn't leave stale overrides in the Rust core).
        try {
          await acpApi.setTurnTimeout(DEFAULT_APP_SETTINGS.acpTurnTimeoutSecs)
        } catch (error) {
          console.error('Failed to clear ACP turn timeout on reset:', error)
        }
        try {
          await acpApi.setTurnIdleTimeout(DEFAULT_APP_SETTINGS.acpTurnIdleTimeoutSecs)
        } catch (error) {
          console.error('Failed to clear ACP turn idle timeout on reset:', error)
        }
        try {
          await acpApi.setSessionNewTimeout(DEFAULT_APP_SETTINGS.acpSessionNewTimeoutSecs)
        } catch (error) {
          console.error('Failed to clear ACP session/new timeout on reset:', error)
        }
        try {
          await acpApi.setSessionReopenTimeout(DEFAULT_APP_SETTINGS.acpSessionReopenTimeoutSecs)
        } catch (error) {
          console.error('Failed to clear ACP session reopen timeout on reset:', error)
        }
        await queueAgentIdleWindowPush(DEFAULT_APP_SETTINGS.agentIdleWindowSecs)
      } finally {
        unsubscribe()
      }
    })
  }, [resetToDefaults])
}
