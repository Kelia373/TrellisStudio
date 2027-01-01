import { render, renderHook, waitFor } from '@testing-library/react'
import { createElement, StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useVisibilityState } from './use-visibility-state'

const {
  mockSetVisibilityState,
  mockSetAppHidden,
  mockTruncateHiddenTerminalBuffers,
  mockIsMinimized,
  mockOnFocusChanged,
  mockReportLifecycle,
  mockFocusHandlers,
  mockCleanupTauriListener,
  mockIsTauriContext,
  mockHiddenBufferTruncationDelay
} = vi.hoisted(() => ({
  mockSetVisibilityState: vi.fn(() => Promise.resolve()),
  mockSetAppHidden: vi.fn(),
  mockTruncateHiddenTerminalBuffers: vi.fn(),
  mockIsMinimized: vi.fn(() => Promise.resolve(false)),
  mockFocusHandlers: [] as Array<(event: { payload: boolean }) => void>,
  mockOnFocusChanged: vi.fn((cb: (event: { payload: boolean }) => void) => {
    mockFocusHandlers.push(cb)
    return Promise.resolve(vi.fn())
  }),
  mockReportLifecycle: vi.fn(() => Promise.resolve({ success: true })),
  mockCleanupTauriListener: vi.fn(),
  mockIsTauriContext: vi.fn(() => false),
  mockHiddenBufferTruncationDelay: 1000
}))

vi.mock('@/lib/visibility-api', () => ({
  visibilityApi: {
    setVisibilityState: mockSetVisibilityState
  }
}))

vi.mock('@/lib/window-lifecycle-api', () => ({
  reportWindowLifecycleState: mockReportLifecycle
}))

vi.mock('@/stores/terminal-store', () => ({
  HIDDEN_BUFFER_TRUNCATION_DELAY: mockHiddenBufferTruncationDelay,
  useTerminalStore: {
    getState: vi.fn(() => ({
      setAppHidden: mockSetAppHidden,
      truncateHiddenTerminalBuffers: mockTruncateHiddenTerminalBuffers
    }))
  }
}))

vi.mock('@/lib/tauri-runtime', () => ({
  cleanupTauriListener: mockCleanupTauriListener,
  isTauriContext: mockIsTauriContext
}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isMinimized: mockIsMinimized,
    onFocusChanged: mockOnFocusChanged
  })
}))

