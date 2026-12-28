import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWindowState } from '@/hooks/use-window-state'
import { CLOSE_WRITE_TIMEOUT_MS } from '@/lib/close-flush'
import { useAppClose } from './use-app-close'

const {
  windowMock,
  persistenceMock,
  windowApiMock,
  runtimeMock,
  logMock,
  tauriEventHandlers,
  unmountCanvases,
  flushEditorPersistence,
  cancelAllAutoSaves,
  dirtyCountRef,
  saveAllDirty,
  toastError
} = vi.hoisted(() => ({
  windowMock: {
    isMaximized: vi.fn(async () => false),
    scaleFactor: vi.fn(async () => 1),
    outerPosition: vi.fn(async () => ({ x: 40, y: 30 })),
    outerSize: vi.fn(async () => ({ width: 1100, height: 700 })),
    setPosition: vi.fn(async (_position: unknown) => {}),
    setSize: vi.fn(async (_size: unknown) => {}),
    maximize: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    unminimize: vi.fn(async () => {}),
    setFocus: vi.fn(async () => {}),
    onMoved: vi.fn(async () => vi.fn()),
    onResized: vi.fn(async () => vi.fn()),
    onCloseRequested: vi.fn(async (_handler: unknown) => vi.fn())
  },
  persistenceMock: {
    read: vi.fn(async () => ({ success: false, data: null })),
    write: vi.fn(async (_key: string, _value: unknown) => ({ success: true })),
    writeDebounced: vi.fn(async (_key: string, _value: unknown) => ({ success: true })),
    flushPendingWrites: vi.fn(async () => ({ success: true }))
  },
  windowApiMock: {
    onCloseRequested: vi.fn((_callback: () => Promise<boolean>) => () => {}),
    respondToClose: vi.fn((_response: 'close' | 'cancel') => {})
  },
  runtimeMock: { isTauri: true },
  logMock: vi.fn(async (_payload: unknown) => {}),
  tauriEventHandlers: new Map<string, () => void>(),
  unmountCanvases: vi.fn(async (_projectIds?: string[]) => true),
  flushEditorPersistence: vi.fn(async () => {}),
  cancelAllAutoSaves: vi.fn(),
  dirtyCountRef: { current: 0 },
  saveAllDirty: vi.fn(async () => {}),
  toastError: vi.fn()
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowMock,
  availableMonitors: async () => [],
  primaryMonitor: async () => null,
  LogicalPosition: class {},
  LogicalSize: class {}
}))
vi.mock('@/lib/api', () => ({ persistenceApi: persistenceMock, windowApi: windowApiMock }))
vi.mock('@/lib/tauri-wayland', () => ({ isWaylandSession: async () => false }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: (payload: unknown) => logMock(payload) }))
vi.mock('@/lib/tauri-window-api', () => ({ hasAppCloseOwner: () => true }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => runtimeMock.isTauri,
  cleanupTauriListener: (fn: unknown) => {
    if (typeof fn === 'function') fn()
  }
}))
vi.mock('@/lib/tauri-event', () => ({
  listen: async (event: string, handler: () => void) => {
    tauriEventHandlers.set(event, handler)
    return () => tauriEventHandlers.delete(event)
  }
}))
vi.mock('@/lib/acp-history-persistence', () => ({
  flushSessionHistory: async () => {},
  waitForPendingSessionIndexWrite: async () => {}
}))
vi.mock('@/hooks/editor-persistence/flush-scheduler', () => ({
  flushEditorPersistence
}))
vi.mock('@/lib/editor-auto-save', () => ({ cancelAllAutoSaves }))
vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => ({
      getDirtyFileCount: () => dirtyCountRef.current,
      saveAllDirty
    })
  }
}))
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('@/lib/canvas-unmount-flow', () => ({ unmountCanvases }))

const geometry = { x: 40, y: 30, width: 1100, height: 700, isMaximized: false }

const mockSaveTerminalLayout = vi.hoisted(() => vi.fn(async (_projectId: string) => {}))
vi.mock('@/hooks/useTerminalAutoSave', () => ({
  saveTerminalLayout: mockSaveTerminalLayout
}))

