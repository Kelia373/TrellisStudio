import {
  type DownloadProgress,
  type UpdateInfo,
  UpdaterErrorCodes,
  type UpdateState
} from '@shared/types/updater.types'
import { create } from 'zustand'
import { useShallow } from 'zustand/shallow'
import { isTauriContext } from '@/lib/tauri-runtime'
import { hasActiveTerminalSessions } from '@/lib/tauri-safe-update'
import {
  getUpdateChannel,
  setUpdateChannel as tauriSetUpdateChannel
} from '@/lib/tauri-update-channel'
import {
  clearPendingUpdate,
  DEFAULT_UPDATE_CHANNEL,
  isUpdateChannelAvailable,
  isUpdateDownloaded,
  registerUpdateEventHandlers,
  type TauriUpdaterEventHandlers,
  checkForUpdates as tauriCheckForUpdates,
  downloadUpdate as tauriDownloadUpdate,
  getAutoUpdateEnabled as tauriGetAutoUpdateEnabled,
  getUpdaterState as tauriGetUpdaterState,
  installAndRestart as tauriInstallAndRestart,
  isInManualUpdateMode as tauriIsInManualUpdateMode,
  isPortableInstall as tauriIsPortableInstall,
  reconcilePendingUpdateInstall as tauriReconcilePendingUpdateInstall,
  setAutoUpdateEnabled as tauriSetAutoUpdateEnabled,
  setPortableInstallMode as tauriSetPortableInstallMode,
  setPortableInstallStatus as tauriSetPortableInstallStatus,
  type UpdateChannel
} from '@/lib/tauri-updater-api'
import {
  clearSkippedVersion,
  getSkippedVersion,
  isVersionSkipped,
  skipVersion as tauriSkipVersion
} from '@/lib/tauri-version-skip'

/** The updater step that produced the current error. */
export type UpdaterErrorSource = 'check' | 'backup' | 'download' | 'install'

const RETRY_DELAYS_MS = [5000, 30000, 300000] as const
const BASE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000
const CHECK_STAGGER_MS = 2 * 60 * 60 * 1000

let periodicCheckTimer: ReturnType<typeof setTimeout> | null = null
let activeTauriUpdaterUnsubscribe: (() => void) | null = null
let isInitialized = false
let initializationPromise: Promise<void> | null = null
let hasCompletedStartupAutoCheck = false
let updaterLifecycleGeneration = 0
// Bumped on a channel switch / explicit reset so results from an in-flight
// check or download are discarded instead of written into the new channel.
let updaterOperationGeneration = 0
// A manual check requested while a background check was already running.
let queuedManualCheck = false

/**
 * `tauri dev` / `bun run dev` builds have Tauri's injected globals and Vite's
 * DEV flag. They must never check, download or install a release update: the
 * debug binary is not the installed app and its updater plugin is not
 * registered. Production builds have DEV=false.
 */
