import type { DownloadProgress, UpdateInfo, UpdateState } from '@shared/types/updater.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as tauriSafeUpdate from '@/lib/tauri-safe-update'
import * as tauriUpdateChannel from '@/lib/tauri-update-channel'
import * as tauriUpdaterApi from '@/lib/tauri-updater-api'
import * as tauriVersionSkip from '@/lib/tauri-version-skip'
import { _resetUpdaterLifecycleForTesting, useUpdaterStore } from './updater-store'

vi.mock('@/lib/tauri-updater-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/tauri-updater-api')>('@/lib/tauri-updater-api')
  return {
    ...actual,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    installAndRestart: vi.fn(),
    getUpdaterState: vi.fn(),
    setAutoUpdateEnabled: vi.fn(),
    getAutoUpdateEnabled: vi.fn(),
    registerUpdateEventHandlers: vi.fn(() => () => {}),
    clearPendingUpdate: vi.fn(),
    isUpdateDownloaded: vi.fn(() => false),
    isInManualUpdateMode: vi.fn(() => false),
    isPortableInstall: vi.fn(async () => false),
    reconcilePendingUpdateInstall: vi.fn(async () => null),
    setPortableInstallMode: vi.fn(),
    setPortableInstallStatus: vi.fn()
  }
})

vi.mock('@/lib/tauri-version-skip', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tauri-version-skip')>(
    '@/lib/tauri-version-skip'
  )
  return {
    ...actual,
    getSkippedVersion: vi.fn(),
    skipVersion: vi.fn(),
    clearSkippedVersion: vi.fn(),
    isVersionSkipped: vi.fn()
  }
})

vi.mock('@/lib/tauri-safe-update', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/tauri-safe-update')>('@/lib/tauri-safe-update')
  return {
    ...actual,
    hasActiveTerminalSessions: vi.fn(() => false)
  }
})

// `initializeUpdater` persists/loads the channel preference via this facade.
// Mock it so the init flow reaches `checkForUpdates` instead of rejecting on
// the missing Tauri `plugin-store` runtime under jsdom.
vi.mock('@/lib/tauri-update-channel', async () => {
  const actual = await vi.importActual<typeof import('@/lib/tauri-update-channel')>(
    '@/lib/tauri-update-channel'
  )
  return {
    ...actual,
    getUpdateChannel: vi.fn(),
    setUpdateChannel: vi.fn()
  }
})

// #843: `initializeUpdater` no-ops off-desktop, so the init-flow suite pins the
// desktop context (jsdom's default is web) and the web-gating test flips it.
// ONE top-level mock answers from this hoisted flag. The file used to register
// three conflicting hoisted `vi.mock('@/lib/tauri-runtime')` calls (desktop,
// web, desktop) and rely on source order for the winner, but vitest resolves
// consecutive mocks in parallel, so the last one to finish resolving wins. Under
// CI load the web variant could win and turn every `initializeUpdater` call
// into the no-op, failing the init and channel-hydration tests at random.
const runtime = vi.hoisted(() => ({ isTauri: true }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => runtime.isTauri
}))

const INITIAL_UPDATER_STATE: UpdateState = {
  updateAvailable: false,
  downloaded: false,
  version: null,
  isChecking: false,
  isDownloading: false,
  downloadProgress: null,
  error: null,
  lastChecked: null
}