// Every describe shares these module-level mocks and refs. Random test seeds
// reorder the describes, so reset implementations (including queued *Once
// calls) and mutable state before each case and flush unmount writes before
// the next case can observe them.
function resetSharedState() {
  dirtyCountRef.current = 0
  runtimeMock.isTauri = true
  tauriEventHandlers.clear()
  persistenceMock.read.mockReset().mockResolvedValue({ success: false, data: null })
  persistenceMock.write.mockReset().mockResolvedValue({ success: true })
  persistenceMock.writeDebounced.mockReset().mockResolvedValue({ success: true })
  persistenceMock.flushPendingWrites.mockReset().mockResolvedValue({ success: true })
  unmountCanvases.mockReset().mockResolvedValue(true)
  flushEditorPersistence.mockReset().mockResolvedValue(undefined)
  cancelAllAutoSaves.mockReset()
  saveAllDirty.mockReset().mockImplementation(async () => {
    dirtyCountRef.current = 0
  })
  mockSaveTerminalLayout.mockReset().mockResolvedValue(undefined)
  windowMock.show.mockReset().mockResolvedValue(undefined)
  windowMock.unminimize.mockReset().mockResolvedValue(undefined)
  windowMock.setFocus.mockReset().mockResolvedValue(undefined)
}

beforeEach(async () => {
  vi.clearAllMocks()
  vi.useRealTimers()
  resetSharedState()
  const { useProjectStore } = await import('@/stores/project-store')
  useProjectStore.setState({ activeProjectId: '' })
})

afterEach(async () => {
  vi.useRealTimers()
  cleanup()
  // Let the unmount's window-state write settle while this case's mocks are
  // still installed instead of leaking into the next case.
  await act(async () => {})
  dirtyCountRef.current = 0
  tauriEventHandlers.clear()
})

async function mountApp() {
  const rendered = renderHook(() => {
    useWindowState()
    return useAppClose()
  })
  await waitFor(() => expect(windowMock.onCloseRequested).toHaveBeenCalledOnce())
  const appCloseCallback = windowApiMock.onCloseRequested.mock.calls[0][0]
  const windowStateListener = windowMock.onCloseRequested.mock.calls[0][0] as (event: {
    preventDefault: () => void
  }) => void
  return {
    result: rendered.result,
    requestAppClose: () => void appCloseCallback(),
    fireWindowStateCloseListener: () => windowStateListener({ preventDefault: () => {} })
  }
}

function deferWindowStateWrite(): () => void {
  let land: () => void = () => {}
  persistenceMock.write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        land = () => resolve({ success: true })
      })
  )
  return () => land()
}