describe('useVisibilityState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFocusHandlers.length = 0
    mockIsTauriContext.mockReturnValue(false)
    mockIsMinimized.mockResolvedValue(false)
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('broadcasts initial visible state and marks app as visible', async () => {
    renderHook(() => useVisibilityState())

    await waitFor(() => {
      expect(mockSetAppHidden).toHaveBeenCalledWith(false)
      expect(mockSetVisibilityState).toHaveBeenCalledWith(true)
    })
  })

  it('does not rebroadcast when visibility state does not change', async () => {
    renderHook(() => useVisibilityState())

    await waitFor(() => {
      expect(mockSetVisibilityState).toHaveBeenCalledTimes(1)
    })

    document.dispatchEvent(new Event('visibilitychange'))

    expect(mockSetVisibilityState).toHaveBeenCalledTimes(1)
  })

  it('marks the app hidden and broadcasts when document becomes hidden', async () => {
    renderHook(() => useVisibilityState())

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    })
    document.dispatchEvent(new Event('visibilitychange'))

    await waitFor(() => {
      expect(mockSetAppHidden).toHaveBeenCalledWith(true)
    })

    expect(mockSetVisibilityState.mock.calls.some((call) => call[0 as number] === false)).toBe(true)
  })

  it('schedules hidden-state maintenance while the app stays hidden', () => {
    vi.useFakeTimers()

    renderHook(() => useVisibilityState())

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    })
    document.dispatchEvent(new Event('visibilitychange'))

    expect(mockSetAppHidden).toHaveBeenCalledWith(true)

    mockTruncateHiddenTerminalBuffers.mockClear()
    vi.advanceTimersByTime(mockHiddenBufferTruncationDelay + 1)

    expect(mockTruncateHiddenTerminalBuffers).toHaveBeenCalled()
  })

  it('uses Tauri minimize state as a visibility fallback', async () => {
    mockIsTauriContext.mockReturnValue(true)
    mockIsMinimized.mockResolvedValue(true)

    renderHook(() => useVisibilityState())

    await waitFor(() => {
      expect(mockIsMinimized).toHaveBeenCalled()
      expect(mockSetAppHidden).toHaveBeenCalledWith(true)
    })

    expect(mockSetVisibilityState.mock.calls.some((call) => call[0 as number] === false)).toBe(true)
  })

  it('does not emit an initial visible pulse before minimized state is known', async () => {
    mockIsTauriContext.mockReturnValue(true)
    mockIsMinimized.mockResolvedValue(true)

    renderHook(() => useVisibilityState())

    await waitFor(() => {
      expect(mockSetVisibilityState).toHaveBeenCalled()
    })

    expect(mockSetVisibilityState.mock.calls.at(0)?.at(0)).toBe(false)
  })

  it('marks the document inactive while hidden or blurred and clears it when visible and focused', async () => {
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    try {
      const view = renderHook(() => useVisibilityState())
      await waitFor(() => {
        expect(mockSetVisibilityState).toHaveBeenCalled()
      })
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)

      window.dispatchEvent(new Event('blur'))
      expect(document.documentElement.dataset.appInactive).toBe('true')

      window.dispatchEvent(new Event('focus'))
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden'
      })
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => {
        expect(document.documentElement.dataset.appInactive).toBe('true')
      })

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible'
      })
      document.dispatchEvent(new Event('visibilitychange'))
      await waitFor(() => {
        expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)
      })
      view.unmount()
      expect(document.documentElement.hasAttribute('data-app-inactive')).toBe(false)
    } finally {
      hasFocus.mockRestore()
    }
  })

  it('tracks four states and reports each transition to the desktop lifecycle host', async () => {
    mockIsTauriContext.mockReturnValue(true)
    const view = renderHook(() => useVisibilityState())

    await waitFor(() => {
      expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused')
    })
    expect(document.documentElement.dataset.windowState).toBe('focused')

    window.dispatchEvent(new Event('blur'))
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('blurred'))
    expect(document.documentElement.dataset.windowState).toBe('blurred')
    // blurred is still terminal-visible
    expect(mockSetVisibilityState).not.toHaveBeenCalledWith(false)

    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))

    // Tauri real minimized state: hidden document + isMinimized true
    mockIsMinimized.mockResolvedValue(true)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden'
    })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('minimized'))
    expect(document.documentElement.dataset.windowState).toBe('minimized')
    expect(mockSetVisibilityState).toHaveBeenLastCalledWith(false)

    // Restoring immediately reports focused (Normal target on the host)
    mockIsMinimized.mockResolvedValue(false)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible'
    })
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))
    expect(mockSetVisibilityState).toHaveBeenLastCalledWith(true)
    view.unmount()
  })

  it('uses Tauri onFocusChanged as the focus source for focused/blurred', async () => {
    mockIsTauriContext.mockReturnValue(true)
    const view = renderHook(() => useVisibilityState())
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))
    await waitFor(() => expect(mockFocusHandlers.length).toBeGreaterThan(0))

    mockFocusHandlers.at(-1)?.({ payload: false })
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('blurred'))
    expect(document.documentElement.dataset.windowState).toBe('blurred')

    mockFocusHandlers.at(-1)?.({ payload: true })
    await waitFor(() => expect(mockReportLifecycle).toHaveBeenLastCalledWith('focused'))
    view.unmount()
  })

  it('registers shared DOM/window listeners once across consumers and StrictMode, and cleans them up', async () => {
    mockIsTauriContext.mockReturnValue(true)
    const addDoc = vi.spyOn(document, 'addEventListener')
    const removeDoc = vi.spyOn(document, 'removeEventListener')
    const addWin = vi.spyOn(window, 'addEventListener')
    const removeWin = vi.spyOn(window, 'removeEventListener')

    function TwoConsumers(): null {
      useVisibilityState()
      useVisibilityState()
      return null
    }

    const active = (
      add: ReturnType<typeof vi.spyOn>,
      remove: ReturnType<typeof vi.spyOn>,
      type: string
    ): number =>
      add.mock.calls.filter((call) => call[0] === type).length -
      remove.mock.calls.filter((call) => call[0] === type).length

    const view = render(createElement(StrictMode, null, createElement(TwoConsumers)))
    await waitFor(() => expect(mockSetVisibilityState).toHaveBeenCalled())

    expect(active(addDoc, removeDoc, 'visibilitychange')).toBe(1)
    expect(active(addWin, removeWin, 'focus')).toBe(1)
    expect(active(addWin, removeWin, 'blur')).toBe(1)

    const cleanupsBeforeUnmount = mockCleanupTauriListener.mock.calls.length
    view.unmount()

    expect(active(addDoc, removeDoc, 'visibilitychange')).toBe(0)
    expect(active(addWin, removeWin, 'focus')).toBe(0)
    expect(active(addWin, removeWin, 'blur')).toBe(0)
    expect(mockCleanupTauriListener.mock.calls.length).toBeGreaterThan(cleanupsBeforeUnmount)
    addDoc.mockRestore()
    removeDoc.mockRestore()
    addWin.mockRestore()
    removeWin.mockRestore()
  })
})