function isDevDesktopBuild(): boolean {
  return (
    import.meta.env.DEV &&
    typeof window !== 'undefined' &&
    typeof (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ !== 'undefined'
  )
}

function clearPeriodicCheckTimer(): void {
  if (periodicCheckTimer) {
    clearTimeout(periodicCheckTimer)
    periodicCheckTimer = null
  }
}

function getPeriodicDelayMs(): number {
  return BASE_CHECK_INTERVAL_MS + Math.floor(Math.random() * CHECK_STAGGER_MS)
}

/**
 * Updater store state interface
 * Manages the state for application auto-updater functionality
 */
export interface UpdaterStoreState {
  // State
  updateAvailable: boolean
  version: string | null
  downloaded: boolean
  downloadProgress: number
  skippedVersion: string | null
  isChecking: boolean
  isDownloading: boolean
  /** True while a download runs the pre-update backup, before any package bytes. */
  isPreparingDownload: boolean
  error: string | null
  /** Which step produced `error`, so the UI names the failure correctly. */
  errorSource: UpdaterErrorSource | null
  lastChecked: Date | null
  autoUpdateEnabled: boolean
  releaseNotes: string | null
  releaseNotesI18n: Record<string, string> | null
  hasActiveTerminals: boolean
  isManualUpdateMode: boolean
  /** True for Windows portable zip builds: updates always open the zip URL. */
  isPortableInstall: boolean
  /** True when the portable probe failed/timed out: updates fall back to manual. */
  isPortableInstallUnknown: boolean
  /** Target version of an install that did not take effect on the last launch. */
  failedUpdateVersion: string | null
  /** Monotonic id bumped by a manual check that found an update; bypasses the reminder quiet period. */
  manualUpdatePromptId: number
  updateChannel: UpdateChannel

  // Actions
  checkForUpdates: (options?: { manual?: boolean }) => Promise<void>
  downloadUpdate: () => Promise<void>
  installAndRestart: () => Promise<void>
  skipVersion: (version: string) => Promise<void>
  setError: (error: string | null) => void
  setAutoUpdateEnabled: (enabled: boolean) => Promise<void>
  setUpdateChannel: (channel: UpdateChannel) => Promise<void>
  initializeUpdater: (options?: { autoCheck?: boolean }) => Promise<void>
  schedulePeriodicChecks: (generation?: number) => void
  stopPeriodicChecks: () => void
  runCheckWithRetry: (generation?: number) => Promise<void>

  // Internal actions (for IPC event listeners)
  _setUpdateAvailable: (info: UpdateInfo) => void
  _setUpdateDownloaded: (info: UpdateInfo) => void
  _setDownloadProgress: (progress: DownloadProgress) => void
  _setUpdaterError: (error: string, code?: string) => void
  _initializeState: (state: UpdateState) => void
}

/**
 * Updater Zustand store
 * Manages application update state and provides actions for update operations
 */
export const useUpdaterStore = create<UpdaterStoreState>((set, get) => ({
  // Initial state
  updateAvailable: false,
  version: null,
  downloaded: false,
  downloadProgress: 0,
  skippedVersion: null,
  isChecking: false,
  isDownloading: false,
  isPreparingDownload: false,
  error: null,
  errorSource: null,
  lastChecked: null,
  autoUpdateEnabled: true,
  releaseNotes: null,
  releaseNotesI18n: null,
  hasActiveTerminals: false,
  isManualUpdateMode: false,
  isPortableInstall: false,
  isPortableInstallUnknown: false,
  failedUpdateVersion: null,
  manualUpdatePromptId: 0,
  updateChannel: 'stable',

  /**
   * Check for available updates via the Tauri updater plugin.
   *
   * `manual: true` marks a user-initiated check from About/menu: when a newer
   * version is found it bumps `manualUpdatePromptId` so the renderer shows the
   * update toast immediately, bypassing the 24-hour "remind me tomorrow"
   * quiet period that background checks honor.
   */
  checkForUpdates: async (options?: { manual?: boolean }): Promise<void> => {
    if (isDevDesktopBuild()) return
    const { isChecking, updateChannel, isPortableInstall, isPortableInstallUnknown } = get()
    if (isChecking) {
      // Keep the user's manual intent: when the background check finishes and
      // finds an update, it still bumps manualUpdatePromptId so the toast shows.
      if (options?.manual === true) queuedManualCheck = true
      return
    }
    const isManualCheck = options?.manual === true
    const generation = updaterOperationGeneration
    const channelAtStart = updateChannel
    const isStale = (): boolean =>
      generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart
    const portableAtStart = isPortableInstall || isPortableInstallUnknown

    set({ isChecking: true, error: null, errorSource: null })

    try {
      const activeTerminals = hasActiveTerminalSessions()
      set({ hasActiveTerminals: activeTerminals })

      const updateInfo = await tauriCheckForUpdates(updateChannel)
      if (isStale()) return
      const checkedAt = new Date()
      const manualRequested = isManualCheck || queuedManualCheck
      queuedManualCheck = false

      if (!updateInfo) {
        await clearPendingUpdate()
        if (isStale()) return
        set({
          updateAvailable: false,
          downloaded: false,
          version: null,
          downloadProgress: 0,
          releaseNotes: null,
          releaseNotesI18n: null,
          error: null,
          lastChecked: checkedAt,
          isManualUpdateMode: false,
          failedUpdateVersion: null
        })
        return
      }

      const skippedVersion = await getSkippedVersion()
      if (isStale()) return
      const shouldSkipVersion = await isVersionSkipped(updateInfo.version)
      if (isStale()) return
      // A portable zip has no NSIS install location: always use the manual
      // "download the portable zip" flow instead of the in-app installer. An
      // unknown probe is treated the same way (fail closed, manual updates).
      if (isPortableInstall) tauriSetPortableInstallMode(true)
      else if (isPortableInstallUnknown) tauriSetPortableInstallStatus('unknown')
      const manualMode = updateInfo.installMode === 'manual' || portableAtStart
      const releaseNotesI18n = updateInfo.releaseNotesI18n ?? null

      if (shouldSkipVersion) {
        set({
          skippedVersion,
          updateAvailable: false,
          downloaded: false,
          version: updateInfo.version,
          releaseNotes: updateInfo.releaseNotes ?? null,
          releaseNotesI18n,
          downloadProgress: 0,
          error: null,
          lastChecked: checkedAt,
          isManualUpdateMode: manualMode,
          failedUpdateVersion: null
        })
        return
      }

      if (skippedVersion && skippedVersion !== updateInfo.version) {
        await clearSkippedVersion()
        if (isStale()) return
        set({ skippedVersion: null })
      }

      // A re-check that finds the version already downloaded keeps it ready to
      // install; the facade keeps the downloaded package for the same version.
      const alreadyDownloaded = !manualMode && isUpdateDownloaded(updateInfo.version)
      set({
        updateAvailable: true,
        downloaded: alreadyDownloaded,
        version: updateInfo.version,
        releaseNotes: updateInfo.releaseNotes ?? null,
        releaseNotesI18n,
        downloadProgress: alreadyDownloaded ? 100 : 0,
        error: null,
        lastChecked: checkedAt,
        failedUpdateVersion: null,
        // The update mode, not the channel, decides the UI: a nightly whose
        // signed check fell back to the release page is a manual update, and a
        // portable zip always updates by opening the zip download.
        isManualUpdateMode: manualMode,
        manualUpdatePromptId: manualRequested
          ? get().manualUpdatePromptId + 1
          : get().manualUpdatePromptId
      })
    } catch (err) {
      if (isStale()) return
      queuedManualCheck = false
      const errorMessage = err instanceof Error ? err.message : 'Failed to check for updates'
      set({ error: errorMessage, errorSource: 'check' })
    } finally {
      if (!isStale()) set({ isChecking: false })
    }
  },

  /**
   * Download the available update via the Tauri updater plugin
   */
  downloadUpdate: async (): Promise<void> => {
    const {
      isDownloading,
      updateAvailable,
      isManualUpdateMode,
      isPortableInstall,
      isPortableInstallUnknown,
      updateChannel
    } = get()
    if (isDownloading || !updateAvailable) return
    // Capture the mode before awaiting: a check that finishes mid-download
    // must not turn an opened release page into a staged update.
    const isManualAction = isManualUpdateMode || isPortableInstall || isPortableInstallUnknown
    if (isPortableInstall) tauriSetPortableInstallMode(true)
    else if (isPortableInstallUnknown) tauriSetPortableInstallStatus('unknown')
    const generation = updaterOperationGeneration
    const channelAtStart = updateChannel

    set({
      isDownloading: true,
      isPreparingDownload: true,
      error: null,
      errorSource: null,
      downloadProgress: 0
    })

    try {
      const result = await tauriDownloadUpdate((progress) => {
        // Progress from a superseded channel/generation is dropped.
        if (generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart) {
          return
        }
        get()._setDownloadProgress(progress)
      })

      if (generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart) {
        return
      }

      const facadeSwitchedToManual = tauriIsInManualUpdateMode()
      if (result.success && (isManualAction || facadeSwitchedToManual)) {
        // A manual update only opened the release page: nothing is staged, so
        // it must not look like a downloaded, ready-to-install update.
        set({
          downloaded: false,
          downloadProgress: 0,
          error: null,
          ...(facadeSwitchedToManual ? { isManualUpdateMode: true } : {})
        })
      } else if (result.success) {
        set({
          downloaded: true,
          downloadProgress: 100,
          error: null
        })
      } else {
        const isBackupFailure =
          result.code === UpdaterErrorCodes.BACKUP_FAILED ||
          result.code === UpdaterErrorCodes.DISK_SPACE_INSUFFICIENT
        set({
          error: result.error ?? 'Failed to download update',
          errorSource: isBackupFailure ? 'backup' : 'download',
          downloaded: false,
          downloadProgress: 0
        })
      }
    } catch (err) {
      if (generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart) {
        return
      }
      const errorMessage = err instanceof Error ? err.message : 'Failed to download update'
      set({
        error: errorMessage,
        errorSource: 'download',
        downloaded: false,
        downloadProgress: 0
      })
    } finally {
      set({ isDownloading: false, isPreparingDownload: false })
    }
  },

  /**
   * Install the downloaded update and restart the application
   */
  installAndRestart: async (): Promise<void> => {
    const {
      downloaded,
      isManualUpdateMode,
      isPortableInstall,
      isPortableInstallUnknown,
      updateAvailable,
      updateChannel
    } = get()
    const portable = isPortableInstall || isPortableInstallUnknown
    // A manual/portable update has nothing to stage: this opens its download page.
    if (!downloaded && !((isManualUpdateMode || portable) && updateAvailable)) return
    if (isPortableInstall) tauriSetPortableInstallMode(true)
    else if (isPortableInstallUnknown) tauriSetPortableInstallStatus('unknown')
    const generation = updaterOperationGeneration
    const channelAtStart = updateChannel

    set({ error: null, errorSource: null })

    try {
      const result = await tauriInstallAndRestart()
      if (generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart) {
        return
      }
      if (!result.success) {
        // The facade drops the staged package on failure; mirror that in the
        // store so a retry re-downloads and re-verifies instead of reinstalling
        // a failed package. The previous app version keeps running.
        set({
          error: result.error ?? 'Failed to install update',
          errorSource: 'install',
          downloaded: false,
          downloadProgress: 0
        })
      }
    } catch (err) {
      if (generation !== updaterOperationGeneration || get().updateChannel !== channelAtStart) {
        return
      }
      const errorMessage = err instanceof Error ? err.message : 'Failed to install update'
      set({
        error: errorMessage,
        errorSource: 'install',
        downloaded: false,
        downloadProgress: 0
      })
    }
  },

  /**
   * Skip a specific version update
   */
  skipVersion: async (version: string): Promise<void> => {
    set({ error: null, errorSource: null })

    try {
      await tauriSkipVersion(version)
      set({
        skippedVersion: version,
        updateAvailable: false,
        downloaded: false,
        releaseNotes: null,
        releaseNotesI18n: null
      })
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to skip version'
      set({ error: errorMessage, errorSource: null })
    }
  },

  /**
   * Set error state manually
   */
  setError: (error: string | null): void => {
    set({ error, errorSource: null })
  },

  /**
   * Enable or disable auto-updates
   */
  setAutoUpdateEnabled: async (enabled: boolean): Promise<void> => {
    set({ error: null, errorSource: null })

    const applyAutoUpdateSetting = async (): Promise<void> => {
      set({ autoUpdateEnabled: enabled })

      if (!enabled) {
        updaterLifecycleGeneration += 1
        clearPeriodicCheckTimer()
        return
      }

      if (isInitialized) {
        const generation = updaterLifecycleGeneration
        await get().runCheckWithRetry(generation)
        if (generation !== updaterLifecycleGeneration) return
        get().schedulePeriodicChecks(generation)
      }
    }

    try {
      const result = await tauriSetAutoUpdateEnabled(enabled)
      if (!result.success) {
        set({
          error: result.error ?? 'Failed to update auto-update setting',
          errorSource: null
        })
      } else {
        await applyAutoUpdateSetting()
      }
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to update auto-update setting'
      set({ error: errorMessage, errorSource: null })
    }
  },

  /**
   * Switch the release channel and re-check against the new manifest. The
   * preference is persisted via the updater-preferences store so it survives a
   * restart.
   *
   * `clearPendingUpdate()` resets the module-level stale update state in
   * `tauri-updater-api.ts` (`pendingTauriUpdate`, `downloadedUpdate`,
   * `manualUpdateInfo`, `downloadedVersion`, `preparedUpdateVersion`,
   * `isManualUpdateMode`) so a stale stable `Update` object — or its in-memory
   * downloaded bytes — can never be installed after switching to nightly.
   *
   * The re-check only fires when `autoUpdateEnabled` is true: switching channel
   * while auto-update is off clears state + persists the preference; the next
   * manual check (or a later enable) uses the new channel. The periodic loop,
   * if running, resumes on its own cadence.
   */
  setUpdateChannel: async (channel: UpdateChannel): Promise<void> => {
    // A download is in flight: the UI disables the control and the store
    // refuses the switch so the old channel's bytes can never be installed.
    if (get().isDownloading || get().isPreparingDownload) return
    if (!isUpdateChannelAvailable(channel)) {
      // Early Access (nightly) is not open yet. Keep the current channel and
      // make sure an old persisted nightly value is rewritten to stable.
      if (get().updateChannel !== DEFAULT_UPDATE_CHANNEL) {
        set({ updateChannel: DEFAULT_UPDATE_CHANNEL })
      }
      try {
        await tauriSetUpdateChannel(DEFAULT_UPDATE_CHANNEL)
      } catch {
        // Ignore persistence failures; the in-memory state is already stable.
      }
      return
    }
    // Invalidate any in-flight check/download for the previous channel before
    // awaiting persistence. Their results will be discarded and handles closed.
    updaterOperationGeneration += 1
    queuedManualCheck = false
    set({ error: null, errorSource: null, isChecking: false })

    try {
      await tauriSetUpdateChannel(channel)
      // Reset the facade's module-level pending/downloaded state BEFORE
      // clearing store state + re-checking, so a stale stable `Update` (and its
      // downloaded bytes) can't survive into the new channel.
      await clearPendingUpdate()
      set({
        updateChannel: channel,
        updateAvailable: false,
        downloaded: false,
        version: null,
        downloadProgress: 0,
        releaseNotes: null,
        releaseNotesI18n: null,
        // The manual flag described the previous channel's check, and
        // clearPendingUpdate already reset it in the facade. The next check of
        // this channel sets it again if that check falls back to manual.
        isManualUpdateMode: false
      })

      // Re-check only when auto-update is enabled — switching channel while
      // auto-update is off just persists the preference; the next manual check
      // uses the new channel.
      if (get().autoUpdateEnabled) {
        const generation = updaterLifecycleGeneration
        await get().runCheckWithRetry(generation)
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Failed to switch update channel'
      set({ error: errorMessage, errorSource: null })
    }
  },

  initializeUpdater: async (options?: { autoCheck?: boolean }): Promise<void> => {
    const currentGeneration = updaterLifecycleGeneration

    // #843: the desktop updater has no web transport — registering its event
    // handlers / state probes on a browser root throws into the error state
    // on every page load. Initialize only on the desktop root; the Updates
    // preferences section already renders a read-only server-version card on
    // web.
    if (!isTauriContext()) return

    if (initializationPromise) {
      await initializationPromise
      if (currentGeneration !== updaterLifecycleGeneration) return

      if (
        options?.autoCheck === true &&
        !isDevDesktopBuild() &&
        !hasCompletedStartupAutoCheck &&
        get().autoUpdateEnabled
      ) {
        await get().runCheckWithRetry(currentGeneration)
        if (currentGeneration !== updaterLifecycleGeneration) return
        hasCompletedStartupAutoCheck = true
      }
      return
    }

    if (isInitialized) {
      if (currentGeneration !== updaterLifecycleGeneration) return

      if (
        options?.autoCheck === true &&
        !isDevDesktopBuild() &&
        !hasCompletedStartupAutoCheck &&
        get().autoUpdateEnabled
      ) {
        await get().runCheckWithRetry(currentGeneration)
        if (currentGeneration !== updaterLifecycleGeneration) return
        hasCompletedStartupAutoCheck = true
      }
      return
    }

    initializationPromise = (async () => {
      isInitialized = true

      try {
        const events: TauriUpdaterEventHandlers = {
          onUpdateAvailable: (update) => {
            get()._setUpdateAvailable({
              version: update.version,
              releaseDate: new Date().toISOString(),
              releaseNotes: update.body ?? undefined,
              isSecurityUpdate: false
            })
          },
          onDownloadProgress: (progress) => {
            get()._setDownloadProgress(progress)
          },
          onUpdateDownloaded: (update) => {
            get()._setUpdateDownloaded({
              version: update.version,
              releaseDate: new Date().toISOString(),
              releaseNotes: update.body ?? undefined,
              isSecurityUpdate: false
            })
          },
          onError: (error) => {
            get()._setUpdaterError(error)
          }
        }

        if (currentGeneration !== updaterLifecycleGeneration) return
        activeTauriUpdaterUnsubscribe?.()
        activeTauriUpdaterUnsubscribe = registerUpdateEventHandlers(events)

        const stateResult = await tauriGetUpdaterState()
        if (currentGeneration !== updaterLifecycleGeneration) return
        if (stateResult.success) {
          get()._initializeState(stateResult.data)
        } else {
          get()._setUpdaterError(stateResult.error ?? 'Failed to load updater state')
        }

        const autoUpdateResult = await tauriGetAutoUpdateEnabled()
        if (currentGeneration !== updaterLifecycleGeneration) return
        if (autoUpdateResult.success) {
          set({ autoUpdateEnabled: autoUpdateResult.data })
        }

        const skippedVersion = await getSkippedVersion()
        if (currentGeneration !== updaterLifecycleGeneration) return
        set({ skippedVersion })

        const persistedChannel = await getUpdateChannel()
        if (currentGeneration !== updaterLifecycleGeneration) return
        // Only hydrate the persisted channel when the user hasn't already
        // selected one during the async init window — a concurrent
        // setUpdateChannel would otherwise be reverted to the persisted value.
        // An old persisted `nightly` is safely migrated back to stable because
        // the Early Access pipeline is not open yet.
        if (get().updateChannel === DEFAULT_UPDATE_CHANNEL) {
          if (isUpdateChannelAvailable(persistedChannel)) {
            set({ updateChannel: persistedChannel })
          } else {
            set({ updateChannel: DEFAULT_UPDATE_CHANNEL })
            try {
              await tauriSetUpdateChannel(DEFAULT_UPDATE_CHANNEL)
            } catch {
              // Best-effort migration; the in-memory channel is already stable.
            }
            if (currentGeneration !== updaterLifecycleGeneration) return
          }
        }

        const failedUpdateVersion = await tauriReconcilePendingUpdateInstall()
        if (currentGeneration !== updaterLifecycleGeneration) return
        set({ failedUpdateVersion })

        const portableStatus = await tauriIsPortableInstall()
        if (currentGeneration !== updaterLifecycleGeneration) return
        const portableUnknown = portableStatus === null
        const portable = portableStatus === true
        if (portableUnknown) tauriSetPortableInstallStatus('unknown')
        else tauriSetPortableInstallMode(portable)
        set((current) => ({
          isPortableInstall: portable,
          isPortableInstallUnknown: portableUnknown,
          // A hydrated pending update on a portable/unknown build must go
          // through the manual flow, never the in-app installer.
          ...((portable || portableUnknown) && current.updateAvailable
            ? { isManualUpdateMode: true }
            : {})
        }))

        if (options?.autoCheck === true && !isDevDesktopBuild() && get().autoUpdateEnabled) {
          await get().runCheckWithRetry(currentGeneration)
          if (currentGeneration !== updaterLifecycleGeneration) return
          hasCompletedStartupAutoCheck = true
        }

        if (get().autoUpdateEnabled && !isDevDesktopBuild()) {
          get().schedulePeriodicChecks(currentGeneration)
        }
      } catch (err) {
        isInitialized = false
        const errorMessage = err instanceof Error ? err.message : 'Failed to initialize updater'
        set({ error: errorMessage, errorSource: null })
      } finally {
        initializationPromise = null
      }
    })()

    await initializationPromise
  },

  schedulePeriodicChecks: (generation?: number): void => {
    if (isDevDesktopBuild()) return
    const targetGeneration = generation ?? updaterLifecycleGeneration
    if (targetGeneration !== updaterLifecycleGeneration) return

    clearPeriodicCheckTimer()

    const scheduleNext = () => {
      if (targetGeneration !== updaterLifecycleGeneration) return

      periodicCheckTimer = setTimeout(async () => {
        if (targetGeneration !== updaterLifecycleGeneration) return

        try {
          if (get().autoUpdateEnabled) {
            await get().runCheckWithRetry(targetGeneration)
          }
        } finally {
          if (targetGeneration === updaterLifecycleGeneration && get().autoUpdateEnabled) {
            scheduleNext()
          }
        }
      }, getPeriodicDelayMs())
    }

    if (get().autoUpdateEnabled) {
      scheduleNext()
    }
  },

  stopPeriodicChecks: (): void => {
    updaterLifecycleGeneration += 1
    updaterOperationGeneration += 1
    queuedManualCheck = false
    clearPeriodicCheckTimer()
    activeTauriUpdaterUnsubscribe?.()
    activeTauriUpdaterUnsubscribe = null
    initializationPromise = null
    hasCompletedStartupAutoCheck = false
    isInitialized = false
  },

  runCheckWithRetry: async (generation?: number): Promise<void> => {
    const targetGeneration = generation ?? updaterLifecycleGeneration

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      if (targetGeneration !== updaterLifecycleGeneration || !get().autoUpdateEnabled) return

      await get().checkForUpdates()

      if (targetGeneration !== updaterLifecycleGeneration || !get().autoUpdateEnabled) return

      const currentError = get().error
      if (!currentError) return

      if (attempt === RETRY_DELAYS_MS.length) return

      const delay = RETRY_DELAYS_MS[attempt]
      await new Promise<void>((resolve) => {
        setTimeout(() => resolve(), delay)
      })
    }
  },

  /**
   * Internal action: Called when update becomes available (IPC event)
   */
  _setUpdateAvailable: (info: UpdateInfo): void => {
    set({
      updateAvailable: true,
      version: info.version,
      downloaded: false,
      downloadProgress: 0,
      releaseNotes: info.releaseNotes ?? null,
      releaseNotesI18n: info.releaseNotesI18n ?? null,
      error: null
    })
  },

  /**
   * Internal action: Called when update is downloaded (IPC event)
   */
  _setUpdateDownloaded: (info: UpdateInfo): void => {
    set({
      updateAvailable: true,
      version: info.version,
      downloaded: true,
      downloadProgress: 100,
      releaseNotes: info.releaseNotes ?? null,
      releaseNotesI18n: info.releaseNotesI18n ?? null,
      isDownloading: false,
      error: null
    })
  },

  /**
   * Internal action: Called when download progress updates (IPC event)
   */
  _setDownloadProgress: (progress: DownloadProgress): void => {
    set({ downloadProgress: progress.percent, isPreparingDownload: false })
  },

  /**
   * Internal action: Called when updater error occurs (IPC event)
   */
  _setUpdaterError: (error: string, code?: string): void => {
    set({
      error: code ? `${error} (${code})` : error,
      errorSource: null,
      isChecking: false,
      isDownloading: false,
      hasActiveTerminals: hasActiveTerminalSessions()
    })
  },

  /**
   * Internal action: Initialize state from main process
   */
  _initializeState: (state: UpdateState): void => {
    set((current) => ({
      updateAvailable: state.updateAvailable,
      version: state.version,
      downloaded: state.downloaded,
      downloadProgress: state.downloadProgress?.percent ?? 0,
      isChecking: state.isChecking,
      isDownloading: state.isDownloading,
      error: state.error,
      errorSource: null,
      lastChecked: state.lastChecked ? new Date(state.lastChecked) : null,
      autoUpdateEnabled: current.autoUpdateEnabled,
      releaseNotes: null,
      releaseNotesI18n: null,
      hasActiveTerminals: hasActiveTerminalSessions(),
      isManualUpdateMode: state.isManualUpdateMode ?? false
    }))
  }
}))

// ============================================================================
// SELECTORS (for performance - use useShallow pattern)
// ============================================================================

/**
 * Selector: Check if an update is available
 */
export function useUpdateAvailable(): boolean {
  return useUpdaterStore((state) => state.updateAvailable)
}

/**
 * Selector: Get the available version
 */
export function useUpdateVersion(): string | null {
  return useUpdaterStore((state) => state.version)
}

/**
 * Selector: Check if update is downloaded and ready to install
 */
export function useUpdateDownloaded(): boolean {
  return useUpdaterStore((state) => state.downloaded)
}

/**
 * Selector: Get download progress (0-100)
 */
export function useDownloadProgress(): number {
  return useUpdaterStore((state) => state.downloadProgress)
}

/**
 * Selector: Check if currently checking for updates
 */
export function useIsChecking(): boolean {
  return useUpdaterStore((state) => state.isChecking)
}

/**
 * Selector: Check if currently downloading update
 */
export function useIsDownloading(): boolean {
  return useUpdaterStore((state) => state.isDownloading)
}

/**
 * Selector: Get updater error message
 */
export function useUpdaterError(): string | null {
  return useUpdaterStore((state) => state.error)
}

/**
 * Selector: Get last checked timestamp
 */
export function useLastChecked(): Date | null {
  return useUpdaterStore((state) => state.lastChecked)
}

/**
 * Selector: Check if auto-update is enabled
 */
export function useAutoUpdateEnabled(): boolean {
  return useUpdaterStore((state) => state.autoUpdateEnabled)
}

/**
 * Selector: Get the active release channel
 */
export function useUpdateChannel(): UpdateChannel {
  return useUpdaterStore((state) => state.updateChannel)
}

/**
 * Selector: Get skipped version
 */
export function useSkippedVersion(): string | null {
  return useUpdaterStore((state) => state.skippedVersion)
}

/**
 * Selector: Get updater state object (all state except actions)
 */
export function useUpdaterState() {
  return useUpdaterStore(
    useShallow((state) => ({
      updateAvailable: state.updateAvailable,
      version: state.version,
      downloaded: state.downloaded,
      downloadProgress: state.downloadProgress,
      skippedVersion: state.skippedVersion,
      isChecking: state.isChecking,
      isDownloading: state.isDownloading,
      isPreparingDownload: state.isPreparingDownload,
      error: state.error,
      errorSource: state.errorSource,
      lastChecked: state.lastChecked,
      autoUpdateEnabled: state.autoUpdateEnabled,
      releaseNotes: state.releaseNotes,
      releaseNotesI18n: state.releaseNotesI18n,
      hasActiveTerminals: state.hasActiveTerminals,
      isManualUpdateMode: state.isManualUpdateMode,
      isPortableInstall: state.isPortableInstall,
      isPortableInstallUnknown: state.isPortableInstallUnknown,
      failedUpdateVersion: state.failedUpdateVersion,
      manualUpdatePromptId: state.manualUpdatePromptId,
      updateChannel: state.updateChannel
    }))
  )
}

/**
 * Selector: Get updater actions (all actions except state)
 */
export function useUpdaterActions() {
  return useUpdaterStore(
    useShallow((state) => ({
      checkForUpdates: state.checkForUpdates,
      downloadUpdate: state.downloadUpdate,
      installAndRestart: state.installAndRestart,
      skipVersion: state.skipVersion,
      setError: state.setError,
      setAutoUpdateEnabled: state.setAutoUpdateEnabled,
      setUpdateChannel: state.setUpdateChannel,
      initializeUpdater: state.initializeUpdater,
      schedulePeriodicChecks: state.schedulePeriodicChecks,
      stopPeriodicChecks: state.stopPeriodicChecks,
      runCheckWithRetry: state.runCheckWithRetry
    }))
  )
}

/**
 * Selector: Get internal actions (for IPC event setup)
 * These should only be used in a component that sets up IPC listeners
 */
export function useUpdaterInternalActions() {
  return useUpdaterStore(
    useShallow((state) => ({
      _setUpdateAvailable: state._setUpdateAvailable,
      _setUpdateDownloaded: state._setUpdateDownloaded,
      _setDownloadProgress: state._setDownloadProgress,
      _setUpdaterError: state._setUpdaterError,
      _initializeState: state._initializeState
    }))
  )
}

// Raw store export for accessing store outside of React components
// Usage: updaterStore.getState()
export const updaterStore = useUpdaterStore

/**
 * @internal Testing only — reset the module-level lifecycle flags so
 * `initializeUpdater` runs again after a test that pinned the web no-op
 * path (isTauriContext() false) or completed an initialization cycle.
 */
export function _resetUpdaterLifecycleForTesting(): void {
  isInitialized = false
  initializationPromise = null
  hasCompletedStartupAutoCheck = false
  updaterLifecycleGeneration += 1
  updaterOperationGeneration += 1
  queuedManualCheck = false
  clearPeriodicCheckTimer()
  activeTauriUpdaterUnsubscribe?.()
  activeTauriUpdaterUnsubscribe = null
}