describe('useAppClose window geometry flush', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriEventHandlers.clear()
    runtimeMock.isTauri = true
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('destroys the window only after the close-time geometry write lands', async () => {
    const { requestAppClose, fireWindowStateCloseListener } = await mountApp()
    const landWrite = deferWindowStateWrite()

    await act(async () => {
      requestAppClose()
      fireWindowStateCloseListener()
    })
    await waitFor(() =>
      expect(persistenceMock.write).toHaveBeenCalledWith(PersistenceKeys.windowState, geometry)
    )
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()

    await act(async () => {
      landWrite()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    expect(persistenceMock.write).toHaveBeenCalledOnce()
  })

  it('tray Quit destroys the window only after the geometry write lands', async () => {
    await mountApp()
    await waitFor(() => expect(tauriEventHandlers.has('tray:quit-requested')).toBe(true))
    const landWrite = deferWindowStateWrite()

    await act(async () => {
      tauriEventHandlers.get('tray:quit-requested')?.()
    })
    await waitFor(() =>
      expect(persistenceMock.write).toHaveBeenCalledWith(PersistenceKeys.windowState, geometry)
    )
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()

    await act(async () => {
      landWrite()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    expect(persistenceMock.write).toHaveBeenCalledOnce()
  })

  it('still destroys the window when the geometry write hangs past the timeout', async () => {
    const { requestAppClose } = await mountApp()
    vi.useFakeTimers()
    persistenceMock.write.mockImplementationOnce(() => new Promise(() => {}))

    await act(async () => {
      requestAppClose()
      await vi.advanceTimersByTimeAsync(CLOSE_WRITE_TIMEOUT_MS - 1)
    })
    expect(persistenceMock.write).toHaveBeenCalledWith(PersistenceKeys.windowState, geometry)
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close')
    expect(logMock).toHaveBeenCalledWith({
      level: 'warn',
      source: 'use-window-state',
      message: `Close-time window state write timed out after ${CLOSE_WRITE_TIMEOUT_MS}ms; closing anyway`
    })
  })

  it('closes without a geometry write outside the Tauri context', async () => {
    runtimeMock.isTauri = false
    renderHook(() => {
      useWindowState()
      return useAppClose()
    })
    const appCloseCallback = windowApiMock.onCloseRequested.mock.calls[0][0]

    await act(async () => {
      void appCloseCallback()
    })

    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    expect(persistenceMock.write).not.toHaveBeenCalled()
  })
})

describe('useAppClose shared tray/menu quit prompt (Windows File Exit)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriEventHandlers.clear()
    runtimeMock.isTauri = true
    dirtyCountRef.current = 0
    unmountCanvases.mockResolvedValue(true)
    flushEditorPersistence.mockResolvedValue(undefined)
    cancelAllAutoSaves.mockReset()
    saveAllDirty.mockReset()
    saveAllDirty.mockImplementation(async () => {
      dirtyCountRef.current = 0
    })
    windowMock.show.mockResolvedValue(undefined)
    windowMock.unminimize.mockResolvedValue(undefined)
    windowMock.setFocus.mockResolvedValue(undefined)
  })

  afterEach(() => {
    // Random test seeds can place these cases before other describes whose
    // beforeEach does not reset the shared dirty counter.
    dirtyCountRef.current = 0
    tauriEventHandlers.clear()
  })

  it('brings a hidden/minimized window forward for the dirty prompt and Cancel keeps the quit open', async () => {
    dirtyCountRef.current = 2
    const { result } = renderHook(() => useAppClose())
    await waitFor(() => expect(tauriEventHandlers.has('tray:quit-requested')).toBe(true))

    await act(async () => {
      tauriEventHandlers.get('tray:quit-requested')?.()
    })

    await waitFor(() => expect(result.current.isAppCloseDialogOpen).toBe(true))
    expect(result.current.appCloseDirtyCount).toBe(2)
    expect(windowMock.show).toHaveBeenCalledTimes(1)
    expect(windowMock.unminimize).toHaveBeenCalledTimes(1)
    expect(windowMock.setFocus).toHaveBeenCalledTimes(1)
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()
    expect(flushEditorPersistence).not.toHaveBeenCalled()
    expect(saveAllDirty).not.toHaveBeenCalled()

    await act(async () => {
      result.current.handleCancelAppClose()
    })

    expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(result.current.isAppCloseDialogOpen).toBe(false)
    expect(dirtyCountRef.current).toBe(2)
    expect(flushEditorPersistence).not.toHaveBeenCalled()
    expect(cancelAllAutoSaves).not.toHaveBeenCalled()
  })

  it('Save All from the shared tray/menu quit event saves, flushes, and destroys the window', async () => {
    dirtyCountRef.current = 1
    const { result } = renderHook(() => useAppClose())
    await waitFor(() => expect(tauriEventHandlers.has('tray:quit-requested')).toBe(true))

    await act(async () => {
      tauriEventHandlers.get('tray:quit-requested')?.()
    })
    await waitFor(() => expect(result.current.isAppCloseDialogOpen).toBe(true))
    expect(windowMock.show).toHaveBeenCalled()

    await act(async () => {
      await result.current.handleSaveAllAndClose()
    })

    expect(saveAllDirty).toHaveBeenCalledTimes(1)
    expect(flushEditorPersistence).toHaveBeenCalledWith(undefined)
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')
    expect(result.current.isAppCloseDialogOpen).toBe(false)
  })

  it('reveals the window when a clean hidden-window quit flush fails so the error is visible', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    dirtyCountRef.current = 0
    flushEditorPersistence.mockRejectedValueOnce(new Error('capture failed'))
    const { result } = renderHook(() => useAppClose())
    await waitFor(() => expect(tauriEventHandlers.has('tray:quit-requested')).toBe(true))

    try {
      await act(async () => {
        tauriEventHandlers.get('tray:quit-requested')?.()
      })
      await waitFor(() => expect(windowMock.show).toHaveBeenCalledTimes(1))
      expect(windowMock.show).toHaveBeenCalled()
      expect(windowMock.unminimize).toHaveBeenCalledTimes(1)
      expect(windowMock.setFocus).toHaveBeenCalledTimes(1)
      expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel')
      expect(result.current.isAppCloseDialogOpen).toBe(false)
      expect(toastError).toHaveBeenCalledWith(
        'Unsaved editor changes could not be captured yet. The app is still open; try closing again.'
      )
    } finally {
      errorSpy.mockRestore()
    }
  })
})

