import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  toastError,
  saveTerminalLayoutMock,
  mockListCatalog
} = vi.hoisted(() => ({
  windowMock: {
    isMaximized: vi.fn(async () => false),
    scaleFactor: vi.fn(async () => 1),
    outerPosition: vi.fn(async () => ({ x: 40, y: 30 })),
    outerSize: vi.fn(async () => ({ width: 1100, height: 700 })),
    setPosition: vi.fn(async (_position: unknown) => {}),
    setSize: vi.fn(async (_size: unknown) => {}),
    maximize: vi.fn(async () => {}),
    unmaximize: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    unminimize: vi.fn(async () => {}),
    setFocus: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    onMoved: vi.fn(async () => vi.fn()),
    onResized: vi.fn(async () => vi.fn()),
    onCloseRequested: vi.fn(async (_handler: unknown) => vi.fn())
  },
  persistenceMock: {
    read: vi.fn(),
    readStamped: vi.fn(),
    write: vi.fn(),
    writeDebounced: vi.fn(),
    delete: vi.fn(),
    flushPendingWrites: vi.fn(),
    watchShared: vi.fn()
  },
  windowApiMock: {
    onCloseRequested: vi.fn((_callback: () => Promise<boolean>) => () => {}),
    respondToClose: vi.fn((_response: 'close' | 'cancel') => {})
  },
  runtimeMock: { isTauri: true },
  logMock: vi.fn(async (_payload: unknown) => {}),
  tauriEventHandlers: new Map<string, () => void>(),
  unmountCanvases: vi.fn(async () => true),
  flushEditorPersistence: vi.fn(async () => {}),
  cancelAllAutoSaves: vi.fn(),
  dirtyCountRef: { current: 0 },
  saveAllDirty: vi.fn(async () => {}),
  toastError: vi.fn(),
  saveTerminalLayoutMock: vi.fn(async (_projectId: string) => {}),
  mockListCatalog: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => {})) }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowMock,
  availableMonitors: async () => [],
  primaryMonitor: async () => null,
  LogicalPosition: class {},
  LogicalSize: class {}
}))
vi.mock('@/lib/tauri-wayland', () => ({ isWaylandSession: async () => false }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: (payload: unknown) => logMock(payload) }))
vi.mock('@/lib/tauri-window-api', () => ({
  hasAppCloseOwner: () => true,
  createTauriWindowApi: () => windowApiMock
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => runtimeMock.isTauri),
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
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    flushSessionHistory: vi.fn(async () => {}),
    waitForPendingSessionIndexWrite: vi.fn(async () => {}),
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async () => null),
    loadSessionPayloadTail: vi.fn(async () => null)
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return {
    ...actual,
    loadMcpServers: vi.fn(async () => []),
    saveMcpServers: vi.fn(async () => {})
  }
})
vi.mock('@/stores/workspace-store', () => {
  type PaneNodeLike = {
    type: string
    tabs?: Array<{ type: string; id: string; sessionId?: string }>
    children?: PaneNodeLike[]
  }
  const getAllLeafPanes = (root: PaneNodeLike): PaneNodeLike[] =>
    root.type === 'leaf' ? [root] : (root.children ?? []).flatMap(getAllLeafPanes)
  const findPaneContainingTab = (root: PaneNodeLike, tabId: string): PaneNodeLike | null => {
    for (const leaf of getAllLeafPanes(root)) {
      if ((leaf.tabs ?? []).some((t) => t.id === tabId)) return leaf
    }
    return null
  }
  return {
    getAllLeafPanes,
    getAllTreeRoots: (state: { root: PaneNodeLike }) => [state.root],
    findPaneContainingTab,
    agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
    getAgentChatSessionIdsInAllTrees: () => new Set<string>(),
    useWorkspaceStore: {
      subscribe: () => () => {},
      getState: () => ({
        addAgentChatTab: vi.fn(),
        removeTab: vi.fn(),
        remapAgentChatSession: vi.fn(),
        root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null }
      })
    }
  }
})
vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: vi.fn(),
  getTabFocusedSessionId: vi.fn(() => null)
}))
vi.mock('@/hooks/editor-persistence/flush-scheduler', () => ({ flushEditorPersistence }))
vi.mock('@/lib/editor-auto-save', () => ({ cancelAllAutoSaves }))
vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => ({
      getDirtyFileCount: () => dirtyCountRef.current,
      saveAllDirty
    })
  }
}))
vi.mock('sonner', () => ({ toast: { error: toastError, warning: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/canvas-unmount-flow', () => ({ unmountCanvases }))
vi.mock('@/hooks/useTerminalAutoSave', () => ({ saveTerminalLayout: saveTerminalLayoutMock }))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: persistenceMock,
    windowApi: windowApiMock,
    acpCatalogApi: { ...actual.acpCatalogApi, listCatalog: mockListCatalog }
  }
})

import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import {
  _resetAcpAuthForTesting,
  _resetCoalesceForTesting,
  _resetEphemeralSessionIdsForTesting,
  _resetHistorySeqWatermarksForTesting,
  _resetInFlightHistoryOpensForTesting,
  _resetInFlightPreparedForTesting,
  _resetLiveSwitchSourcesForTesting,
  _resetSessionIndexLoadGenerationForTesting,
  useAcpStore
} from '@/stores/acp-store'
import { _resetDefiniteSpawnRejectionsForTesting } from '@/stores/acp-store/shared-state'
import { rememberedAuthMethods } from '@/stores/acp-store/slices/agent'
import { FRESH } from '@/stores/acp-store/testkit'
import { useProjectStore } from '@/stores/project-store'

function cloneConfig(config: StoredAgentConfig): StoredAgentConfig {
  return { ...config, args: [...(config.args ?? [])], env: { ...(config.env ?? {}) } }
}

function cloneList(list: readonly StoredAgentConfig[]): StoredAgentConfig[] {
  return list.map(cloneConfig)
}

function config(id: string, name = id, command = 'agent'): StoredAgentConfig {
  return { id, configId: id, name, command, args: ['acp'], env: {} }
}

interface PendingWrite {
  key: string
  value: unknown
  settled: boolean
  succeed: () => void
  fail: (error?: string) => void
}

let disk: StoredAgentConfig[] = []
let pendingWrites: PendingWrite[] = []
let writeLog: Array<{ key: string; value: unknown }> = []

function applyDiskWrite(key: string, value: unknown): void {
  if (key === PersistenceKeys.acpAgents && Array.isArray(value)) {
    disk = cloneList(value as StoredAgentConfig[])
  }
}

function installManualWrites(): void {
  persistenceMock.write.mockImplementation(
    (
      key: string,
      value: unknown
    ): Promise<{ success: true } | { success: false; error: string }> => {
      writeLog.push({
        key,
        value: Array.isArray(value) ? cloneList(value as StoredAgentConfig[]) : value
      })
      let settle!: (result: { success: true } | { success: false; error: string }) => void
      const promise = new Promise<{ success: true } | { success: false; error: string }>(
        (resolve) => {
          settle = resolve
        }
      )
      const entry: PendingWrite = {
        key,
        value,
        settled: false,
        succeed: () => {
          if (entry.settled) return
          entry.settled = true
          applyDiskWrite(key, value)
          settle({ success: true })
        },
        fail: (error = 'disk full') => {
          if (entry.settled) return
          entry.settled = true
          settle({ success: false, error })
        }
      }
      pendingWrites.push(entry)
      return promise
    }
  )
}

function trackOperation<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined)
  return promise
}