beforeEach(() => {
  // Back to the desktop context and reset the module lifecycle flags so each
  // test re-initializes.
  runtime.isTauri = true
  _resetUpdaterLifecycleForTesting()
  useUpdaterStore.getState().stopPeriodicChecks()
  vi.clearAllMocks()

  vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue(null)
  vi.mocked(tauriUpdaterApi.downloadUpdate).mockResolvedValue({
    success: true,
    data: undefined
  })
  vi.mocked(tauriUpdaterApi.installAndRestart).mockResolvedValue({
    success: true,
    data: undefined
  })
  vi.mocked(tauriUpdaterApi.getUpdaterState).mockResolvedValue({
    success: true,
    data: INITIAL_UPDATER_STATE
  })
  vi.mocked(tauriUpdaterApi.setAutoUpdateEnabled).mockResolvedValue({
    success: true,
    data: undefined
  })
  vi.mocked(tauriUpdaterApi.getAutoUpdateEnabled).mockResolvedValue({
    success: true,
    data: true
  })
  vi.mocked(tauriUpdaterApi.isPortableInstall).mockResolvedValue(false)
  vi.mocked(tauriUpdaterApi.isInManualUpdateMode).mockReturnValue(false)
  vi.mocked(tauriUpdaterApi.reconcilePendingUpdateInstall).mockResolvedValue(null)
  vi.mocked(tauriUpdaterApi.setPortableInstallMode).mockReturnValue(undefined)
  vi.mocked(tauriUpdaterApi.setPortableInstallStatus).mockReturnValue(undefined)

  vi.mocked(tauriVersionSkip.getSkippedVersion).mockResolvedValue(null)
  vi.mocked(tauriVersionSkip.skipVersion).mockResolvedValue()
  vi.mocked(tauriVersionSkip.clearSkippedVersion).mockResolvedValue()
  vi.mocked(tauriVersionSkip.isVersionSkipped).mockResolvedValue(false)

  vi.mocked(tauriSafeUpdate.hasActiveTerminalSessions).mockReturnValue(false)

  vi.mocked(tauriUpdateChannel.getUpdateChannel).mockResolvedValue('stable')
  vi.mocked(tauriUpdateChannel.setUpdateChannel).mockResolvedValue(undefined)

  useUpdaterStore.setState({
    updateAvailable: false,
    version: null,
    downloaded: false,
    downloadProgress: 0,
    skippedVersion: null,
    isChecking: false,
    isDownloading: false,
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
    // Reset the channel so tests that mutate it (channel-preference suite)
    // stay isolated — the store's create() default is 'stable'.
    updateChannel: 'stable'
  })
})

