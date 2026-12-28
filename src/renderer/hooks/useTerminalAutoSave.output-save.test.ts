import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockWriteDebounced } = vi.hoisted(() => ({
  mockWriteDebounced: vi.fn(async () => ({ success: true as const, data: undefined }))
}))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      ...actual.persistenceApi,
      writeDebounced: mockWriteDebounced,
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(async () => ({ success: true }))
    }
  }
})

const projectState = { activeProjectId: 'proj-1' }
vi.mock('../stores/project-store', () => ({
  useProjectStore: Object.assign(
    (selector?: (state: typeof projectState) => unknown) =>
      selector ? selector(projectState) : projectState,
    { getState: () => projectState }
  )
}))

vi.mock('../utils/terminal-registry', () => ({
  extractScrollback: vi.fn(() => undefined),
  getTerminalModes: vi.fn(() => undefined),
  onTerminalModesChanged: vi.fn(() => () => {})
}))

import { useTerminalStore } from '../stores/terminal-store'
import { TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS, useTerminalAutoSave } from './useTerminalAutoSave'

function seedTerminal(): void {
  useTerminalStore.setState({
    terminals: [
      {
        id: 'term-1',
        name: 'Terminal 1',
        projectId: 'proj-1',
        shell: 'bash',
        ptyId: 'pty-1',
        cwd: '/projects/a',
        output: [],
        healthStatus: 'running',
        isHidden: false
      }
    ],
    activeTerminalId: 'term-1',
    ptyIdIndex: new Map([['pty-1', 'term-1']])
  })
}

describe('useTerminalAutoSave output-only persistence (TM-3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    seedTerminal()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('control: a cwd change still persists immediately', () => {
    const { unmount } = renderHook(() => useTerminalAutoSave())
    // First store change is skipped by hasInitialized; consume it.
    act(() => {
      useTerminalStore.getState().updateTerminalCwd('term-1', '/projects/a/one')
    })
    mockWriteDebounced.mockClear()

    act(() => {
      useTerminalStore.getState().updateTerminalCwd('term-1', '/projects/a/two')
    })

    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    expect(mockWriteDebounced.mock.calls[0]?.[0]).toBe('terminals/proj-1')
    unmount()
  })

  it('transcript/scrollback-only changes schedule a throttled layout save', () => {
    const { unmount } = renderHook(() => useTerminalAutoSave())
    // First state change is skipped by hasInitialized, so trigger output after it.
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'line 1\r\n')
    })
    act(() => {
      useTerminalStore.getState().updateTerminalScrollback('term-1', ['line 1'])
    })
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'line 2\r\n')
    })

    // Trailing throttle: no synchronous write on every output chunk.
    expect(mockWriteDebounced).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS)
    })

    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    const [key, value] = mockWriteDebounced.mock.calls[0] ?? []
    expect(key).toBe('terminals/proj-1')
    const saved = value as {
      terminals: Array<{ id: string; transcript?: string }>
    }
    expect(saved.terminals[0]?.transcript).toContain('line 2')
    unmount()
  })

  it('continuous output checkpoints once per interval instead of resetting forever', () => {
    const { unmount } = renderHook(() => useTerminalAutoSave())
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'first\r\n')
    })
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'second\r\n')
    })
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'third\r\n')
    })
    expect(mockWriteDebounced).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS)
    })
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)

    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'fourth\r\n')
    })
    act(() => {
      vi.advanceTimersByTime(TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS)
    })
    expect(mockWriteDebounced).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('a structural save cancels the pending output timer and includes latest output', () => {
    const { unmount } = renderHook(() => useTerminalAutoSave())
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'first\r\n')
    })
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'pending output\r\n')
    })
    expect(mockWriteDebounced).not.toHaveBeenCalled()

    act(() => {
      useTerminalStore.getState().updateTerminalCwd('term-1', '/projects/a/two')
    })
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    const saved = mockWriteDebounced.mock.calls[0]?.[1] as {
      terminals: Array<{ cwd?: string; transcript?: string }>
    }
    expect(saved.terminals[0]?.cwd).toBe('/projects/a/two')
    expect(saved.terminals[0]?.transcript).toContain('pending output')

    act(() => {
      vi.advanceTimersByTime(TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS)
    })
    expect(mockWriteDebounced).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('clears the pending timer on unmount', () => {
    const { unmount } = renderHook(() => useTerminalAutoSave())
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'first\r\n')
    })
    act(() => {
      useTerminalStore.getState().appendTranscript('pty-1', 'second\r\n')
    })
    unmount()

    act(() => {
      vi.advanceTimersByTime(TERMINAL_OUTPUT_AUTOSAVE_DELAY_MS)
    })
    expect(mockWriteDebounced).not.toHaveBeenCalled()
  })
})