function saveConfig(configToSave: StoredAgentConfig): Promise<void> {
  return trackOperation(useAcpStore.getState().saveAgentConfig(configToSave))
}

function deleteConfig(id: string): Promise<void> {
  return trackOperation(useAcpStore.getState().deleteAgentConfig(id))
}

async function flush(ms = 0): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function documentEventLoop(ms = 0): Promise<void> {
  await act(async () => {
    await flush(ms)
  })
}

async function settleAllPending(): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    const unsettled = pendingWrites.filter((write) => !write.settled)
    for (const write of unsettled) write.succeed()
    await flush()
    if (unsettled.length === 0 && pendingWrites.every((write) => write.settled)) break
  }
}

async function mountApp() {
  const rendered = renderHook(() => useAppClose())
  await waitFor(() => expect(windowApiMock.onCloseRequested).toHaveBeenCalledOnce())
  await waitFor(() => expect(tauriEventHandlers.has('tray:quit-requested')).toBe(true))
  const closeCallback = windowApiMock.onCloseRequested.mock.calls[0][0]
  return {
    result: rendered.result,
    requestWindowClose: () => void closeCallback(),
    requestTrayQuit: () => tauriEventHandlers.get('tray:quit-requested')?.(),
    unmount: rendered.unmount
  }
}