describe('updater-store', () => {
  describe('checkForUpdates', () => {
    it('should set isChecking during check', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockImplementation(async () => {
        expect(useUpdaterStore.getState().isChecking).toBe(true)
        return null
      })

      await useUpdaterStore.getState().checkForUpdates()

      expect(useUpdaterStore.getState().isChecking).toBe(false)
    })

    it('should not run concurrent checks', async () => {
      useUpdaterStore.setState({ isChecking: true })

      await useUpdaterStore.getState().checkForUpdates()

      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
    })

    it('should populate update state when Tauri returns an available update', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.0.0',
        releaseDate: '2026-01-01T00:00:00.000Z',
        releaseNotes: 'Important fixes',
        releaseNotesI18n: { 'zh-CN': '重要修复', en: 'Important fixes' },
        isSecurityUpdate: false
      })

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(state.updateAvailable).toBe(true)
      expect(state.version).toBe('2.0.0')
      expect(state.releaseNotes).toBe('Important fixes')
      expect(state.releaseNotesI18n).toEqual({ 'zh-CN': '重要修复', en: 'Important fixes' })
      expect(state.lastChecked).toBeInstanceOf(Date)
      expect(state.manualUpdatePromptId).toBe(0)
    })

    it('bumps manualUpdatePromptId only for a manual check that finds an update', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.0.0',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })

      await useUpdaterStore.getState().checkForUpdates()
      expect(useUpdaterStore.getState().manualUpdatePromptId).toBe(0)

      await useUpdaterStore.getState().checkForUpdates({ manual: true })
      expect(useUpdaterStore.getState().manualUpdatePromptId).toBe(1)
    })

    it('forces manual mode and never marks downloads ready for a portable install', async () => {
      useUpdaterStore.setState({ isPortableInstall: true })
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '1.0.1',
        releaseNotes: 'notes',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })

      await useUpdaterStore.getState().checkForUpdates()

      expect(tauriUpdaterApi.setPortableInstallMode).toHaveBeenCalledWith(true)
      const state = useUpdaterStore.getState()
      expect(state.updateAvailable).toBe(true)
      expect(state.isManualUpdateMode).toBe(true)
      expect(state.downloaded).toBe(false)

      await useUpdaterStore.getState().downloadUpdate()
      expect(tauriUpdaterApi.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(useUpdaterStore.getState().downloaded).toBe(false)
    })

    it('should clear pending update state when no update is available', async () => {
      useUpdaterStore.setState({
        updateAvailable: true,
        downloaded: true,
        version: '2.0.0',
        downloadProgress: 100,
        releaseNotes: 'Old notes'
      })

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(tauriUpdaterApi.clearPendingUpdate).toHaveBeenCalled()
      expect(state.updateAvailable).toBe(false)
      expect(state.downloaded).toBe(false)
      expect(state.version).toBeNull()
      expect(state.releaseNotes).toBeNull()
      expect(state.downloadProgress).toBe(0)
    })

    it('should keep version skipped without surfacing update availability', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.0.0',
        releaseDate: '2026-01-01T00:00:00.000Z',
        isSecurityUpdate: false
      })
      vi.mocked(tauriVersionSkip.getSkippedVersion).mockResolvedValue('2.0.0')
      vi.mocked(tauriVersionSkip.isVersionSkipped).mockResolvedValue(true)

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(state.skippedVersion).toBe('2.0.0')
      expect(state.updateAvailable).toBe(false)
      expect(state.version).toBe('2.0.0')
    })

    it('should still check for updates when active terminals exist', async () => {
      vi.mocked(tauriSafeUpdate.hasActiveTerminalSessions).mockReturnValue(true)
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.0.0',
        releaseDate: '2026-01-01T00:00:00.000Z',
        releaseNotes: 'Important fixes',
        isSecurityUpdate: false
      })

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(state.hasActiveTerminals).toBe(true)
      expect(state.updateAvailable).toBe(true)
      expect(state.error).toBeNull()
    })

    it('should surface Tauri updater errors', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockRejectedValue(new Error('Network error'))

      await useUpdaterStore.getState().checkForUpdates()

      expect(useUpdaterStore.getState().error).toBe('Network error')
      expect(useUpdaterStore.getState().isChecking).toBe(false)
      expect(useUpdaterStore.getState().errorSource).toBe('check')
    })

    it('uses the in-app mode for a signed nightly update', async () => {
      useUpdaterStore.setState({ updateChannel: 'nightly', isManualUpdateMode: true })
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '0.5.0-nightly.20261028.101.bbbbbbb',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })

      await useUpdaterStore.getState().checkForUpdates()

      expect(useUpdaterStore.getState().updateAvailable).toBe(true)
      expect(useUpdaterStore.getState().isManualUpdateMode).toBe(false)
    })

    it('uses the manual mode when the nightly check falls back to the release page', async () => {
      useUpdaterStore.setState({ updateChannel: 'nightly' })
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '0.5.0-nightly.20261028.101.bbbbbbb',
        isSecurityUpdate: false,
        downloadUrl: 'https://github.com/gnoviawan/troupe/releases/tag/nightly',
        installMode: 'manual'
      })

      await useUpdaterStore.getState().checkForUpdates()

      expect(useUpdaterStore.getState().updateAvailable).toBe(true)
      expect(useUpdaterStore.getState().isManualUpdateMode).toBe(true)
    })

    // N2: a periodic re-check after the download must not orphan the
    // "ready to install" toast. The facade keeps the downloaded package for the
    // same version, so the store keeps reporting it as downloaded.
    it('keeps a downloaded update ready when a re-check finds the same version', async () => {
      const version = '0.5.0-nightly.20261028.101.bbbbbbb'
      useUpdaterStore.setState({
        updateChannel: 'nightly',
        updateAvailable: true,
        version,
        downloaded: true,
        downloadProgress: 100
      })
      vi.mocked(tauriUpdaterApi.isUpdateDownloaded).mockReturnValue(true)
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version,
        isSecurityUpdate: false,
        installMode: 'in-app'
      })

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(tauriUpdaterApi.isUpdateDownloaded).toHaveBeenCalledWith(version)
      expect(state.downloaded).toBe(true)
      expect(state.downloadProgress).toBe(100)
    })

    it('drops the downloaded state when a re-check finds a newer version', async () => {
      useUpdaterStore.setState({
        updateChannel: 'nightly',
        updateAvailable: true,
        version: '0.5.0-nightly.20261028.101.bbbbbbb',
        downloaded: true,
        downloadProgress: 100
      })
      vi.mocked(tauriUpdaterApi.isUpdateDownloaded).mockReturnValue(false)
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '0.5.0-nightly.20261029.102.ccccccc',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })

      await useUpdaterStore.getState().checkForUpdates()

      const state = useUpdaterStore.getState()
      expect(state.version).toBe('0.5.0-nightly.20261029.102.ccccccc')
      expect(state.downloaded).toBe(false)
      expect(state.downloadProgress).toBe(0)
    })

    it('leaves the manual mode once no update is available', async () => {
      useUpdaterStore.setState({ updateAvailable: true, isManualUpdateMode: true })

      await useUpdaterStore.getState().checkForUpdates()

      expect(useUpdaterStore.getState().isManualUpdateMode).toBe(false)
    })
  })

  describe('download/install/skip actions', () => {
    it('should surface tauri download failure without marking update as downloaded', async () => {
      useUpdaterStore.setState({ updateAvailable: true, downloaded: false })
      vi.mocked(tauriUpdaterApi.downloadUpdate).mockResolvedValue({
        success: false,
        error: 'tauri download failed',
        code: 'DOWNLOAD_FAILED'
      })

      await useUpdaterStore.getState().downloadUpdate()

      const state = useUpdaterStore.getState()
      expect(state.downloaded).toBe(false)
      expect(state.error).toBe('tauri download failed')
      expect(state.errorSource).toBe('download')
      expect(state.isDownloading).toBe(false)
    })

    it('reports preparing until the facade sends the first download progress (#1431)', async () => {
      useUpdaterStore.setState({ updateAvailable: true, downloaded: false })
      const seen: Array<{ preparing: boolean; progress: number }> = []
      let finishDownload: (() => void) | undefined
      vi.mocked(tauriUpdaterApi.downloadUpdate).mockImplementation(async (onProgress) => {
        const { isPreparingDownload, downloadProgress } = useUpdaterStore.getState()
        seen.push({ preparing: isPreparingDownload, progress: downloadProgress })
        onProgress?.({ bytesPerSecond: 0, percent: 0, transferred: 0, total: 0 })
        onProgress?.({ bytesPerSecond: 0, percent: 40, transferred: 40, total: 100 })
        await new Promise<void>((resolve) => {
          finishDownload = resolve
        })
        return { success: true, data: undefined }
      })

      const download = useUpdaterStore.getState().downloadUpdate()
      await vi.waitFor(() => expect(finishDownload).toBeDefined())
      const midDownload = useUpdaterStore.getState()
      finishDownload?.()
      await download

      expect(seen).toEqual([{ preparing: true, progress: 0 }])
      expect(midDownload.isPreparingDownload).toBe(false)
      expect(midDownload.downloadProgress).toBe(40)
      expect(useUpdaterStore.getState().isPreparingDownload).toBe(false)
    })

    it('stops reporting preparing and marks a backup failure when the pre-update backup fails', async () => {
      useUpdaterStore.setState({ updateAvailable: true, downloaded: false })
      vi.mocked(tauriUpdaterApi.downloadUpdate).mockResolvedValue({
        success: false,
        error: 'Failed to create backup: disk error',
        code: 'BACKUP_FAILED'
      })

      await useUpdaterStore.getState().downloadUpdate()

      const state = useUpdaterStore.getState()
      expect(state.isPreparingDownload).toBe(false)
      expect(state.isDownloading).toBe(false)
      expect(state.errorSource).toBe('backup')
    })

    it('should surface tauri install failure and drop the staged download', async () => {
      useUpdaterStore.setState({ downloaded: true, error: null })
      vi.mocked(tauriUpdaterApi.installAndRestart).mockResolvedValue({
        success: false,
        error: 'tauri install failed',
        code: 'INSTALL_FAILED'
      })

      await useUpdaterStore.getState().installAndRestart()

      expect(useUpdaterStore.getState().error).toBe('tauri install failed')
      expect(useUpdaterStore.getState().errorSource).toBe('install')
      expect(useUpdaterStore.getState().downloaded).toBe(false)
      expect(useUpdaterStore.getState().downloadProgress).toBe(0)
    })

    it('does not mark a manual update as downloaded after opening the download page', async () => {
      useUpdaterStore.setState({
        updateAvailable: true,
        downloaded: false,
        isManualUpdateMode: true
      })

      await useUpdaterStore.getState().downloadUpdate()

      const state = useUpdaterStore.getState()
      expect(tauriUpdaterApi.downloadUpdate).toHaveBeenCalledTimes(1)
      expect(state.downloaded).toBe(false)
      expect(state.downloadProgress).toBe(0)
      expect(state.isManualUpdateMode).toBe(true)
    })

    it('keeps the mode captured when a manual download started, even if a check changes it mid-download', async () => {
      useUpdaterStore.setState({
        updateAvailable: true,
        downloaded: false,
        isManualUpdateMode: true
      })
      vi.mocked(tauriUpdaterApi.downloadUpdate).mockImplementationOnce(async () => {
        // A signed check finishes while the release page is still opening.
        useUpdaterStore.setState({ isManualUpdateMode: false })
        return { success: true }
      })

      await useUpdaterStore.getState().downloadUpdate()

      expect(useUpdaterStore.getState().downloaded).toBe(false)
    })

    it('opens the download page for a manual update even though nothing was downloaded', async () => {
      useUpdaterStore.setState({
        updateAvailable: true,
        downloaded: false,
        isManualUpdateMode: true
      })

      await useUpdaterStore.getState().installAndRestart()

      expect(tauriUpdaterApi.installAndRestart).toHaveBeenCalledTimes(1)
    })

    it('should set skippedVersion and clear updateAvailable', async () => {
      useUpdaterStore.setState({ updateAvailable: true, version: '2.0.0' })

      await useUpdaterStore.getState().skipVersion('2.0.0')

      const state = useUpdaterStore.getState()
      expect(tauriVersionSkip.skipVersion).toHaveBeenCalledWith('2.0.0')
      expect(state.skippedVersion).toBe('2.0.0')
      expect(state.updateAvailable).toBe(false)
      expect(state.downloaded).toBe(false)
    })
  })

  describe('initialization and scheduling', () => {
    it('should hydrate updater state from Tauri', async () => {
      vi.mocked(tauriUpdaterApi.getUpdaterState).mockResolvedValue({
        success: true,
        data: {
          updateAvailable: true,
          downloaded: false,
          version: '2.0.0',
          isChecking: false,
          isDownloading: false,
          downloadProgress: null,
          error: null,
          lastChecked: '2026-01-01T00:00:00.000Z'
        }
      })

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })

      const state = useUpdaterStore.getState()
      expect(tauriUpdaterApi.registerUpdateEventHandlers).toHaveBeenCalledTimes(1)
      expect(state.updateAvailable).toBe(true)
      expect(state.version).toBe('2.0.0')
      expect(state.lastChecked).toBeInstanceOf(Date)
    })

    it('hydrates the portable install flag and forces manual mode for a pending update', async () => {
      vi.mocked(tauriUpdaterApi.isPortableInstall).mockResolvedValue(true)
      vi.mocked(tauriUpdaterApi.getUpdaterState).mockResolvedValue({
        success: true,
        data: {
          ...INITIAL_UPDATER_STATE,
          updateAvailable: true,
          version: '1.0.1',
          isManualUpdateMode: false
        }
      })

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })

      expect(tauriUpdaterApi.setPortableInstallMode).toHaveBeenCalledWith(true)
      const state = useUpdaterStore.getState()
      expect(state.isPortableInstall).toBe(true)
      expect(state.isManualUpdateMode).toBe(true)
      expect(state.downloaded).toBe(false)
    })

    it('should run startup auto-check after non-auto initialization if requested later', async () => {
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.1.0',
        releaseDate: '2026-01-01T00:00:00.000Z',
        releaseNotes: 'notes',
        isSecurityUpdate: false
      })

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })
      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: true })
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledTimes(1)

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: true })
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledTimes(1)
    })

    it('should still run checks without retry loops when active terminals are present and the check succeeds', async () => {
      vi.useFakeTimers()
      vi.mocked(tauriSafeUpdate.hasActiveTerminalSessions).mockReturnValue(true)
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '2.0.0',
        releaseDate: '2026-01-01T00:00:00.000Z',
        isSecurityUpdate: false
      })

      await useUpdaterStore.getState().runCheckWithRetry()

      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(useUpdaterStore.getState().error).toBeNull()

      vi.useRealTimers()
    })

    it('should not schedule periodic checks if updater is stopped during initialization', async () => {
      vi.useFakeTimers()

      const statePromise = new Promise<{ success: true; data: UpdateState }>((resolve) => {
        setTimeout(() => resolve({ success: true, data: INITIAL_UPDATER_STATE }), 0)
      })
      vi.mocked(tauriUpdaterApi.getUpdaterState).mockImplementation(async () => await statePromise)

      const initializePromise = useUpdaterStore.getState().initializeUpdater({ autoCheck: false })
      await Promise.resolve()

      useUpdaterStore.getState().stopPeriodicChecks()

      await vi.runAllTimersAsync()
      await initializePromise

      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
      vi.useRealTimers()
    })

    it('should enable auto-update and trigger immediate check when already initialized', async () => {
      vi.mocked(tauriUpdaterApi.getAutoUpdateEnabled).mockResolvedValue({
        success: true,
        data: false
      })

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })
      expect(useUpdaterStore.getState().autoUpdateEnabled).toBe(false)

      await useUpdaterStore.getState().setAutoUpdateEnabled(true)

      expect(useUpdaterStore.getState().autoUpdateEnabled).toBe(true)
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalled()
    })
  })

  describe('channel preference', () => {
    it('passes the active channel to the updater API on check', async () => {
      useUpdaterStore.setState({ updateChannel: 'nightly' })

      await useUpdaterStore.getState().checkForUpdates()

      // A regression that hardcoded the channel (e.g. always 'stable') would
      // ship undetected without this assertion.
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledWith('nightly')
    })

    it('migrates an old persisted nightly channel to stable during initialization', async () => {
      vi.mocked(tauriUpdateChannel.getUpdateChannel).mockResolvedValue('nightly')

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })

      expect(tauriUpdateChannel.getUpdateChannel).toHaveBeenCalledTimes(1)
      expect(useUpdaterStore.getState().updateChannel).toBe('stable')
      expect(tauriUpdateChannel.setUpdateChannel).toHaveBeenCalledWith('stable')
    })

    it('hydrates a persisted stable channel during initialization', async () => {
      vi.mocked(tauriUpdateChannel.getUpdateChannel).mockResolvedValue('stable')

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })

      expect(useUpdaterStore.getState().updateChannel).toBe('stable')
    })

    it('setUpdateChannel persists, clears update + stale pending state, and re-checks when auto-update is enabled', async () => {
      // Seed stale update state + module-level pending state to be cleared.
      useUpdaterStore.setState({
        updateAvailable: true,
        downloaded: true,
        version: '2.0.0',
        downloadProgress: 42,
        releaseNotes: 'old stable notes',
        autoUpdateEnabled: true,
        updateChannel: 'nightly'
      })

      await useUpdaterStore.getState().setUpdateChannel('stable')

      // (b) persisted via the channel facade
      expect(tauriUpdateChannel.setUpdateChannel).toHaveBeenCalledWith('stable')
      // stale module-level pending state in tauri-updater-api.ts cleared before
      // the re-check, so a stable Update / downloaded bytes can't survive into
      // the new channel.
      expect(tauriUpdaterApi.clearPendingUpdate).toHaveBeenCalled()
      // (a) update state cleared
      const state = useUpdaterStore.getState()
      expect(state.updateChannel).toBe('stable')
      expect(state.updateAvailable).toBe(false)
      expect(state.downloaded).toBe(false)
      expect(state.version).toBeNull()
      expect(state.downloadProgress).toBe(0)
      expect(state.releaseNotes).toBeNull()
      // (c) re-check fired against the new channel (auto-update enabled)
      expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalledWith('stable')
    })

    it('refuses selecting the not-yet-open nightly channel', async () => {
      useUpdaterStore.setState({
        autoUpdateEnabled: true,
        updateAvailable: true,
        version: '2.0.0',
        updateChannel: 'stable'
      })

      await useUpdaterStore.getState().setUpdateChannel('nightly')

      const state = useUpdaterStore.getState()
      expect(state.updateChannel).toBe('stable')
      expect(state.updateAvailable).toBe(true)
      expect(tauriUpdateChannel.setUpdateChannel).toHaveBeenCalledWith('stable')
      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
    })

    it('setUpdateChannel persists + clears state but does NOT re-check when auto-update is disabled', async () => {
      useUpdaterStore.setState({
        autoUpdateEnabled: false,
        updateAvailable: true,
        version: '2.0.0',
        updateChannel: 'nightly'
      })

      await useUpdaterStore.getState().setUpdateChannel('stable')

      expect(tauriUpdateChannel.setUpdateChannel).toHaveBeenCalledWith('stable')
      const state = useUpdaterStore.getState()
      expect(state.updateChannel).toBe('stable')
      expect(state.updateAvailable).toBe(false)
      expect(state.version).toBeNull()
      // No re-check when auto-update is off (the preference still persisted).
      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
    })
  })

  // N3a / CodeRabbit r4397481512: the manual flag belongs to the previous
  // channel's check. Nightly defaults to signed in-app updates; a check that
  // falls back sets manual again.
  describe('channel switch resets the update mode', () => {
    it('clears the manual flag when switching channel with auto-update off', async () => {
      useUpdaterStore.setState({
        autoUpdateEnabled: false,
        updateChannel: 'nightly',
        updateAvailable: true,
        version: '0.6.0',
        isManualUpdateMode: true
      })

      await useUpdaterStore.getState().setUpdateChannel('stable')

      const state = useUpdaterStore.getState()
      expect(state.updateChannel).toBe('stable')
      expect(state.isManualUpdateMode).toBe(false)
      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
    })
  })

  describe('internal actions', () => {
    it('_setUpdateAvailable should set update info', () => {
      const info: UpdateInfo = {
        version: '2.0.0',
        releaseDate: '2026-01-01',
        isSecurityUpdate: false
      }

      useUpdaterStore.getState()._setUpdateAvailable(info)

      const state = useUpdaterStore.getState()
      expect(state.updateAvailable).toBe(true)
      expect(state.version).toBe('2.0.0')
      expect(state.downloaded).toBe(false)
      expect(state.error).toBeNull()
    })

    it('_setUpdateDownloaded should mark as downloaded', () => {
      const info: UpdateInfo = {
        version: '2.0.0',
        releaseDate: '2026-01-01',
        isSecurityUpdate: false
      }

      useUpdaterStore.getState()._setUpdateDownloaded(info)

      const state = useUpdaterStore.getState()
      expect(state.updateAvailable).toBe(true)
      expect(state.downloaded).toBe(true)
      expect(state.downloadProgress).toBe(100)
      expect(state.isDownloading).toBe(false)
    })

    it('_setDownloadProgress should update progress', () => {
      const progress: DownloadProgress = {
        bytesPerSecond: 1000,
        percent: 50,
        transferred: 500,
        total: 1000
      }

      useUpdaterStore.getState()._setDownloadProgress(progress)

      expect(useUpdaterStore.getState().downloadProgress).toBe(50)
    })

    it('_setUpdaterError should set error and clear checking/downloading', () => {
      useUpdaterStore.setState({ isChecking: true, isDownloading: true })

      useUpdaterStore.getState()._setUpdaterError('Something failed', 'NETWORK_ERROR')

      const state = useUpdaterStore.getState()
      expect(state.error).toBe('Something failed (NETWORK_ERROR)')
      expect(state.isChecking).toBe(false)
      expect(state.isDownloading).toBe(false)
    })
  })

  describe('web gating (#843)', () => {
    it('initializeUpdater is a no-op off-desktop', async () => {
      // The gate is read at call time, so flipping the hoisted flag is enough;
      // beforeEach restores the desktop context for the next test.
      runtime.isTauri = false

      await useUpdaterStore.getState().initializeUpdater({ autoCheck: true })

      const state = useUpdaterStore.getState()
      expect(state.error).toBeNull()
      expect(state.updateAvailable).toBe(false)
      expect(state.version).toBeNull()
      expect(tauriUpdaterApi.registerUpdateEventHandlers).not.toHaveBeenCalled()
      expect(tauriUpdaterApi.getUpdaterState).not.toHaveBeenCalled()
      expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
    })
  })

  describe('dev desktop build isolation', () => {
    it('skips update checks and periodic checks in a Tauri dev build', async () => {
      const w = window as unknown as Record<string, unknown>
      w.__TAURI_INTERNALS__ = {}
      try {
        await useUpdaterStore.getState().initializeUpdater({ autoCheck: true })
        await useUpdaterStore.getState().checkForUpdates()
        expect(tauriUpdaterApi.checkForUpdates).not.toHaveBeenCalled()
      } finally {
        delete w.__TAURI_INTERNALS__
      }
    })
  })

  describe('v1.0.1 updater hardening', () => {
    it('treats an unknown portable probe as a safe manual update', async () => {
      vi.mocked(tauriUpdaterApi.isPortableInstall).mockResolvedValue(null)
      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })

      expect(tauriUpdaterApi.setPortableInstallStatus).toHaveBeenCalledWith('unknown')
      expect(useUpdaterStore.getState().isPortableInstall).toBe(false)
      expect(useUpdaterStore.getState().isPortableInstallUnknown).toBe(true)

      vi.mocked(tauriUpdaterApi.checkForUpdates).mockResolvedValue({
        version: '1.0.1',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })
      await useUpdaterStore.getState().checkForUpdates()
      expect(useUpdaterStore.getState().isManualUpdateMode).toBe(true)
    })

    it('migrates a failed pending install marker into a recovery state', async () => {
      vi.mocked(tauriUpdaterApi.reconcilePendingUpdateInstall).mockResolvedValue('1.0.1')
      await useUpdaterStore.getState().initializeUpdater({ autoCheck: false })
      expect(useUpdaterStore.getState().failedUpdateVersion).toBe('1.0.1')
    })

    it('discards a stale check result after a channel reset', async () => {
      useUpdaterStore.setState({ autoUpdateEnabled: false })
      let resolveCheck: (value: unknown) => void = () => {}
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCheck = resolve
        }) as never
      )
      const pending = useUpdaterStore.getState().checkForUpdates()
      await vi.waitFor(() => expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalled())
      await useUpdaterStore.getState().setUpdateChannel('stable')
      resolveCheck({
        version: '9.9.9',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })
      await pending
      expect(useUpdaterStore.getState().updateAvailable).toBe(false)
      expect(useUpdaterStore.getState().version).toBeNull()
      expect(useUpdaterStore.getState().isChecking).toBe(false)
    })

    it('refuses a channel switch while a download is in flight', async () => {
      useUpdaterStore.setState({
        updateAvailable: true,
        isDownloading: true,
        updateChannel: 'nightly'
      })
      await useUpdaterStore.getState().setUpdateChannel('stable')
      expect(tauriUpdateChannel.setUpdateChannel).not.toHaveBeenCalled()
      expect(useUpdaterStore.getState().updateChannel).toBe('nightly')
    })

    it('keeps the manual popup intent when a manual check is requested during a background check', async () => {
      let resolveCheck: (value: unknown) => void = () => {}
      vi.mocked(tauriUpdaterApi.checkForUpdates).mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCheck = resolve
        }) as never
      )
      const background = useUpdaterStore.getState().checkForUpdates()
      await vi.waitFor(() => expect(tauriUpdaterApi.checkForUpdates).toHaveBeenCalled())
      await useUpdaterStore.getState().checkForUpdates({ manual: true })
      resolveCheck({
        version: '2.0.0',
        isSecurityUpdate: false,
        installMode: 'in-app'
      })
      await background
      expect(useUpdaterStore.getState().manualUpdatePromptId).toBe(1)
      expect(useUpdaterStore.getState().updateAvailable).toBe(true)
    })

    it('mirrors the facade switching to manual mode when a download falls back', async () => {
      useUpdaterStore.setState({ updateAvailable: true, isManualUpdateMode: false })
      vi.mocked(tauriUpdaterApi.isInManualUpdateMode).mockReturnValue(true)
      await useUpdaterStore.getState().downloadUpdate()
      expect(useUpdaterStore.getState().isManualUpdateMode).toBe(true)
      expect(useUpdaterStore.getState().downloaded).toBe(false)
    })
  })
})