describe('useAppClose terminal layout flush (TM-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriEventHandlers.clear()
    runtimeMock.isTauri = true
    mockSaveTerminalLayout.mockReset()
    mockSaveTerminalLayout.mockResolvedValue(undefined)
  })

  afterEach(async () => {
    const { useProjectStore } = await import('@/stores/project-store')
    useProjectStore.setState({ activeProjectId: '' })
  })

  it('awaits the active project terminal layout write before destroying the window', async () => {
    const { useProjectStore } = await import('@/stores/project-store')
    useProjectStore.setState({ activeProjectId: 'proj-1' })
    let land: () => void = () => {}
    mockSaveTerminalLayout.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          land = resolve
        })
    )
    const { requestAppClose } = await mountApp()

    await act(async () => {
      requestAppClose()
    })
    await waitFor(() => expect(mockSaveTerminalLayout).toHaveBeenCalledWith('proj-1'))
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()

    await act(async () => {
      land()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
  })

  it('still closes when the terminal layout flush fails', async () => {
    const { useProjectStore } = await import('@/stores/project-store')
    useProjectStore.setState({ activeProjectId: 'proj-1' })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockSaveTerminalLayout.mockRejectedValueOnce(new Error('terminal layout write failed'))
    const { requestAppClose } = await mountApp()

    try {
      await act(async () => {
        requestAppClose()
      })
      await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to flush terminal layout before close:',
        expect.any(Error)
      )
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('skips the terminal layout write when there is no active project', async () => {
    const { requestAppClose } = await mountApp()
    await act(async () => {
      requestAppClose()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    expect(mockSaveTerminalLayout).not.toHaveBeenCalled()
  })
})

describe('useAppClose canvas unmount (AD-31)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    tauriEventHandlers.clear()
    runtimeMock.isTauri = true
    dirtyCountRef.current = 0
    unmountCanvases.mockResolvedValue(true)
  })

  it('closes only after every canvas was saved and unmounted', async () => {
    let unmounted: (value: boolean) => void = () => {}
    unmountCanvases.mockReturnValueOnce(new Promise((resolve) => (unmounted = resolve)))
    const { requestAppClose } = await mountApp()

    await act(async () => {
      requestAppClose()
    })
    expect(unmountCanvases).toHaveBeenCalledWith()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalled()
    expect(persistenceMock.flushPendingWrites).not.toHaveBeenCalled()

    await act(async () => {
      unmounted(true)
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
  })

  it('cancels the quit when the user keeps editing an unsaved canvas', async () => {
    unmountCanvases.mockResolvedValueOnce(false)
    const { requestAppClose } = await mountApp()

    await act(async () => {
      requestAppClose()
    })

    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel'))
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(persistenceMock.flushPendingWrites).not.toHaveBeenCalled()
  })
  describe('useAppClose editor persistence flush', () => {
    beforeEach(() => {
      vi.clearAllMocks()
      tauriEventHandlers.clear()
      runtimeMock.isTauri = true
      dirtyCountRef.current = 0
      unmountCanvases.mockReset()
      unmountCanvases.mockResolvedValue(true)
      flushEditorPersistence.mockReset()
      flushEditorPersistence.mockResolvedValue(undefined)
      cancelAllAutoSaves.mockReset()
      saveAllDirty.mockReset()
      saveAllDirty.mockImplementation(async () => {
        dirtyCountRef.current = 0
      })
      mockSaveTerminalLayout.mockReset()
      mockSaveTerminalLayout.mockResolvedValue(undefined)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('flushes the current editor state (normal, drafts allowed) before pending writes when closing clean', async () => {
      const { requestAppClose } = await mountApp()

      await act(async () => {
        requestAppClose()
      })

      await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
      expect(flushEditorPersistence).toHaveBeenCalledWith(undefined)
    })

    it("Don't Save cancels auto-save timers and flushes clean records with discardDrafts:true", async () => {
      dirtyCountRef.current = 2
      const { result } = renderHook(() => useAppClose())

      await act(async () => {
        result.current.handleDiscardAllAndClose()
      })

      await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
      expect(cancelAllAutoSaves).toHaveBeenCalledTimes(1)
      expect(flushEditorPersistence).toHaveBeenCalledWith({ discardDrafts: true })
      expect(saveAllDirty).not.toHaveBeenCalled()
    })

    it('Save All saves dirty files then flushes editor state and terminal layout together without discarding drafts', async () => {
      const { useProjectStore } = await import('@/stores/project-store')
      useProjectStore.setState({ activeProjectId: 'proj-1' })
      mockSaveTerminalLayout.mockClear()
      mockSaveTerminalLayout.mockResolvedValue(undefined)
      dirtyCountRef.current = 1
      const { result } = renderHook(() => useAppClose())

      try {
        await act(async () => {
          await result.current.handleSaveAllAndClose()
        })

        await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
        expect(saveAllDirty).toHaveBeenCalledTimes(1)
        expect(flushEditorPersistence).toHaveBeenCalledWith(undefined)
        expect(mockSaveTerminalLayout).toHaveBeenCalledWith('proj-1')
        expect(cancelAllAutoSaves).not.toHaveBeenCalled()
      } finally {
        useProjectStore.setState({ activeProjectId: '' })
      }
    })

    it('blocks close, toasts, restores the retryable dialog and keeps the draft when Save All waits then editor capture fails', async () => {
      const { useProjectStore } = await import('@/stores/project-store')
      useProjectStore.setState({ activeProjectId: 'proj-1' })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      dirtyCountRef.current = 1
      let resolveSaveAll: () => void = () => {}
      saveAllDirty.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSaveAll = resolve
          })
      )
      let rejectFlush: (error: unknown) => void = () => {}
      flushEditorPersistence.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFlush = reject
          })
      )
      const { result } = renderHook(() => useAppClose())

      try {
        let handling: Promise<void> = Promise.resolve()
        act(() => {
          handling = result.current.handleSaveAllAndClose()
        })

        // The user keeps typing while Save All is still awaiting; the store
        // reports clean but the live draft still exists when close flushes.
        await act(async () => {
          dirtyCountRef.current = 0
          resolveSaveAll()
        })
        await waitFor(() => expect(flushEditorPersistence).toHaveBeenCalledWith(undefined))

        dirtyCountRef.current = 1
        const { EditorContentFlushError } = await import('@/lib/editor-content-flush')
        await act(async () => {
          rejectFlush(new EditorContentFlushError())
          await handling
        })

        expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel')
        expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
        expect(toastError).toHaveBeenCalledWith(
          'Unsaved editor changes could not be captured yet. The app is still open; try closing again.'
        )
        expect(result.current.isAppCloseDialogOpen).toBe(true)
        expect(result.current.appCloseDirtyCount).toBe(1)
        expect(flushEditorPersistence).not.toHaveBeenCalledWith({ discardDrafts: true })
        expect(cancelAllAutoSaves).not.toHaveBeenCalled()
        expect(persistenceMock.flushPendingWrites).not.toHaveBeenCalled()
        expect(mockSaveTerminalLayout).not.toHaveBeenCalled()

        // Retry succeeds once capture works again and closes normally.
        await act(async () => {
          await result.current.handleSaveAllAndClose()
        })
        expect(saveAllDirty).toHaveBeenCalledTimes(2)
        await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
        expect(result.current.isAppCloseDialogOpen).toBe(false)
      } finally {
        errorSpy.mockRestore()
        useProjectStore.setState({ activeProjectId: '' })
      }
    })

    it('blocks close and keeps retryable state when saveAllDirty rejects', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = renderHook(() => useAppClose())
      saveAllDirty.mockRejectedValueOnce(new Error('disk full'))
      dirtyCountRef.current = 1
      let handling: Promise<void> = Promise.resolve()
      try {
        act(() => {
          handling = result.current.handleSaveAllAndClose()
        })
        await act(async () => {
          await handling
        })

        expect(toastError).toHaveBeenCalledWith(
          'Some files failed to save. Please try again or discard changes.'
        )
        expect(windowApiMock.respondToClose).not.toHaveBeenCalled()
        expect(flushEditorPersistence).not.toHaveBeenCalled()
        expect(cancelAllAutoSaves).not.toHaveBeenCalled()
        expect(dirtyCountRef.current).toBe(1)

        // Retry after the failure succeeds.
        dirtyCountRef.current = 1
        await act(async () => {
          await result.current.handleSaveAllAndClose()
        })
        expect(saveAllDirty).toHaveBeenCalledTimes(2)
        await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('blocks a clean window-close request when live editor capture fails and allows retry', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      dirtyCountRef.current = 0
      flushEditorPersistence.mockRejectedValueOnce(new Error('conversion failed'))
      const { requestAppClose } = await mountApp()
      try {
        await act(async () => {
          requestAppClose()
        })
        await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel'))
        expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
        expect(toastError).toHaveBeenCalledWith(
          'Unsaved editor changes could not be captured yet. The app is still open; try closing again.'
        )
        expect(persistenceMock.flushPendingWrites).not.toHaveBeenCalled()

        await act(async () => {
          requestAppClose()
        })
        await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
      } finally {
        errorSpy.mockRestore()
      }
    })
  })
})