describe('useAppClose agent config write flush', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    runtimeMock.isTauri = true
    _resetAcpTransportForTests(null)
    _resetDefiniteSpawnRejectionsForTesting()
    _resetAcpAuthForTesting()
    _resetCoalesceForTesting()
    _resetEphemeralSessionIdsForTesting()
    _resetHistorySeqWatermarksForTesting()
    _resetInFlightHistoryOpensForTesting()
    _resetInFlightPreparedForTesting()
    _resetLiveSwitchSourcesForTesting()
    _resetSessionIndexLoadGenerationForTesting()
    useAcpStore.setState(FRESH)
    useProjectStore.setState({ projects: [], activeProjectId: '' })
    rememberedAuthMethods.clear()
    tauriEventHandlers.clear()

    disk = []
    pendingWrites = []
    writeLog = []
    dirtyCountRef.current = 0
    persistenceMock.read.mockReset()
    persistenceMock.write.mockReset()
    persistenceMock.writeDebounced.mockReset()
    persistenceMock.delete.mockReset()
    persistenceMock.flushPendingWrites.mockReset()
    persistenceMock.watchShared.mockReset()
    windowApiMock.onCloseRequested.mockReset()
    windowApiMock.onCloseRequested.mockImplementation(() => () => {})
    windowApiMock.respondToClose.mockReset()
    windowMock.show.mockReset().mockResolvedValue(undefined)
    windowMock.unminimize.mockReset().mockResolvedValue(undefined)
    windowMock.setFocus.mockReset().mockResolvedValue(undefined)
    dockSetup()
  })

  function dockSetup(): void {
    flushEditorPersistence.mockReset().mockResolvedValue(undefined)
    unmountCanvases.mockReset().mockResolvedValue(true)
    cancelAllAutoSaves.mockReset()
    saveAllDirty.mockReset().mockImplementation(async () => {
      dirtyCountRef.current = 0
    })
    toastError.mockReset()
    saveTerminalLayoutMock.mockReset().mockResolvedValue(undefined)
    mockListCatalog.mockReset().mockResolvedValue({ success: false, error: 'catalog unavailable' })
    persistenceMock.read.mockImplementation(async (key: string) => {
      if (key === PersistenceKeys.acpAgents) return { success: true, data: cloneList(disk) }
      return { success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' }
    })
    persistenceMock.readStamped.mockImplementation(async (key: string) => {
      if (key === PersistenceKeys.acpAgents) {
        return {
          success: true,
          data: { value: cloneList(disk), revision: 1, clientInstanceId: null }
        }
      }
      return { success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' }
    })
    persistenceMock.writeDebounced.mockResolvedValue({ success: true })
    persistenceMock.delete.mockResolvedValue({ success: true })
    persistenceMock.flushPendingWrites.mockResolvedValue({ success: true })
    persistenceMock.watchShared.mockReturnValue(() => {})
    installManualWrites()
  }

  afterEach(async () => {
    vi.useRealTimers()
    cleanup()
    await settleAllPending()
  })

  it('waits for a current delayed config save before destroying the window', async () => {
    const original = config('a', 'Original')
    useAcpStore.setState({ agentConfigs: [cloneConfig(original)] })
    const save = saveConfig(config('a', 'Saved'))
    expect(pendingWrites).toHaveLength(1)

    const app = await mountApp()
    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await save
    expect(windowApiMock.respondToClose).toHaveBeenCalledTimes(1)
  })

  it('waits for queued save/delete entries and only destroys after all writes settle', async () => {
    const a = config('a', 'A')
    const b = config('b', 'B')
    const c = config('c', 'C')
    useAcpStore.setState({ agentConfigs: [cloneConfig(a), cloneConfig(b)] })
    const save = saveConfig(c)
    const remove = deleteConfig('b')
    expect(pendingWrites).toHaveLength(1)
    expect(writeLog[0].value).toEqual([a, b, c])

    const app = await mountApp()
    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    expect(pendingWrites).toHaveLength(2)
    expect(writeLog[1].value).toEqual([a, c])
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[1].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await save
    await remove
    expect(useAcpStore.getState().agentConfigs).toEqual([a, c])
    expect(disk).toEqual([a, c])
  })

  it('waits for a pending migration writeback and a queued save before destroying', async () => {
    const legacy: StoredAgentConfig = {
      id: 'custom-legacy',
      configId: 'custom-legacy',
      name: 'Legacy',
      command: 'cmdc',
      args: ['acp'],
      env: {}
    }
    const other = config('other', 'Other')
    const added = config('added', 'Added')
    disk = [cloneConfig(legacy), cloneConfig(other)]
    const load = trackOperation(useAcpStore.getState().loadAgentConfigs())
    await documentEventLoop()
    expect(pendingWrites).toHaveLength(1)
    const save = saveConfig(added)

    const app = await mountApp()
    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    expect(pendingWrites).toHaveLength(2)
    expect(writeLog[1].value).toEqual([{ ...other, allowTerminal: false, icon: undefined }, added])
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[1].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await load
    await save
  })

  it('catches a config save queued while another close flush is still in flight', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    let resolveFlush!: (result: { success: true }) => void
    persistenceMock.flushPendingWrites.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFlush = resolve
        })
    )

    const app = await mountApp()
    await act(async () => {
      app.requestWindowClose()
    })
    await waitFor(() => expect(persistenceMock.flushPendingWrites).toHaveBeenCalled())
    const save = saveConfig(config('late', 'Late'))
    expect(pendingWrites).toHaveLength(1)

    await act(async () => {
      resolveFlush({ success: true })
      await flush()
    })
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await save
    expect(disk.map((entry) => entry.id)).toEqual(['base', 'late'])
  })

  it('cancels close when a config save enqueued during another close flush fails', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    let resolveFlush!: (result: { success: true }) => void
    persistenceMock.flushPendingWrites.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFlush = resolve
        })
    )

    const app = await mountApp()
    await act(async () => {
      app.requestWindowClose()
    })
    await waitFor(() => expect(persistenceMock.flushPendingWrites).toHaveBeenCalled())
    const save = saveConfig(config('late-fail', 'Late Fail'))
    await act(async () => {
      pendingWrites[0].fail('disk full')
      await flush()
    })
    await expect(save).rejects.toThrow('disk full')

    await act(async () => {
      resolveFlush({ success: true })
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel'))
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowMock.show).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(
      expect.stringMatching(
        /Agent configuration changes could not be saved.*previous configuration was restored.*Re-save.*try closing again/i
      )
    )
  })

  it('dedupes duplicate window/tray close requests while the config flush wait is in progress', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    const save = saveConfig(config('next', 'Next'))
    const app = await mountApp()

    await act(async () => {
      app.requestWindowClose()
      app.requestWindowClose()
      app.requestTrayQuit()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await save
    expect(windowApiMock.respondToClose).toHaveBeenCalledTimes(1)
  })

  it('cancels close, reveals the window and shows a retryable error when a config write fails, then allows retry', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    const save = saveConfig(config('failed', 'Failed'))
    const app = await mountApp()

    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[0].fail('disk full')
      await flush()
    })
    await expect(save).rejects.toThrow('disk full')
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel'))
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowMock.show).toHaveBeenCalled()
    expect(windowMock.unminimize).toHaveBeenCalled()
    expect(windowMock.setFocus).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(
      expect.stringMatching(
        /Agent configuration changes could not be saved.*previous configuration was restored.*Re-save.*try closing again/i
      )
    )

    await documentEventLoop(30)
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
  })

  it('times out a hung config write, cancels without a late destroy, unlocks retry, and uses the same tray path', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    const save = saveConfig(config('hung', 'Hung'))
    const app = await mountApp()

    vi.useFakeTimers()
    await act(async () => {
      app.requestTrayQuit()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOSE_WRITE_TIMEOUT_MS - 1)
    })
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(windowApiMock.respondToClose).toHaveBeenCalledWith('cancel')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowMock.show).toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith(
      expect.stringMatching(
        /Agent configuration changes took too long to save.*still open.*try closing again/i
      )
    )

    await act(async () => {
      pendingWrites[0].succeed()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    await save

    vi.useRealTimers()
    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
  })

  it('still waits for pending config writes when another close flush throws synchronously', async () => {
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    const save = saveConfig(config('pending', 'Pending'))
    persistenceMock.flushPendingWrites.mockImplementationOnce(() => {
      throw new Error('synchronous flush failure')
    })
    const app = await mountApp()

    await act(async () => {
      app.requestWindowClose()
    })
    await documentEventLoop()
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await save
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('cancel')
  })

  it('keeps the dirty editor Save All close flow and waits for its config write before destroy', async () => {
    dirtyCountRef.current = 1
    const base = config('base', 'Base')
    useAcpStore.setState({ agentConfigs: [cloneConfig(base)] })
    const save = saveConfig(config('picked', 'Picked'))
    const app = await mountApp()

    await act(async () => {
      app.requestWindowClose()
    })
    await waitFor(() => expect(app.result.current.isAppCloseDialogOpen).toBe(true))
    let closePromise!: Promise<void>
    await act(async () => {
      closePromise = app.result.current.handleSaveAllAndClose()
      await flush()
    })
    expect(saveAllDirty).toHaveBeenCalledOnce()
    expect(flushEditorPersistence).toHaveBeenCalledWith(undefined)
    expect(windowApiMock.respondToClose).not.toHaveBeenCalledWith('close')

    await act(async () => {
      pendingWrites[0].succeed()
      await flush()
    })
    await waitFor(() => expect(windowApiMock.respondToClose).toHaveBeenCalledWith('close'))
    await closePromise
    await save
  })
})
