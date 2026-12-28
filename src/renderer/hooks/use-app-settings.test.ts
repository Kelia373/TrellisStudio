import { PersistenceKeys } from '@shared/types/persistence.types'
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import {
  applyGroupMaxHopsSetting,
  useAppSettingsLoader,
  useResetAppSettings,
  useUpdateAppSetting,
  useUpdateAppSettings,
  useUpdatePanelVisibility,
  writeAppSettingsNow
} from './use-app-settings'

const {
  mockPersistenceRead,
  mockPersistenceWrite,
  mockPersistenceWriteDebounced,
  mockSetTurnTimeout,
  mockSetTurnIdleTimeout,
  mockSetSessionNewTimeout,
  mockSetSessionReopenTimeout,
  mockSetAgentIdleWindow,
  mockSetGroupMaxHops,
  mockGetAgentIdleWindow
} = vi.hoisted(() => ({
  mockPersistenceRead: vi.fn(),
  mockPersistenceWrite: vi.fn(),
  mockPersistenceWriteDebounced: vi.fn(),
  mockSetTurnTimeout: vi.fn(),
  mockSetTurnIdleTimeout: vi.fn(),
  mockSetSessionNewTimeout: vi.fn(),
  mockSetSessionReopenTimeout: vi.fn(),
  mockSetAgentIdleWindow: vi.fn(),
  mockSetGroupMaxHops: vi.fn(),
  mockGetAgentIdleWindow: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  acpApi: {
    setTurnTimeout: mockSetTurnTimeout,
    setTurnIdleTimeout: mockSetTurnIdleTimeout,
    setSessionNewTimeout: mockSetSessionNewTimeout,
    setSessionReopenTimeout: mockSetSessionReopenTimeout,
    setAgentIdleWindow: mockSetAgentIdleWindow,
    setGroupMaxHops: mockSetGroupMaxHops,
    getAgentIdleWindow: mockGetAgentIdleWindow
  },
  persistenceApi: {
    read: mockPersistenceRead,
    write: mockPersistenceWrite,
    writeDebounced: mockPersistenceWriteDebounced
  }
}))

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('use-app-settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      isLoaded: false,
      hostRead: 'pending'
    })
    resetShellLayoutStoreForTests()
    useShellLayoutStore.setState({ status: 'ready' })

    mockPersistenceRead.mockResolvedValue({ success: true, data: null })
    mockPersistenceWrite.mockResolvedValue({ success: true, data: undefined })
    mockPersistenceWriteDebounced.mockResolvedValue({ success: true, data: undefined })
    mockSetTurnTimeout.mockResolvedValue(undefined)
    mockSetTurnIdleTimeout.mockResolvedValue(undefined)
    mockSetSessionNewTimeout.mockResolvedValue(undefined)
    mockSetSessionReopenTimeout.mockResolvedValue(undefined)
    mockSetAgentIdleWindow.mockResolvedValue(undefined)
    mockSetGroupMaxHops.mockResolvedValue(undefined)
    mockGetAgentIdleWindow.mockResolvedValue({ secs: 1800, source: 'default' })
  })

  it('does not push legacy AppSettings panel visibility into the shell layout on load', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        sidebarVisible: true,
        fileExplorerVisible: true,
        sshPanelVisible: true
      }
    })
    // An upgraded user: the shell-layout migration already collapsed the rail.
    useShellLayoutStore.setState({
      status: 'ready',
      railExpanded: false,
      sidePanelVisible: false,
      sshSectionVisible: false
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
    })
    const layout = useShellLayoutStore.getState()
    expect(layout.railExpanded).toBe(false)
    expect(layout.sidePanelVisible).toBe(false)
    expect(layout.sshSectionVisible).toBe(false)
  })

  it('pushes the ACP timeout overrides to the backend on load', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        acpTurnTimeoutSecs: 7200,
        acpTurnIdleTimeoutSecs: 1800,
        acpSessionNewTimeoutSecs: 120,
        acpSessionReopenTimeoutSecs: 300,
        agentIdleWindowSecs: 7200,
        groupMaxHops: 4,
        // Stale key from an old settings blob (story 8 removed the warmup
        // machinery): the merge keeps it inert — nothing reads or pushes it.
        acpFirstPromptWarmupSecs: 0
      }
    })

    mockGetAgentIdleWindow.mockResolvedValueOnce({ secs: 3600, source: 'setting' })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(mockSetTurnTimeout).toHaveBeenCalledWith(7200)
      expect(mockSetTurnIdleTimeout).toHaveBeenCalledWith(1800)
      expect(mockSetSessionNewTimeout).toHaveBeenCalledWith(120)
      expect(mockSetSessionReopenTimeout).toHaveBeenCalledWith(300)
      expect(mockSetGroupMaxHops).toHaveBeenCalledWith(4)
      // The browser reads the server window. It does not POST the saved value.
      expect(mockSetAgentIdleWindow).not.toHaveBeenCalled()
      expect(useAppSettingsStore.getState().settings.agentIdleWindowSecs).toBe(3600)
    })
  })

  it('normalizes an invalid persisted group chat limit back to the default', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: { ...DEFAULT_APP_SETTINGS, groupMaxHops: 0 }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(
        DEFAULT_APP_SETTINGS.groupMaxHops
      )
      expect(mockSetGroupMaxHops).toHaveBeenCalledWith(DEFAULT_APP_SETTINGS.groupMaxHops)
    })
  })

  it('shows the default instead of a saved group chat limit the host refuses on load', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: { ...DEFAULT_APP_SETTINGS, groupMaxHops: 4 }
    })
    mockSetGroupMaxHops.mockRejectedValueOnce(new Error('host unavailable'))

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(
        DEFAULT_APP_SETTINGS.groupMaxHops
      )
    })
    expect(mockSetGroupMaxHops).toHaveBeenCalledWith(4)
  })

  it('validates, applies, saves and only then shows a group chat limit change', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })

    const result = await applyGroupMaxHopsSetting(7)

    expect(result).toEqual({ success: true, data: undefined })
    expect(mockSetGroupMaxHops).toHaveBeenCalledWith(7)
    expect(mockPersistenceWrite).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({ groupMaxHops: 7 })
    )
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(7)

    const invalid = await applyGroupMaxHopsSetting(0)
    expect(invalid.success).toBe(false)
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(7)
  })

  it('leaves the previous group chat limit in place when the host refuses to apply it', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockSetGroupMaxHops.mockRejectedValueOnce(new Error('host refused'))

    const result = await applyGroupMaxHopsSetting(7)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected apply refusal')
    expect(result.error).toContain('host refused')
    expect(mockPersistenceWrite).not.toHaveBeenCalled()
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(
      DEFAULT_APP_SETTINGS.groupMaxHops
    )
  })

  it('rolls the host back and keeps the old value when saving the group chat limit fails', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockPersistenceWrite.mockResolvedValueOnce({
      success: false,
      code: 'STORE_IO_FAILED',
      error: 'disk full'
    })

    const result = await applyGroupMaxHopsSetting(7)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected write refusal')
    expect(result.error).toContain('disk full')
    expect(mockSetGroupMaxHops.mock.calls).toEqual([[7], [DEFAULT_APP_SETTINGS.groupMaxHops]])
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(
      DEFAULT_APP_SETTINGS.groupMaxHops
    )
  })

  it('serializes rapid group chat limit changes so an older completion cannot win', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    const firstHost = deferred<void>()
    const secondHost = deferred<void>()
    mockSetGroupMaxHops
      .mockImplementationOnce(() => firstHost.promise)
      .mockImplementationOnce(() => secondHost.promise)
    const writes: Array<Record<string, unknown>> = []
    mockPersistenceWrite.mockImplementation(async (_key: string, data: unknown) => {
      writes.push(data as Record<string, unknown>)
      return { success: true, data: undefined }
    })

    const first = applyGroupMaxHopsSetting(7)
    const second = applyGroupMaxHopsSetting(8)
    await waitFor(() => expect(mockSetGroupMaxHops).toHaveBeenCalledTimes(1))
    expect(mockSetGroupMaxHops).toHaveBeenLastCalledWith(7)
    firstHost.resolve()
    await first
    await waitFor(() => expect(mockSetGroupMaxHops).toHaveBeenCalledTimes(2))
    expect(mockSetGroupMaxHops).toHaveBeenLastCalledWith(8)
    secondHost.resolve()
    await expect(second).resolves.toEqual({ success: true, data: undefined })

    expect(mockSetGroupMaxHops.mock.calls).toEqual([[7], [8]])
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(8)
    expect(writes.at(-1)?.groupMaxHops).toBe(8)
  })

  it('carries a preference changed while the host apply is pending into the group limit write', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    const host = deferred<void>()
    mockSetGroupMaxHops.mockReturnValueOnce(host.promise)
    const writes: Array<Record<string, unknown>> = []
    mockPersistenceWrite.mockImplementation(async (_key: string, data: unknown) => {
      writes.push(data as Record<string, unknown>)
      return { success: true, data: undefined }
    })

    const pending = applyGroupMaxHopsSetting(7)
    await waitFor(() => expect(mockSetGroupMaxHops).toHaveBeenCalledWith(7))
    useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    host.resolve()
    await expect(pending).resolves.toEqual({ success: true, data: undefined })

    expect(useAppSettingsStore.getState().settings).toEqual(
      expect.objectContaining({ groupMaxHops: 7, language: 'zh-CN' })
    )
    expect(writes.at(-1)).toEqual(expect.objectContaining({ groupMaxHops: 7, language: 'zh-CN' }))
  })

  it('re-writes latest preferences when one changes during a slow group limit write', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockSetGroupMaxHops.mockResolvedValue(undefined)
    const firstWrite = deferred<{
      success: true
      data: undefined
    }>()
    let writeCalls = 0
    mockPersistenceWrite.mockImplementation(() => {
      writeCalls += 1
      if (writeCalls === 1) return firstWrite.promise
      return Promise.resolve({ success: true, data: undefined })
    })

    const pending = applyGroupMaxHopsSetting(7)
    await waitFor(() => expect(writeCalls).toBe(1))
    useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    firstWrite.resolve({ success: true, data: undefined })
    await expect(pending).resolves.toEqual({ success: true, data: undefined })

    expect(writeCalls).toBe(2)
    expect(mockPersistenceWrite).toHaveBeenLastCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({ groupMaxHops: 7, language: 'zh-CN' })
    )
    expect(useAppSettingsStore.getState().settings).toEqual(
      expect.objectContaining({ groupMaxHops: 7, language: 'zh-CN' })
    )
  })

  it('clearly reports a host rollback failure after a failed group limit write', async () => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockSetGroupMaxHops
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('host rollback down'))
    mockPersistenceWrite.mockResolvedValueOnce({
      success: false,
      code: 'STORE_IO_FAILED',
      error: 'disk full'
    })

    const result = await applyGroupMaxHopsSetting(7)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected rollback failure result')
    expect(result.code).toBe('GROUP_HOP_LIMIT_ROLLBACK_FAILED')
    expect(result.error).toContain('disk full')
    expect(result.error).toContain('host could not be restored')
    expect(result.error).toContain('host rollback down')
    expect(mockSetGroupMaxHops.mock.calls).toEqual([[7], [DEFAULT_APP_SETTINGS.groupMaxHops]])
    expect(useAppSettingsStore.getState().settings.groupMaxHops).toBe(
      DEFAULT_APP_SETTINGS.groupMaxHops
    )
  })

  it('restores the previous UI and saved settings when reset persistence fails', async () => {
    const previous = {
      ...DEFAULT_APP_SETTINGS,
      groupMaxHops: 9,
      language: 'zh-CN' as const
    }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    mockPersistenceWrite.mockResolvedValueOnce({
      success: false,
      code: 'STORE_IO_FAILED',
      error: 'disk full'
    })

    const { result } = renderHook(() => useResetAppSettings())

    await expect(result.current()).rejects.toThrow(/disk full/)
    expect(useAppSettingsStore.getState().settings).toEqual(previous)
    expect(mockSetGroupMaxHops).not.toHaveBeenCalled()
    expect(mockPersistenceWrite).toHaveBeenCalledTimes(1)
  })

  it('restores UI and saved settings when the reset group limit apply fails', async () => {
    const previous = {
      ...DEFAULT_APP_SETTINGS,
      groupMaxHops: 9,
      language: 'zh-CN' as const
    }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    mockSetGroupMaxHops
      .mockRejectedValueOnce(new Error('host reset refused'))
      .mockResolvedValueOnce(undefined)
    mockPersistenceWrite.mockResolvedValue({ success: true, data: undefined })

    const { result } = renderHook(() => useResetAppSettings())

    await expect(result.current()).rejects.toThrow(/host reset refused/)
    expect(useAppSettingsStore.getState().settings).toEqual(previous)
    expect(mockSetGroupMaxHops.mock.calls).toEqual([[DEFAULT_APP_SETTINGS.groupMaxHops], [9]])
    expect(mockPersistenceWrite).toHaveBeenNthCalledWith(
      1,
      PersistenceKeys.appSettings,
      DEFAULT_APP_SETTINGS
    )
    expect(mockPersistenceWrite).toHaveBeenNthCalledWith(2, PersistenceKeys.appSettings, previous)
  })

  it('clearly reports when reset cannot restore the host group limit', async () => {
    const previous = { ...DEFAULT_APP_SETTINGS, groupMaxHops: 9 }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    mockSetGroupMaxHops
      .mockRejectedValueOnce(new Error('host reset refused'))
      .mockRejectedValueOnce(new Error('host rollback refused'))
    mockPersistenceWrite.mockResolvedValue({ success: true, data: undefined })

    const { result } = renderHook(() => useResetAppSettings())

    await expect(result.current()).rejects.toThrow(
      /host reset refused.*could not be restored to 9.*Reload Trellis/
    )
    expect(useAppSettingsStore.getState().settings).toEqual(previous)
  })

  it('keeps a preference edited during a failed reset write and supersedes its late debounce with the merged restore', async () => {
    const previous = {
      ...DEFAULT_APP_SETTINGS,
      groupMaxHops: 9,
      language: 'zh-CN' as const,
      terminalFontSize: 15
    }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    const resetWrite = deferred<{ success: false; code: string; error: string }>()
    const writes: Array<Record<string, unknown>> = []
    mockPersistenceWrite.mockImplementation((_key: string, data: unknown) => {
      writes.push(data as Record<string, unknown>)
      if (writes.length === 1) return resetWrite.promise
      return Promise.resolve({ success: true, data: undefined })
    })
    const lateDebounce = deferred<{ success: true; data: undefined }>()
    mockPersistenceWriteDebounced.mockReturnValueOnce(lateDebounce.promise)
    const { result: resetResult } = renderHook(() => useResetAppSettings())
    const { result: updateResult } = renderHook(() => useUpdateAppSetting())

    const pendingReset = resetResult.current()
    await waitFor(() => expect(writes).toHaveLength(1))
    const pendingPreference = updateResult.current('terminalFontSize', 18)
    expect(useAppSettingsStore.getState().settings).toEqual(
      expect.objectContaining({ terminalFontSize: 18 })
    )
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({
        terminalFontSize: 18,
        groupMaxHops: DEFAULT_APP_SETTINGS.groupMaxHops
      })
    )

    resetWrite.resolve({ success: false, code: 'STORE_IO_FAILED', error: 'disk full' })
    await expect(pendingReset).rejects.toThrow(/disk full/)
    // The immediate restore write supersedes the pending debounce and carries
    // the concurrent preference alongside the restored previous settings.
    lateDebounce.resolve({ success: true, data: undefined })
    await pendingPreference
    const restored = { ...previous, terminalFontSize: 18 }
    expect(useAppSettingsStore.getState().settings).toEqual(restored)
    expect(writes).toHaveLength(2)
    expect(writes.at(-1)).toEqual(restored)
    expect(mockSetGroupMaxHops).not.toHaveBeenCalled()
  })

  it('keeps a preference edited while reset host apply fails and restores host, UI, and persistence together', async () => {
    const previous = {
      ...DEFAULT_APP_SETTINGS,
      groupMaxHops: 9,
      language: 'zh-CN' as const,
      terminalFontSize: 15
    }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    const hostReset = deferred<void>()
    mockSetGroupMaxHops
      .mockImplementationOnce(() => hostReset.promise)
      .mockResolvedValueOnce(undefined)
    const writes: Array<Record<string, unknown>> = []
    mockPersistenceWrite.mockImplementation(async (_key: string, data: unknown) => {
      writes.push(data as Record<string, unknown>)
      return { success: true, data: undefined }
    })
    const lateDebounce = deferred<{ success: true; data: undefined }>()
    mockPersistenceWriteDebounced.mockReturnValueOnce(lateDebounce.promise)
    const { result: resetResult } = renderHook(() => useResetAppSettings())
    const { result: updateResult } = renderHook(() => useUpdateAppSetting())

    const pendingReset = resetResult.current()
    await waitFor(() =>
      expect(mockSetGroupMaxHops).toHaveBeenCalledWith(DEFAULT_APP_SETTINGS.groupMaxHops)
    )
    const pendingPreference = updateResult.current('terminalFontSize', 18)
    expect(useAppSettingsStore.getState().settings).toEqual(
      expect.objectContaining({
        terminalFontSize: 18,
        groupMaxHops: DEFAULT_APP_SETTINGS.groupMaxHops
      })
    )

    hostReset.reject(new Error('host reset refused'))
    await expect(pendingReset).rejects.toThrow(/host reset refused/)
    lateDebounce.resolve({ success: true, data: undefined })
    await pendingPreference

    const restored = { ...previous, terminalFontSize: 18 }
    expect(useAppSettingsStore.getState().settings).toEqual(restored)
    expect(mockSetGroupMaxHops.mock.calls).toEqual([[DEFAULT_APP_SETTINGS.groupMaxHops], [9]])
    expect(writes).toHaveLength(2)
    expect(writes[0]).toEqual(DEFAULT_APP_SETTINGS)
    expect(writes.at(-1)).toEqual(restored)
  })

  it('reports a failed restore write explicitly after a concurrent preference edit without dropping it from the restored UI', async () => {
    const previous = {
      ...DEFAULT_APP_SETTINGS,
      groupMaxHops: 9,
      language: 'zh-CN' as const,
      terminalFontSize: 15
    }
    useAppSettingsStore.setState({ settings: previous, isLoaded: true })
    const resetWrite = deferred<{ success: false; code: string; error: string }>()
    const writes: Array<Record<string, unknown>> = []
    mockPersistenceWrite.mockImplementation((_key: string, data: unknown) => {
      writes.push(data as Record<string, unknown>)
      if (writes.length === 1) return resetWrite.promise
      return Promise.resolve({
        success: false,
        code: 'STORE_IO_FAILED',
        error: 'restore disk full'
      })
    })
    mockPersistenceWriteDebounced.mockResolvedValue({ success: true, data: undefined })
    const { result: resetResult } = renderHook(() => useResetAppSettings())
    const { result: updateResult } = renderHook(() => useUpdateAppSetting())

    const pendingReset = resetResult.current()
    await waitFor(() => expect(writes).toHaveLength(1))
    await updateResult.current('terminalFontSize', 18)
    resetWrite.resolve({ success: false, code: 'STORE_IO_FAILED', error: 'disk full' })

    await expect(pendingReset).rejects.toThrow(
      /disk full.*Saved settings could not be restored: restore disk full/
    )
    const restored = { ...previous, terminalFontSize: 18 }
    expect(useAppSettingsStore.getState().settings).toEqual(restored)
    expect(writes).toHaveLength(2)
    expect(writes.at(-1)).toEqual(restored)
  })

  it('defaults agent chat notification switches when persisted settings omit them', async () => {
    const {
      notifyOnAgentChatTurnFinished: _turn,
      notifyOnAgentChatNeedsYou: _needs,
      ...legacySettings
    } = DEFAULT_APP_SETTINGS
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: legacySettings
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings.notifyOnAgentChatTurnFinished).toBe(true)
      expect(useAppSettingsStore.getState().settings.notifyOnAgentChatNeedsYou).toBe(true)
    })
  })

  it('defaults link open mode when persisted settings are missing the key', async () => {
    const { linkOpenMode: _linkOpenMode, ...legacySettings } = DEFAULT_APP_SETTINGS
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: legacySettings
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings.linkOpenMode).toBe('system')
    })
  })

  it.each([
    ['termul', 'troupe'],
    ['system', 'system']
  ])('moves the old terminal-only link mode "%s" to the app-wide "%s"', async (oldMode, newMode) => {
    const { linkOpenMode: _linkOpenMode, ...rest } = DEFAULT_APP_SETTINGS
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: { ...rest, terminalUrlOpenMode: oldMode }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings.linkOpenMode).toBe(newMode)
    })
    expect('terminalUrlOpenMode' in useAppSettingsStore.getState().settings).toBe(false)
  })

  it('loads an old persisted per-project terminal limit and drops the retired key', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: { ...DEFAULT_APP_SETTINGS, maxTerminalsPerProject: 5 }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
    })
    expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      DEFAULT_APP_SETTINGS
    )
  })

  it('loads old persisted orphan-detection keys and drops them', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        orphanDetectionEnabled: false,
        orphanDetectionTimeout: 60000
      }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
    })
    expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      DEFAULT_APP_SETTINGS
    )
  })

  it('persists normalized legacy light color theme settings', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        colorTheme: 'termul-light',
        appearanceMode: undefined
      }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
        PersistenceKeys.appSettings,
        expect.objectContaining({ colorTheme: 'termul', appearanceMode: 'light' })
      )
    })
  })

  it('persists missing appearance mode defaults', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        appearanceMode: undefined
      }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
        PersistenceKeys.appSettings,
        expect.objectContaining({ appearanceMode: 'dark' })
      )
    })
  })

  it('persists terminal renderer migration from canvas to dom', async () => {
    mockPersistenceRead.mockResolvedValueOnce({
      success: true,
      data: {
        ...DEFAULT_APP_SETTINGS,
        terminalRenderer: 'canvas'
      }
    })

    renderHook(() => useAppSettingsLoader())

    await waitFor(() => {
      expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
        PersistenceKeys.appSettings,
        expect.objectContaining({ terminalRenderer: 'dom' })
      )
    })
  })

  it('dispatches panel visibility to the shell-layout actions without touching AppSettings', async () => {
    const { result } = renderHook(() => useUpdatePanelVisibility())

    await result.current('sidebarVisible', false)
    await result.current('fileExplorerVisible', false)
    await result.current('sshPanelVisible', false)

    const layout = useShellLayoutStore.getState()
    expect(layout.railExpanded).toBe(false)
    expect(layout.sidePanelVisible).toBe(false)
    expect(layout.sshSectionVisible).toBe(false)
    expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    expect(mockPersistenceWrite).not.toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.anything()
    )
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.anything()
    )
    // The shell-layout store persists through its own key (debounced).
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      'shell-layout',
      expect.objectContaining({ railExpanded: false, sidePanelVisible: false })
    )
  })

  it('ignores panel visibility changes until the shell layout is hydrated', async () => {
    resetShellLayoutStoreForTests()
    const { result } = renderHook(() => useUpdatePanelVisibility())

    await expect(result.current('sidebarVisible', false)).resolves.toBeUndefined()

    expect(useShellLayoutStore.getState().railExpanded).toBe(true)
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalled()
  })

  it('applies panel visibility in memory only when the shell layout is unavailable', async () => {
    useShellLayoutStore.setState({ status: 'unavailable' })
    const { result } = renderHook(() => useUpdatePanelVisibility())

    await result.current('fileExplorerVisible', false)

    expect(useShellLayoutStore.getState().sidePanelVisible).toBe(false)
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalled()
    expect(mockPersistenceWrite).not.toHaveBeenCalled()
  })

  it('keeps debounced writes for non-panel app settings', async () => {
    const { result } = renderHook(() => useUpdateAppSetting())

    await result.current('terminalFontSize', 16)

    expect(useAppSettingsStore.getState().settings.terminalFontSize).toBe(16)
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({ terminalFontSize: 16 })
    )
  })

  describe('retired shell layout flag and legacy panel fields', () => {
    it('ignores a stored shellLayout and keeps legacy panel fields in the persisted record', async () => {
      const persisted = {
        ...DEFAULT_APP_SETTINGS,
        shellLayout: 'classic',
        sidebarVisible: false,
        fileExplorerVisible: false,
        sshPanelVisible: false
      }
      mockPersistenceRead.mockResolvedValueOnce({ success: true, data: persisted })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => {
        expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      })
      // The loader still merges over the defaults, so raw legacy values survive
      // in memory until the shell-layout migration has read them.
      expect(useAppSettingsStore.getState().settings).toEqual(persisted)
      expect('shellLayout' in DEFAULT_APP_SETTINGS).toBe(false)
      expect('sidebarVisible' in DEFAULT_APP_SETTINGS).toBe(false)
    })

    it('loads without error when no record exists', async () => {
      mockPersistenceRead.mockResolvedValueOnce({ success: false, code: 'KEY_NOT_FOUND' })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => {
        expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      })
      expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    })
  })

  describe('host read status', () => {
    it('reports found for a stored record and keeps its onboarding completion', async () => {
      mockPersistenceRead.mockResolvedValueOnce({
        success: true,
        data: { ...DEFAULT_APP_SETTINGS, onboardingCompletedAt: '2026-11-20T08:00:00.000Z' }
      })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
      expect(useAppSettingsStore.getState().settings.onboardingCompletedAt).toBe(
        '2026-11-20T08:00:00.000Z'
      )
    })

    it('reads a stored record without the field, or with a corrupt one, as not completed', async () => {
      const { onboardingCompletedAt: _omitted, ...older } = DEFAULT_APP_SETTINGS
      mockPersistenceRead.mockResolvedValueOnce({ success: true, data: older })
      const first = renderHook(() => useAppSettingsLoader())
      await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
      expect(useAppSettingsStore.getState().settings.onboardingCompletedAt).toBeNull()
      first.unmount()

      mockPersistenceRead.mockResolvedValueOnce({
        success: true,
        data: { ...DEFAULT_APP_SETTINGS, onboardingCompletedAt: 42 }
      })
      useAppSettingsStore.setState({ hostRead: 'pending' })
      renderHook(() => useAppSettingsLoader())
      await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
      expect(useAppSettingsStore.getState().settings.onboardingCompletedAt).toBeNull()
    })

    it('reports missing for KEY_NOT_FOUND', async () => {
      mockPersistenceRead.mockResolvedValueOnce({
        success: false,
        code: 'KEY_NOT_FOUND',
        error: 'none'
      })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
    })

    it('reports failed for any other read error, while isLoaded still turns true', async () => {
      mockPersistenceRead.mockResolvedValueOnce({ success: false, code: 'WS_ERROR', error: 'down' })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('failed'))
      expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    })
  })

  it('writeAppSettingsNow applies the update and writes the whole record at once', async () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, appearanceMode: 'light' },
      isLoaded: true
    })

    const result = await writeAppSettingsNow({ onboardingCompletedAt: '2026-11-20T08:00:00.000Z' })

    expect(result).toEqual({ success: true, data: undefined })
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalled()
    expect(mockPersistenceWrite).toHaveBeenCalledWith(PersistenceKeys.appSettings, {
      ...DEFAULT_APP_SETTINGS,
      appearanceMode: 'light',
      onboardingCompletedAt: '2026-11-20T08:00:00.000Z'
    })
  })

  describe('terminal screen reader mode (L-28)', () => {
    it('loads as false when the persisted blob lacks the key', async () => {
      const { terminalScreenReaderMode: _screenReader, ...legacySettings } = DEFAULT_APP_SETTINGS
      mockPersistenceRead.mockResolvedValueOnce({ success: true, data: legacySettings })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => {
        expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      })
      expect(useAppSettingsStore.getState().settings.terminalScreenReaderMode).toBe(false)
    })

    it('loads a persisted true as true', async () => {
      mockPersistenceRead.mockResolvedValueOnce({
        success: true,
        data: { ...DEFAULT_APP_SETTINGS, terminalScreenReaderMode: true }
      })

      renderHook(() => useAppSettingsLoader())

      await waitFor(() => {
        expect(useAppSettingsStore.getState().isLoaded).toBe(true)
      })
      expect(useAppSettingsStore.getState().settings.terminalScreenReaderMode).toBe(true)
    })

    it('writes the whole blob through the shared persistence facade when turned on', async () => {
      const { result } = renderHook(() => useUpdateAppSetting())

      await result.current('terminalScreenReaderMode', true)

      expect(useAppSettingsStore.getState().settings.terminalScreenReaderMode).toBe(true)
      expect(mockPersistenceWriteDebounced).toHaveBeenCalledTimes(1)
      // The whole settings object, not a patch: every other key rides along.
      expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(PersistenceKeys.appSettings, {
        ...DEFAULT_APP_SETTINGS,
        terminalScreenReaderMode: true
      })
      expect(mockPersistenceWrite).not.toHaveBeenCalled()
    })

    it('persists false again when Reset Settings runs', async () => {
      useAppSettingsStore.setState({
        settings: { ...DEFAULT_APP_SETTINGS, terminalScreenReaderMode: true },
        isLoaded: true
      })

      const { result } = renderHook(() => useResetAppSettings())

      await result.current()

      expect(useAppSettingsStore.getState().settings.terminalScreenReaderMode).toBe(false)
      expect(mockPersistenceWrite).toHaveBeenCalledWith(
        PersistenceKeys.appSettings,
        expect.objectContaining({ terminalScreenReaderMode: false })
      )
    })
  })

  it('writes one snapshot when updating multiple app settings', async () => {
    const { result } = renderHook(() => useUpdateAppSettings())

    await result.current({ colorTheme: 'dracula', appearanceMode: 'light' })

    expect(useAppSettingsStore.getState().settings.colorTheme).toBe('dracula')
    expect(useAppSettingsStore.getState().settings.appearanceMode).toBe('light')
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledTimes(1)
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({ colorTheme: 'dracula', appearanceMode: 'light' })
    )
  })

  it('returns the panels to their defaults through the shell-layout actions on reset', async () => {
    useShellLayoutStore.setState({
      railExpanded: false,
      sidePanelVisible: false,
      sshSectionVisible: false
    })

    const { result } = renderHook(() => useResetAppSettings())

    await result.current()

    const layout = useShellLayoutStore.getState()
    expect(layout.railExpanded).toBe(true)
    // The right panel default is closed (Paper 2.2).
    expect(layout.sidePanelVisible).toBe(false)
    expect(layout.sshSectionVisible).toBe(true)
    expect(mockPersistenceWrite).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      DEFAULT_APP_SETTINGS
    )
  })

  it('clears all ACP timeout overrides in the backend when app settings are reset', async () => {
    useAppSettingsStore.setState({
      settings: {
        ...DEFAULT_APP_SETTINGS,
        acpTurnTimeoutSecs: 7200,
        acpTurnIdleTimeoutSecs: 1800,
        acpSessionNewTimeoutSecs: 120,
        acpSessionReopenTimeoutSecs: 300,
        agentIdleWindowSecs: 7200,
        groupMaxHops: 9
      },
      isLoaded: true
    })

    const { result } = renderHook(() => useResetAppSettings())

    await result.current()

    expect(mockSetTurnTimeout).toHaveBeenCalledWith(null)
    expect(mockSetTurnIdleTimeout).toHaveBeenCalledWith(null)
    expect(mockSetSessionNewTimeout).toHaveBeenCalledWith(null)
    expect(mockSetSessionReopenTimeout).toHaveBeenCalledWith(null)
    expect(mockSetAgentIdleWindow).toHaveBeenCalledWith(null)
    expect(mockSetGroupMaxHops).toHaveBeenCalledWith(DEFAULT_APP_SETTINGS.groupMaxHops)
  })
})
