import { beforeEach, describe, expect, it, vi } from 'vitest'

const { toastError, toastWarning } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastWarning: vi.fn()
}))

vi.mock('sonner', () => ({
  toast: { error: toastError, warning: toastWarning }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn()
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    // Read-through the module-level cache so tests can seed payloads via
    // setCachedSessionPayload (preferred over per-test mockResolvedValue).
    loadSessionPayload: vi.fn(async (id: string) => actual.getCachedSessionPayload(id) ?? null),
    // Tail-first: the store calls `loadSessionPayloadTail` first, then falls
    // back to `loadSessionPayload`. Mock both to the same cache-backed fn so
    // per-test `mockResolvedValueOnce` on `loadSessionPayload` still fires
    // (the tail mock returns null when no cache is seeded → fallback runs).
    // The CAP-7 chain walk uses the (cache-backed) full loader for hop
    // resolution — the tail mock's null never blocks it.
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

// Spies for the switch-back reopen branch (addAgentChatTab +
// setTabFocusedSessionId). `getTabFocusedSessionId` returns null so
// switchProject falls back to `activeSessionId` (matching the real behavior
// when no tab focus is set). `workspaceStateRef` is the fake surface for the
// corpse-tab prune (loadSessionIndex) + failed-launch tab remap
// (retryFailedLaunch): seed `.root` with pane trees and observe the spies.
const { addAgentChatTabSpy, setTabFocusedSessionIdSpy, workspaceStateRef } = vi.hoisted(() => ({
  addAgentChatTabSpy: vi.fn(),
  setTabFocusedSessionIdSpy: vi.fn(),
  workspaceStateRef: {
    current: {
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      removeTab: vi.fn(),
      remapAgentChatSession: vi.fn()
    }
  }
}))

vi.mock('@/stores/workspace-store', () => {
  // Local mirrors of the real pane helpers (importing the real module would
  // drag terminal-store/router side effects into this suite).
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
    getAllTreeRoots: (state: {
      root: PaneNodeLike
      parkedTrees?: Record<string, { root: PaneNodeLike }>
    }) => [state.root, ...Object.values(state.parkedTrees ?? {}).map((tree) => tree.root)],
    findPaneContainingTab,
    agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
    useWorkspaceStore: {
      getState: () => ({
        addAgentChatTab: addAgentChatTabSpy,
        removeTab: workspaceStateRef.current.removeTab,
        remapAgentChatSession: workspaceStateRef.current.remapAgentChatSession,
        root: workspaceStateRef.current.root,
        parkedTrees: {}
      })
    }
  }
})

vi.mock('@/lib/web-tab-session', () => ({
  setTabFocusedSessionId: setTabFocusedSessionIdSpy,
  getTabFocusedSessionId: vi.fn(() => null)
}))

// Mock persistenceApi so composer-selection persistence calls are observable
// in tests without hitting the Tauri plugin-store transport. Preserve other
// `@/lib/api` exports via importActual so transitive imports still resolve.
const { mockPersistenceApi, mockListCatalog } = vi.hoisted(() => ({
  mockPersistenceApi: {
    // Defaults reproduce the implementation leak the single-file suite relied
    // on; tests override per-test via mockResolvedValue(Once) as before.
    read: vi.fn(async () => ({ success: false })),
    write: vi.fn(),
    writeDebounced: vi.fn(async () => ({ success: true })),
    // Story 3 (spec-in-chat-agent-switch): the switch clears the old
    // session's composer draft via persistenceApi.delete.
    delete: vi.fn(async () => ({ success: true }))
  },
  mockListCatalog: vi.fn()
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: mockPersistenceApi,
    acpCatalogApi: { ...actual.acpCatalogApi, listCatalog: mockListCatalog }
  }
})

import { invoke } from '@tauri-apps/api/core'
import type { ContentBlock } from '@/lib/acp-api'
import {
  _clearPayloadCacheForTesting,
  loadSessionIndex,
  queueSessionPayloadDelete,
  setCachedSessionPayload
} from '@/lib/acp-history-persistence'
import { _resetAcpTransportForTests, AcpTransportError } from '@/lib/acp-transport'
import { ACP_STREAM_INTERRUPT_MESSAGE } from '@/lib/agents/acp-spawn-errors'
import { logFrontendError } from '@/lib/log-api'
import { setRouterNavigate } from '@/lib/router-navigate'
import {
  _resetAcpAuthForTesting,
  _resetDroppedLaunchPlaceholdersForTesting,
  _resetInFlightPreparedForTesting,
  _resetSessionIndexLoadGenerationForTesting,
  noteDroppedLaunchPlaceholders,
  takeAllDroppedLaunchPlaceholders,
  useAcpStore
} from '@/stores/acp-store'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { FRESH, seedSession } from './testkit'

describe('failed session lifecycle (story 5)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(invoke as ReturnType<typeof vi.fn>).mockReset()
    _resetAcpTransportForTests(null)
    _resetAcpAuthForTesting()
    _resetInFlightPreparedForTesting()
    _resetSessionIndexLoadGenerationForTesting()
    _resetDroppedLaunchPlaceholdersForTesting()
    _clearPayloadCacheForTesting()
    useProjectStore.setState({ activeProjectId: '' })
    useAcpStore.setState(FRESH)
    workspaceStateRef.current = {
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      removeTab: vi.fn(),
      remapAgentChatSession: vi.fn()
    }
  })

  /** Seed a config + placeholder and fail the launch with `err`. */
  async function seedFailedLaunch(err: unknown): Promise<string> {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      initialUserBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(err)
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1'
      })
    ).rejects.toBeTruthy()
    return placeholderId
  }

  it('LAUNCH_FAIL: a failed launch stays open as an error session with an in-memory index entry', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    const state = useAcpStore.getState()
    const session = state.sessions[placeholderId]
    // The placeholder is NOT torn down: it becomes an error session the user
    // can retry, with the launch config recorded for the retry.
    expect(session.status).toBe('error')
    expect(session.launchConfigId).toBe('cfg-1')
    // The launch path now classifies setup failures (acp-spawn-errors):
    // a plain non-definite spawn rejection surfaces under the transport
    // label (constant upstream). The raw cause stays in the browser logs.
    expect(session.lastError).toContain(ACP_STREAM_INTERRUPT_MESSAGE)
    expect(state.launchingSessionIds[placeholderId]).toBeUndefined()
    // The sidebar projection gains a 'error'-status row instead of showing
    // "No chats yet" while the failed tab is open.
    const entry = state.sessionIndex.find((e) => e.id === placeholderId)
    expect(entry).toBeDefined()
    expect(entry?.status).toBe('error')
    expect(entry?.title).toBe('hello agent')
  })

  it('LAUNCH_FAIL: agent_auth_required classifies to actionable sign-in text', async () => {
    const placeholderId = await seedFailedLaunch(
      new AcpTransportError('agent_auth_required', 'create_session rejected: not authenticated')
    )
    const session = useAcpStore.getState().sessions[placeholderId]
    expect(session.status).toBe('error')
    expect(session.lastError).toContain('Authentication required')
    expect(session.lastError).toContain('create_session rejected: not authenticated')
  })

  it('LAUNCH_FAIL: the legacy ACP_AUTH_REQUIRED message prefix also classifies as auth', async () => {
    const placeholderId = await seedFailedLaunch(
      new Error('ACP_AUTH_REQUIRED: run `gemini auth login` first')
    )
    const session = useAcpStore.getState().sessions[placeholderId]
    expect(session.lastError).toContain('Authentication required')
    expect(session.lastError).toContain('gemini auth login')
  })

  it('RETRY_SUCCESS: retry re-runs prepare, replaces the placeholder and drops the failed entry', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    expect(useAcpStore.getState().sessionIndex.some((e) => e.id === placeholderId)).toBe(true)
    // The placeholder's chat tab is still open, so the adopt remap fires.
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: `chat-${placeholderId}`,
      tabs: [{ type: 'agent-chat', id: `chat-${placeholderId}`, sessionId: placeholderId }]
    }

    // Second launch attempt succeeds: spawn + session/new + the re-sent turn.
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-retry' }
      if (command === 'acp_send_prompt') return 'end_turn'
      throw new Error(`unexpected invoke command: ${command}`)
    })
    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    const state = useAcpStore.getState()
    // The real session replaced the placeholder (same tab, remapped id).
    expect(state.sessions[placeholderId]).toBeUndefined()
    expect(state.sessions['sess-retry']).toBeDefined()
    expect(state.sessions['sess-retry'].status).toBe('active')
    // The failed index entry is gone; the new session takes over the transcript.
    expect(state.sessionIndex.some((e) => e.id === placeholderId)).toBe(false)
    expect(state.messages[placeholderId]).toBeUndefined()
    expect(state.messages['sess-retry'].some((m) => m.role === 'user')).toBe(true)
    // The workspace tab was remapped onto the real session id.
    expect(workspaceStateRef.current.remapAgentChatSession).toHaveBeenCalledWith(
      placeholderId,
      'sess-retry'
    )
  })

  it('RETRY_SUCCESS keeps the bot permission policy and applies its mapped ACP mode', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '/bots/arch',
      projectId: '',
      botSlug: 'arch',
      botHome: true,
      botPermissionBias: 'full-access',
      initialUserBlocks: [{ type: 'text', text: 'hello bot' }]
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('connection refused by agent')
    )
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/bots/arch',
        projectId: '',
        botSlug: 'arch',
        botHome: true,
        botPermissionBias: 'full-access'
      })
    ).rejects.toBeTruthy()

    const modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'yolo', name: 'YOLO' }
      ]
    }
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === 'acp_spawn_agent')
          return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
        if (command === 'acp_new_session') return { sessionId: 'sess-retry-bot', modes }
        if (command === 'acp_set_mode') {
          expect(args).toMatchObject({
            agentId: 'agent-retry',
            sessionId: 'sess-retry-bot',
            modeId: 'yolo'
          })
          return undefined
        }
        if (command === 'acp_send_prompt') return 'end_turn'
        throw new Error(`unexpected invoke command: ${command}`)
      }
    )

    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    expect(useAcpStore.getState().sessions['sess-retry-bot'].modes?.currentModeId).toBe('yolo')
    expect(
      (invoke as ReturnType<typeof vi.fn>).mock.calls.some(([c]) => c === 'acp_set_mode')
    ).toBe(true)
  })

  it('RETRY_SUCCESS with the tab closed mid-retry: no uninvited new tab is created', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    // The user closed the chat tab while the retry was running: the adopt
    // guard must NOT fall through to remapAgentChatSession's no-pane fallback
    // (which would ADD a new tab the user never asked for).
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      tabs: [],
      activeTabId: null
    }
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-retry-closed' }
      if (command === 'acp_send_prompt') return 'end_turn'
      throw new Error(`unexpected invoke command: ${command}`)
    })

    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    // The session still lands active; the remap is requested but the store
    // no-ops for a closed tab (never adds a tab).
    expect(useAcpStore.getState().sessions['sess-retry-closed'].status).toBe('active')
    expect(workspaceStateRef.current.remapAgentChatSession).toHaveBeenCalledWith(
      placeholderId,
      'sess-retry-closed'
    )
    expect(addAgentChatTabSpy).not.toHaveBeenCalled()
  })

  it('RETRY_SUCCESS of a quick chat: the quick view and its route follow the placeholder', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '',
      projectId: '__unassigned__',
      kind: 'quick',
      initialUserBlocks: [{ type: 'text', text: 'hello quick' }]
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('connection refused'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '',
        projectId: '__unassigned__'
      })
    ).rejects.toBeTruthy()
    useQuickChatStore.setState({ view: { mode: 'chat', sessionId: placeholderId } })
    window.location.hash = `#/c/${placeholderId}`
    const navigate = vi.fn()
    setRouterNavigate(navigate)
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-quick-retry' }
      if (command === 'acp_send_prompt') return 'end_turn'
      throw new Error(`unexpected invoke command: ${command}`)
    })

    try {
      await useAcpStore.getState().retryFailedLaunch(placeholderId)
    } finally {
      setRouterNavigate(null)
    }

    expect(useQuickChatStore.getState().view).toEqual({
      mode: 'chat',
      sessionId: 'sess-quick-retry',
      panelKey: placeholderId
    })
    expect(navigate).toHaveBeenCalledWith('/c/sess-quick-retry', { replace: true })
    expect(workspaceStateRef.current.remapAgentChatSession).not.toHaveBeenCalled()
  })

  it('prompt-phase failure: the real session gets the raw error and no launchConfigId', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      initialUserBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-real' }
      if (command === 'acp_send_prompt') throw new Error('turn exploded')
      throw new Error(`unexpected invoke command: ${command}`)
    })
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'hello agent' }]
      })
    ).rejects.toThrow('turn exploded')

    const state = useAcpStore.getState()
    // The placeholder was merged away by startChat's success; the REAL session
    // carries the failure with the pre-existing raw stamping — and must NOT
    // become a retryable failed launch (its retry stays on the
    // retryCrashedSession reopen path so no orphan host session is created).
    expect(state.sessions[placeholderId]).toBeUndefined()
    const real = state.sessions['sess-real']
    expect(real.status).toBe('error')
    expect(real.lastError).toBe('turn exploded')
    expect(real.launchConfigId).toBeUndefined()
  })

  it('gh-821: a rejected first prompt keeps the code and data of its agent error', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      initialUserBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-real' }
      if (command === 'acp_send_prompt') {
        useAcpStore.getState()._onAgentError({
          agentId: 'agent-1',
          sessionId: 'sess-real',
          message: 'Internal error',
          code: -32603,
          data: { reason: 'login' }
        })
        throw new Error('Internal error: login')
      }
      throw new Error(`unexpected invoke command: ${command}`)
    })
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'hello agent' }]
      })
    ).rejects.toThrow('Internal error: login')

    const real = useAcpStore.getState().sessions['sess-real']
    expect(real.status).toBe('error')
    expect(real.lastError).toBe('Internal error: login')
    expect(real.lastErrorCode).toBe(-32603)
    expect(real.lastErrorData).toEqual({ reason: 'login' })
  })

  it('LAUNCH_FAIL: an ENOENT spawn failure carries command-specific guidance', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-npx', name: 'NPX Agent', command: 'npx', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn npx ENOENT'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-npx',
        cwd: '/work',
        projectId: 'p1'
      })
    ).rejects.toThrow()
    expect(useAcpStore.getState().sessions[placeholderId].lastError).toMatch(/Install Node\.js/)
  })

  it('marks the first prompt of a launch as sent here, placed or seeded', () => {
    const placed = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: '/work',
      projectId: 'p1',
      initialUserBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    const seeded = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    useAcpStore.getState().seedLaunchUserMessage(seeded, [{ type: 'text', text: 'hello seeded' }])

    const placedMessage = useAcpStore.getState().messages[placed][0]
    const seededMessage = useAcpStore.getState().messages[seeded][0]
    expect([placedMessage.blocks, placedMessage.sentHere]).toEqual([
      [{ type: 'text', text: 'hello agent' }],
      true
    ])
    expect([seededMessage.blocks, seededMessage.sentHere]).toEqual([
      [{ type: 'text', text: 'hello seeded' }],
      true
    ])
  })

  it('deleting an open failed session also closes its workspace tab', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    await useAcpStore.getState().deleteHistorySession(placeholderId)
    expect(workspaceStateRef.current.removeTab).toHaveBeenCalledWith(`chat-${placeholderId}`)
    expect(useAcpStore.getState().sessionIndex.some((e) => e.id === placeholderId)).toBe(false)
    expect(useAcpStore.getState().sessions[placeholderId]?.status).toBe('closed')
  })

  it('RETRY_CANCELLED: deleting the failed chat mid-retry tears down the late session instead of merging/sending', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    expect(useAcpStore.getState().sessionIndex.some((e) => e.id === placeholderId)).toBe(true)

    // Gate session/new so the retry parks inside startChat; the user deletes
    // the failed chat from history while the create is still in flight.
    let releaseCreate!: (value: { sessionId: string }) => void
    const createGate = new Promise<{ sessionId: string }>((resolve) => {
      releaseCreate = resolve
    })
    const sentPrompts: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return createGate
      if (command === 'acp_send_prompt') {
        sentPrompts.push(command)
        return 'end_turn'
      }
      if (command === 'acp_close_session') return undefined
      throw new Error(`unexpected invoke command: ${command}`)
    })

    const retry = useAcpStore.getState().retryFailedLaunch(placeholderId)
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('acp_new_session', expect.anything())
    )
    await useAcpStore.getState().deleteHistorySession(placeholderId)
    releaseCreate({ sessionId: 'sess-late' })
    // Cancellation is not a failure: the retry resolves cleanly.
    await expect(retry).resolves.toBeUndefined()

    const state = useAcpStore.getState()
    // The prompt was never sent and the deleted transcript never merged onto
    // the late session.
    expect(sentPrompts).toHaveLength(0)
    expect(state.messages['sess-late']).toBeUndefined()
    // The late session was closed + removed from history, not resurrected as
    // a ghost chat.
    expect(invoke).toHaveBeenCalledWith('acp_close_session', {
      agentId: 'agent-retry',
      sessionId: 'sess-late',
      commandId: expect.any(String)
    })
    expect(state.sessions['sess-late']?.status).toBe('closed')
    expect(state.sessionIndex.some((e) => e.id === 'sess-late')).toBe(false)
    // The deleted chat stays deleted — no failed-row resurrection, no
    // lingering launch flag, no tab remap.
    expect(state.sessionIndex.some((e) => e.id === placeholderId)).toBe(false)
    expect(state.sessions[placeholderId]?.status).toBe('closed')
    expect(state.launchingSessionIds[placeholderId]).toBeUndefined()
    expect(workspaceStateRef.current.remapAgentChatSession).not.toHaveBeenCalled()
    expect(addAgentChatTabSpy).not.toHaveBeenCalled()
    // Boundary log records a cancellation, never a success.
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'acp.retryFailedLaunch.cancelled' })
    )
    expect(logFrontendError).not.toHaveBeenCalledWith(
      expect.objectContaining({ source: 'acp.retryFailedLaunch.success' })
    )
  })

  it('RETRY_CANCELLED: a create failure after mid-retry deletion does not resurrect the deleted chat', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    let rejectCreate!: (err: unknown) => void
    const createGate = new Promise<never>((_, reject) => {
      rejectCreate = reject
    })
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return createGate
      throw new Error(`unexpected invoke command: ${command}`)
    })

    const retry = useAcpStore.getState().retryFailedLaunch(placeholderId)
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('acp_new_session', expect.anything())
    )
    await useAcpStore.getState().deleteHistorySession(placeholderId)
    rejectCreate(new Error('spawn exploded again'))
    // Cancellation is not a failure: the retry resolves cleanly.
    await expect(retry).resolves.toBeUndefined()

    const state = useAcpStore.getState()
    // The deleted chat is NOT resurrected as a failed index entry: the user
    // discarded it, so the retry outcome lands only in the boundary log.
    expect(state.sessionIndex.some((e) => e.id === placeholderId)).toBe(false)
    expect(state.sessions[placeholderId]?.status).toBe('closed')
    expect(state.launchingSessionIds[placeholderId]).toBeUndefined()
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'acp.retryFailedLaunch.cancelled' })
    )
  })

  it('RETRY_FAIL_AUTH: a failing retry lands back in error and re-surfaces the actionable banner', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new AcpTransportError('agent_auth_required', 'sign-in required for this agent')
    )
    await expect(useAcpStore.getState().retryFailedLaunch(placeholderId)).rejects.toBeTruthy()

    const session = useAcpStore.getState().sessions[placeholderId]
    expect(session.status).toBe('error')
    expect(session.launchConfigId).toBe('cfg-1')
    expect(session.lastError).toContain('Authentication required')
    expect(session.lastError).toContain('sign-in required for this agent')
    // The placeholder keeps its id + transcript, and the index row persists.
    expect(useAcpStore.getState().sessionIndex.find((e) => e.id === placeholderId)?.status).toBe(
      'error'
    )
  })

  it('RETRY_SUCCESS: the re-sent first prompt goes ahead of a send queued on the failed chat', async () => {
    const placeholderId = await seedFailedLaunch(new Error('connection refused by agent'))
    await useAcpStore.getState().sendPrompt(placeholderId, 'are you there?')

    const sentTexts: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (command: string, args?: { text?: string }) => {
        if (command === 'acp_spawn_agent')
          return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
        if (command === 'acp_new_session') return { sessionId: 'sess-retry' }
        if (command === 'acp_send_prompt') {
          sentTexts.push(args?.text ?? '')
          return 'end_turn'
        }
        throw new Error(`unexpected invoke command: ${command}`)
      }
    )
    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    expect(sentTexts).toEqual(['hello agent'])
    expect(useAcpStore.getState().promptQueues['sess-retry']?.map((q) => q.blocks)).toEqual([
      [{ type: 'text', text: 'are you there?' }]
    ])
  })

  it('RETRY_NO_USER_MSG: a launch without a first prompt retries without re-sending', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1'
      })
    ).rejects.toBeTruthy()
    expect(useAcpStore.getState().sessions[placeholderId].status).toBe('error')

    const sent: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-empty-retry' }
      if (command === 'acp_send_prompt') {
        sent.push(command)
        return 'end_turn'
      }
      throw new Error(`unexpected invoke command: ${command}`)
    })
    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    expect(useAcpStore.getState().sessions['sess-empty-retry']).toBeDefined()
    // No user message existed, so no turn was re-sent.
    expect(sent).toHaveLength(0)
    expect(useAcpStore.getState().sessionIndex.some((e) => e.id === placeholderId)).toBe(false)
  })

  it('gh-1741: retrying an unpainted launch re-sends its first turn ahead of queued follow-ups', async () => {
    // A GitHub hand-off (Fix CI / Resolve comments) launches with no
    // optimistic first message: its first turn exists only as initialBlocks.
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    await useAcpStore.getState().sendPrompt(placeholderId, 'also check the lint job')
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'fix the failing CI checks' }]
      })
    ).rejects.toBeTruthy()

    const sentTexts: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (command: string, args?: { text?: string }) => {
        if (command === 'acp_spawn_agent')
          return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
        if (command === 'acp_new_session') return { sessionId: 'sess-handoff-retry' }
        if (command === 'acp_send_prompt') {
          sentTexts.push(args?.text ?? '')
          return 'end_turn'
        }
        throw new Error(`unexpected invoke command: ${command}`)
      }
    )
    await useAcpStore.getState().retryFailedLaunch(placeholderId)

    const state = useAcpStore.getState()
    expect(sentTexts).toEqual(['fix the failing CI checks'])
    expect(
      state.messages['sess-handoff-retry'].filter((m) => m.role === 'user').map((m) => m.blocks)
    ).toEqual([[{ type: 'text', text: 'fix the failing CI checks' }]])
    expect(state.promptQueues['sess-handoff-retry']?.map((q) => q.blocks)).toEqual([
      [{ type: 'text', text: 'also check the lint job' }]
    ])
  })

  it('gh-1741: deleting a failed hand-off launch drops its saved first turn', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'fix the failing CI checks' }]
      })
    ).rejects.toBeTruthy()
    expect(useAcpStore.getState().sessions[placeholderId]?.launchFirstTurnBlocks).toEqual([
      { type: 'text', text: 'fix the failing CI checks' }
    ])

    await useAcpStore.getState().deleteHistorySession(placeholderId)

    expect(useAcpStore.getState().sessions[placeholderId]?.launchFirstTurnBlocks).toBeNull()
  })

  it('gh-1741: a retry started while the chat deletion is pending sends nothing; a failed delete allows retry again', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'fix the failing CI checks' }]
      })
    ).rejects.toBeTruthy()

    const commands: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      commands.push(command)
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-after-failed-delete' }
      if (command === 'acp_send_prompt') return 'end_turn'
      throw new Error(`unexpected invoke command: ${command}`)
    })
    let failDelete: (error: Error) => void = () => {}
    vi.mocked(queueSessionPayloadDelete).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failDelete = reject
        })
    )

    const deletion = useAcpStore.getState().deleteHistorySession(placeholderId)
    await useAcpStore.getState().retryFailedLaunch(placeholderId)
    expect(commands).toEqual([])
    expect(useAcpStore.getState().sessions[placeholderId]?.status).toBe('error')

    failDelete(new Error('disk full'))
    await deletion
    await useAcpStore.getState().retryFailedLaunch(placeholderId)
    expect(commands).toContain('acp_send_prompt')
  })

  it('gh-1741: overlapping deletes keep the retry guard until the last one settles', async () => {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
    const placeholderId = useAcpStore
      .getState()
      .createLaunchPlaceholder({ configId: 'cfg-1', cwd: '/work', projectId: 'p1' })
    ;(invoke as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialBlocks: [{ type: 'text', text: 'fix the failing CI checks' }]
      })
    ).rejects.toBeTruthy()

    const commands: string[] = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
      commands.push(command)
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-retry', capabilities: {}, authMethods: [] }
      if (command === 'acp_new_session') return { sessionId: 'sess-after-overlap' }
      if (command === 'acp_send_prompt') return 'end_turn'
      throw new Error(`unexpected invoke command: ${command}`)
    })
    let failFirst: (error: Error) => void = () => {}
    let failSecond: (error: Error) => void = () => {}
    vi.mocked(queueSessionPayloadDelete)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            failFirst = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            failSecond = reject
          })
      )

    const first = useAcpStore.getState().deleteHistorySession(placeholderId)
    const second = useAcpStore.getState().deleteHistorySession(placeholderId)
    failFirst(new Error('disk full'))
    await first
    await useAcpStore.getState().retryFailedLaunch(placeholderId)
    expect(commands).toEqual([])

    failSecond(new Error('disk full'))
    await second
    await useAcpStore.getState().retryFailedLaunch(placeholderId)
    expect(commands).toContain('acp_send_prompt')
  })

  it('retryFailedLaunch rejects when no failed launch is recorded for the session', async () => {
    seedSession('s1', 'agent-1', false)
    await expect(useAcpStore.getState().retryFailedLaunch('s1')).rejects.toThrow(
      'no failed launch recorded'
    )
  })

  it('RELOAD_PRUNE: loadSessionIndex drops restored tabs matching neither live sessions nor the index', async () => {
    // A live session (failed launch still in memory) keeps its tab; a corpse
    // tab whose session is neither live nor indexed is closed.
    seedSession('s-live', 'agent-1', false)
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: 'chat-s-live',
      tabs: [
        { type: 'agent-chat', id: 'chat-s-live', sessionId: 's-live' },
        { type: 'agent-chat', id: 'chat-s-corpse', sessionId: 's-corpse' },
        { type: 'agent-chat', id: 'chat-s-indexed', sessionId: 's-indexed' }
      ]
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      {
        id: 's-indexed',
        agentId: 'agent-1',
        title: 'Persisted chat',
        cwd: '/work',
        projectId: 'p1',
        createdAt: 1,
        lastActivityAt: 2,
        messageCount: 1,
        status: 'closed'
      }
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(workspaceStateRef.current.removeTab).toHaveBeenCalledTimes(1)
    expect(workspaceStateRef.current.removeTab).toHaveBeenCalledWith('chat-s-corpse')
  })

  it('RELOAD_PRUNE: never judges ownership — an indexed chat of another project keeps its tab', async () => {
    useProjectStore.setState({
      activeProjectId: 'p1',
      projects: [
        { id: 'p1', name: 'p1', color: 'blue' },
        { id: 'p2', name: 'p2', color: 'blue' }
      ]
    })
    useAgentChatLifetimeStore.setState({ retainedByProject: {} })
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: 'chat-s-other',
      tabs: [{ type: 'agent-chat', id: 'chat-s-other', sessionId: 's-other' }]
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      {
        id: 's-other',
        agentId: 'agent-1',
        title: 's-other',
        cwd: '/work',
        projectId: 'p2',
        createdAt: 1,
        lastActivityAt: 2,
        messageCount: 1,
        status: 'closed'
      }
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(workspaceStateRef.current.removeTab).not.toHaveBeenCalled()
    expect(useAgentChatLifetimeStore.getState().retainedByProject).toEqual({})
  })

  it('RELOAD_PRUNE: a failed index load preserves every tab', async () => {
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: [{ type: 'agent-chat', id: 'chat-s-corpse', sessionId: 's-corpse' }]
    }
    vi.mocked(loadSessionIndex).mockRejectedValueOnce(new Error('disk gone'))

    await expect(useAcpStore.getState().loadSessionIndex()).rejects.toThrow('disk gone')
    expect(workspaceStateRef.current.removeTab).not.toHaveBeenCalled()
  })

  it('RELOAD_RECOVER: a dropped launch placeholder opens the only active persisted session', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      {
        id: 's-live',
        agentId: 'agent-1',
        title: 'Live chat',
        cwd: '/work',
        projectId: 'p1',
        createdAt: 1,
        lastActivityAt: 5,
        messageCount: 2,
        status: 'active'
      },
      {
        id: 's-old',
        agentId: 'agent-1',
        title: 'Closed chat',
        cwd: '/work',
        projectId: 'p1',
        createdAt: 1,
        lastActivityAt: 9,
        messageCount: 1,
        status: 'closed'
      }
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).toHaveBeenCalledTimes(1)
    expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-live')
    expect(addAgentChatTabSpy).not.toHaveBeenCalledWith('launch-abc')
  })

  function persisted(id: string, projectId: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      agentId: 'agent-1',
      title: id,
      cwd: '/work',
      projectId,
      createdAt: 1,
      lastActivityAt: 5,
      messageCount: 1,
      status: 'active' as const,
      ...extra
    }
  }

  it('RELOAD_RECOVER: an index row with turnActive wins among several active chats', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-idle', 'p1', { lastActivityAt: 50 }),
      persisted('s-turn', 'p1', { turnActive: true, lastActivityAt: 10 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).toHaveBeenCalledTimes(1)
    expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-turn')
  })

  it('RELOAD_RECOVER: several active chats with no live turn are left closed', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-a', 'p1', { lastActivityAt: 2 }),
      persisted('s-b', 'p1', { lastActivityAt: 9 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).not.toHaveBeenCalled()
  })

  it('RELOAD_RECOVER: derives turnActive from the payload when the index omits it', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    setCachedSessionPayload(
      's-live',
      {
        metadata: persisted('s-live', 'p1', { turnActive: true }),
        messages: [
          {
            id: 'm1',
            role: 'user',
            blocks: [{ type: 'text', text: 'hello' }],
            streaming: false,
            timestamp: 0,
            seq: 1
          }
        ]
      },
      { hostConfirmed: true }
    )
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-idle', 'p1', { lastActivityAt: 40 }),
      persisted('s-live', 'p1', { lastActivityAt: 4 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).toHaveBeenCalledTimes(1)
    expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-live')
  })

  it('RELOAD_RECOVER: a payload reporting status:error does not win the live-turn slot', async () => {
    // spec-acp-dead-turn-recovery: the payload-derivation shares the reopen
    // liveness rule — `status:'error'` + trailing user bubble is a DEAD
    // turn. A stale index row kept 'active' locally (merge prefers the
    // newer lastActivityAt) while the host finalized the payload 'error';
    // stamping it turnActive would outrank the genuinely-live chat.
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    const trailingUser = [
      {
        id: 'm1',
        role: 'user',
        blocks: [{ type: 'text', text: 'still working?' }],
        streaming: false,
        timestamp: 0,
        seq: 1
      }
    ]
    setCachedSessionPayload(
      's-dead',
      {
        metadata: persisted('s-dead', 'p1', { status: 'error' }),
        messages: trailingUser
      },
      { hostConfirmed: true }
    )
    setCachedSessionPayload(
      's-live',
      {
        metadata: persisted('s-live', 'p1', { status: 'active' }),
        messages: trailingUser
      },
      { hostConfirmed: true }
    )
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-dead', 'p1', { lastActivityAt: 40 }),
      persisted('s-live', 'p1', { lastActivityAt: 4 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).toHaveBeenCalledTimes(1)
    expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-live')
  })

  it('RELOAD_RECOVER: a single error-payload candidate is never stamped turnActive', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    setCachedSessionPayload(
      's-dead',
      {
        metadata: persisted('s-dead', 'p1', { status: 'error' }),
        messages: [
          {
            id: 'm1',
            role: 'user',
            blocks: [{ type: 'text', text: 'still working?' }],
            streaming: false,
            timestamp: 0,
            seq: 1
          }
        ]
      },
      { hostConfirmed: true }
    )
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-dead', 'p1', { lastActivityAt: 40 }),
      persisted('s-idle', 'p1', { lastActivityAt: 4 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    // Two 'active' index rows, neither provably live → the ambiguous case
    // stays closed per the selector contract.
    expect(addAgentChatTabSpy).not.toHaveBeenCalled()
  })

  it('RELOAD_RECOVER: placeholders noted after the index load still reopen the chat', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([persisted('s-live', 'p1')])

    await useAcpStore.getState().loadSessionIndex()
    expect(addAgentChatTabSpy).not.toHaveBeenCalled()

    noteDroppedLaunchPlaceholders('p1', ['launch-abc'])
    await vi.waitFor(() => {
      expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-live')
    })
  })

  it('RELOAD_RECOVER: does not open another project’s chat into the active workspace', async () => {
    useProjectStore.setState({ activeProjectId: 'p1' })
    noteDroppedLaunchPlaceholders('p1', ['launch-a'])
    noteDroppedLaunchPlaceholders('p2', ['launch-b'])
    workspaceStateRef.current.root = {
      type: 'leaf',
      id: 'pane-1',
      activeTabId: null,
      tabs: []
    }
    vi.mocked(loadSessionIndex).mockResolvedValueOnce([
      persisted('s-p1', 'p1'),
      persisted('s-p2', 'p2', { lastActivityAt: 99 })
    ])

    await useAcpStore.getState().loadSessionIndex()

    expect(addAgentChatTabSpy).toHaveBeenCalledTimes(1)
    expect(addAgentChatTabSpy).toHaveBeenCalledWith('s-p1')
    expect(addAgentChatTabSpy).not.toHaveBeenCalledWith('s-p2')
    expect(takeAllDroppedLaunchPlaceholders()).toEqual([{ projectId: 'p2', count: 1 }])
  })

  describe('optimistic launch index row', () => {
    function otherEntry(id: string) {
      return {
        id,
        agentId: 'agent-other',
        title: 'Other chat',
        cwd: '/other',
        projectId: 'p2',
        createdAt: 1,
        lastActivityAt: 2,
        messageCount: 1,
        status: 'active' as const
      }
    }

    it('inserts a sessionIndex row at launch start and removes it on discard', () => {
      const other = otherEntry('s-other')
      useAcpStore.setState({ sessionIndex: [other] })
      const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
        configId: 'cfg-1',
        cwd: '/bots/arch',
        projectId: '',
        initialUserBlocks: [{ type: 'text', text: 'abcdefghijklmnopqrstuvwxyz\nsecond line' }],
        botSlug: 'arch',
        botHome: true
      })

      const entry = useAcpStore.getState().sessionIndex[0]
      expect(entry).toMatchObject({
        id: placeholderId,
        agentId: '',
        agentConfigId: 'cfg-1',
        title: 'abcdefghijklmnopqrstuvwx…',
        cwd: '/bots/arch',
        projectId: '',
        messageCount: 1,
        status: 'initializing',
        discovered: false,
        botSlug: 'arch',
        botHome: true,
        botSessionKind: 'chat'
      })
      expect(entry.createdAt).toBe(entry.lastActivityAt)
      expect(useAcpStore.getState().sessionIndex[1]).toEqual(other)

      useAcpStore.getState().discardLaunchPlaceholder(placeholderId)
      expect(useAcpStore.getState().sessionIndex).toEqual([other])
    })

    it('replaces the placeholder row in place with the real session and no duplicate', async () => {
      await useAcpStore
        .getState()
        .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
      const other = otherEntry('s-other')
      useAcpStore.setState({ sessionIndex: [other] })
      const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialUserBlocks: [{ type: 'text', text: 'hello real' }]
      })
      // Simulate a newer row above the placeholder, then finalize: the real
      // row must land at the placeholder's slot (no jump, no duplicate row).
      useAcpStore.setState((s) => ({
        sessionIndex: [otherEntry('s-newer'), ...s.sessionIndex]
      }))
      ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(async (command: string) => {
        if (command === 'acp_spawn_agent')
          return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
        if (command === 'acp_new_session') return { sessionId: 'sess-real' }
        if (command === 'acp_send_prompt') return 'end_turn'
        throw new Error(`unexpected invoke command: ${command}`)
      })

      const realId = await useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1'
      })

      expect(realId).toBe('sess-real')
      const index = useAcpStore.getState().sessionIndex
      expect(index.map((entry) => entry.id)).toEqual(['s-newer', 'sess-real', 's-other'])
      expect(index[1]).toMatchObject({
        id: 'sess-real',
        agentConfigId: 'cfg-1',
        title: 'hello real',
        projectId: 'p1'
      })
      expect(index.some((entry) => entry.id === placeholderId)).toBe(false)
    })
  })

  describe('sends during a launch', () => {
    type SentPrompt = { agentId: string; sessionId: string }
    type SendArgs = SentPrompt & { text?: string; content?: ContentBlock[] }

    async function startGatedLaunch(
      initialText?: string,
      { painted = true }: { painted?: boolean } = {}
    ): Promise<{
      placeholderId: string
      sent: SentPrompt[]
      sentTexts: string[]
      release: () => void
      launch: Promise<unknown>
    }> {
      await useAcpStore
        .getState()
        .saveAgentConfig({ id: 'cfg-1', name: 'Gemini', command: 'gemini', args: [], env: {} })
      const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialUserBlocks:
          initialText && painted ? [{ type: 'text', text: initialText }] : undefined
      })
      let releaseCreate!: (value: { sessionId: string }) => void
      const createGate = new Promise<{ sessionId: string }>((resolve) => {
        releaseCreate = resolve
      })
      const sent: SentPrompt[] = []
      const sentTexts: string[] = []
      ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
        async (command: string, args?: SendArgs) => {
          if (command === 'acp_spawn_agent')
            return { agentId: 'agent-1', capabilities: {}, authMethods: [] }
          if (command === 'acp_new_session') return createGate
          if (command === 'acp_send_prompt' && args) {
            sent.push({ agentId: args.agentId, sessionId: args.sessionId })
            sentTexts.push(args.text ?? (args.content ?? []).map((b) => b.text).join(''))
            return 'end_turn'
          }
          return undefined
        }
      )
      const launch = useAcpStore.getState().finalizeChatLaunch({
        placeholderId,
        configId: 'cfg-1',
        cwd: '/work',
        projectId: 'p1',
        initialText
      })
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith('acp_new_session', expect.anything())
      )
      return {
        placeholderId,
        sent,
        sentTexts,
        release: () => releaseCreate({ sessionId: 'sess-real' }),
        launch
      }
    }

    it('queues a send made before the agent binds and delivers it to the real session', async () => {
      const { placeholderId, sent, release, launch } = await startGatedLaunch()
      await useAcpStore.getState().sendPrompt(placeholderId, 'early message')
      expect(sent).toEqual([])
      expect(useAcpStore.getState().promptQueues[placeholderId]?.map((q) => q.blocks)).toEqual([
        [{ type: 'text', text: 'early message' }]
      ])

      release()
      await launch
      await vi.waitFor(() => expect(sent).toEqual([{ agentId: 'agent-1', sessionId: 'sess-real' }]))
      expect(useAcpStore.getState().promptQueues[placeholderId]).toBeUndefined()
    })

    it('carries a send queued behind the first prompt onto the real session', async () => {
      const { placeholderId, sent, release, launch } = await startGatedLaunch('first message')
      await useAcpStore.getState().sendPrompt(placeholderId, 'second message')

      release()
      await launch
      expect(sent).toEqual([{ agentId: 'agent-1', sessionId: 'sess-real' }])
      expect(useAcpStore.getState().promptQueues['sess-real']?.map((q) => q.blocks)).toEqual([
        [{ type: 'text', text: 'second message' }]
      ])
      expect(useAcpStore.getState().promptQueues[placeholderId]).toBeUndefined()
    })

    it('sends an unpainted launch prompt ahead of a send queued during the launch', async () => {
      // A GitHub hand-off (fix CI, resolve comments) launches without painting
      // its first prompt, so the user can type a follow-up before it is sent.
      const { placeholderId, sentTexts, release, launch } = await startGatedLaunch('fix the CI', {
        painted: false
      })
      await useAcpStore.getState().sendPrompt(placeholderId, 'then update the changelog')

      release()
      await launch
      expect(sentTexts).toEqual(['fix the CI'])
      expect(useAcpStore.getState().promptQueues['sess-real']?.map((q) => q.blocks)).toEqual([
        [{ type: 'text', text: 'then update the changelog' }]
      ])
    })
  })
})

describe('launch permission confirmation gate (P0-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(invoke as ReturnType<typeof vi.fn>).mockReset()
    _resetAcpTransportForTests(null)
    _resetAcpAuthForTesting()
    _resetInFlightPreparedForTesting()
    _resetSessionIndexLoadGenerationForTesting()
    _resetDroppedLaunchPlaceholdersForTesting()
    _clearPayloadCacheForTesting()
    useAcpStore.setState(FRESH)
  })

  const OPENCODE_MODES = {
    currentModeId: 'build',
    availableModes: [
      { id: 'build', name: 'Build' },
      { id: 'plan', name: 'Plan' }
    ]
  }

  async function startLaunch(input: {
    pending?: {
      modelId?: string
      modeId?: string
      permissionTier?: 'ask' | 'accept-edits' | 'full-access'
      configValues: Record<string, string>
    }
    botPermissionBias?: 'full-access' | 'accept-edits' | 'ask'
    modes?: typeof OPENCODE_MODES
    kind?: 'quick'
    onCommand?: (command: string, args: unknown) => Promise<unknown> | unknown
  }) {
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'OpenCode', command: 'opencode', args: [], env: {} })
    const quick = input.kind === 'quick'
    const placeholderId = useAcpStore.getState().createLaunchPlaceholder({
      configId: 'cfg-1',
      cwd: quick ? '' : '/work',
      projectId: quick ? '__unassigned__' : 'p1',
      ...(quick ? { kind: 'quick' as const } : {}),
      ...(input.botPermissionBias ? { botPermissionBias: input.botPermissionBias } : {}),
      initialUserBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    const commands: string[] = []
    vi.mocked(invoke).mockImplementation(async (command: string, args: unknown) => {
      commands.push(command)
      const custom = await input.onCommand?.(command, args)
      if (custom !== undefined) return custom
      if (command === 'acp_spawn_agent')
        return { agentId: 'agent-1', capabilities: {}, authMethods: [], modes: input.modes }
      if (command === 'acp_new_session')
        return { sessionId: 'sess-real', modes: input.modes ?? null }
      if (command === 'acp_send_prompt') return 'end_turn'
      if (command === 'acp_set_mode' || command === 'acp_set_session_full_access') return undefined
      return null
    })
    const launch = useAcpStore.getState().finalizeChatLaunch({
      placeholderId,
      configId: 'cfg-1',
      cwd: quick ? '' : '/work',
      projectId: quick ? '__unassigned__' : 'p1',
      pending: input.pending,
      botPermissionBias: input.botPermissionBias,
      initialBlocks: [{ type: 'text', text: 'hello agent' }]
    })
    return { launch, commands }
  }

  it('blocks the first message when the host rejects the requested permission mode', async () => {
    const { launch, commands } = await startLaunch({
      pending: { modeId: 'plan', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command === 'acp_set_mode') throw new Error('permission mode rejected')
      }
    })
    await expect(launch).rejects.toThrow(/Could not confirm permission mode "plan"/)
    expect(commands).not.toContain('acp_send_prompt')
    const session = useAcpStore.getState().sessions['sess-real']
    expect(session.status).toBe('error')
    expect(session.lastError).toMatch(/Could not confirm permission mode "plan"/)
  })

  it('blocks the first message when full access cannot be confirmed (timeout/reject)', async () => {
    const { launch, commands } = await startLaunch({
      pending: { modeId: '__host_full_access__', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command === 'acp_set_session_full_access') throw new Error('permission timeout')
      }
    })
    await expect(launch).rejects.toThrow(/Could not confirm full access/)
    expect(commands).not.toContain('acp_send_prompt')
    expect(useAcpStore.getState().sessions['sess-real'].status).toBe('error')
  })

  it('blocks the first message when a standard permission tier apply is rejected', async () => {
    const { launch, commands } = await startLaunch({
      pending: { permissionTier: 'accept-edits', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command === 'acp_set_mode') throw new Error('tier rejected')
      }
    })
    await expect(launch).rejects.toThrow(/Could not confirm permission "accept-edits"/)
    expect(commands).not.toContain('acp_send_prompt')
    expect(useAcpStore.getState().sessions['sess-real'].status).toBe('error')
  })

  it('applies a standard permission tier explicitly before the first message', async () => {
    const onCommand = (command: string, args: unknown) => {
      if (command !== 'acp_set_session_full_access') return undefined
      expect(args).toMatchObject({ sessionId: 'sess-real', enabled: true })
      return undefined
    }
    const { launch, commands } = await startLaunch({
      pending: { permissionTier: 'full-access', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand
    })
    await expect(launch).resolves.toBe('sess-real')
    expect(commands).toContain('acp_set_session_full_access')
    expect(commands).toContain('acp_send_prompt')
    const session = useAcpStore.getState().sessions['sess-real']
    expect(session.hostFullAccess).toBe(true)
    expect(session.hostPermissionTier).toBe('full-access')
  })

  it('blocks a bot launch when its permission bias fails to apply', async () => {
    const { launch, commands } = await startLaunch({
      botPermissionBias: 'full-access',
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command === 'acp_set_session_full_access') throw new Error('bias rejected')
      }
    })
    await expect(launch).rejects.toThrow(/Could not confirm the bot's permission \(full-access\)/)
    expect(commands).not.toContain('acp_send_prompt')
  })

  it('blocks the first message when the host reports an unconfirmed/blocked permission state', async () => {
    const { launch, commands } = await startLaunch({
      pending: { modeId: 'plan', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command !== 'acp_set_mode') return undefined
        // The host applied the mode but reports the permission as unconfirmed
        // (for example after a failed downgrade / uncertain restart).
        useAcpStore.getState()._onPermissionState({
          agentId: 'agent-1',
          sessionId: 'sess-real',
          permission: {
            nativeMode: 'plan',
            effectiveTier: 'full-access',
            hostOverride: 'full-access',
            confirmed: false,
            scope: 'session',
            blockedReason: 'permission downgrade to plan could not be confirmed'
          }
        })
        return undefined
      }
    })
    await expect(launch).rejects.toThrow(/permission downgrade to plan could not be confirmed/)
    expect(commands).not.toContain('acp_send_prompt')
  })

  it('sends the first message after full access is explicitly confirmed by the host', async () => {
    const onCommand = (command: string, args: unknown) => {
      if (command !== 'acp_set_session_full_access') return undefined
      expect(args).toMatchObject({ sessionId: 'sess-real', enabled: true })
      useAcpStore.getState()._onPermissionState({
        agentId: 'agent-1',
        sessionId: 'sess-real',
        permission: {
          desiredTier: 'full-access',
          nativeMode: 'build',
          effectiveTier: 'full-access',
          hostOverride: 'full-access',
          confirmed: true,
          scope: 'session'
        }
      })
      return undefined
    }
    const { launch, commands } = await startLaunch({
      pending: { modeId: '__host_full_access__', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand
    })
    await expect(launch).resolves.toBe('sess-real')
    expect(commands).toContain('acp_send_prompt')
    expect(useAcpStore.getState().sessions['sess-real'].hostFullAccess).toBe(true)
  })

  it('rejects a follow-up prompt while the host reports an unconfirmed/blocked permission', async () => {
    seedSession('s-blocked', 'agent-1', false)
    useAcpStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        's-blocked': {
          ...s.sessions['s-blocked'],
          permission: {
            nativeMode: 'bypassPermissions',
            effectiveTier: 'full-access',
            confirmed: false,
            scope: 'session',
            blockedReason: 'permission downgrade to ask was rejected'
          }
        }
      }
    }))
    const invocations: string[] = []
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      invocations.push(command)
      return undefined
    })
    await expect(useAcpStore.getState().sendPrompt('s-blocked', 'hello')).rejects.toThrow(
      /permission downgrade to ask was rejected/
    )
    expect(invocations).not.toContain('acp_send_prompt')
  })

  it('Quick Chat shares the launch permission gate: a rejected permission blocks its first message', async () => {
    const { launch, commands } = await startLaunch({
      kind: 'quick',
      pending: { modeId: '__host_full_access__', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand: (command) => {
        if (command === 'acp_set_session_full_access') throw new Error('quick permission rejected')
      }
    })
    await expect(launch).rejects.toThrow(/Could not confirm full access/)
    expect(commands).not.toContain('acp_send_prompt')
    const session = useAcpStore.getState().sessions['sess-real']
    expect(session.status).toBe('error')
    expect(session.lastError).toMatch(/Could not confirm full access/)
  })

  it('Quick Chat sends after explicit confirmation and keeps its permission isolated per session', async () => {
    seedSession('s-sibling', 'agent-2', false)
    useAcpStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        's-sibling': {
          ...s.sessions['s-sibling'],
          permission: {
            nativeMode: 'bypassPermissions',
            effectiveTier: 'full-access',
            confirmed: false,
            scope: 'session',
            blockedReason: 'sibling downgrade failed'
          }
        }
      }
    }))
    const onCommand = (command: string) => {
      if (command !== 'acp_set_session_full_access') return undefined
      // Confirm only the quick session; a sibling session with a blocked DTO
      // must stay blocked and untouched.
      useAcpStore.getState()._onPermissionState({
        agentId: 'agent-1',
        sessionId: 'sess-real',
        permission: {
          desiredTier: 'full-access',
          nativeMode: 'build',
          effectiveTier: 'full-access',
          hostOverride: 'full-access',
          confirmed: true,
          scope: 'session'
        }
      })
      return undefined
    }
    const { launch, commands } = await startLaunch({
      kind: 'quick',
      pending: { modeId: '__host_full_access__', configValues: {} },
      modes: OPENCODE_MODES,
      onCommand
    })
    await expect(launch).resolves.toBe('sess-real')
    expect(commands).toContain('acp_send_prompt')
    const quick = useAcpStore.getState().sessions['sess-real']
    expect(quick.kind).toBe('quick')
    expect(quick.hostFullAccess).toBe(true)
    expect(quick.hostPermissionTier).toBe('full-access')
    // The sibling session keeps its own blocked permission untouched.
    const sibling = useAcpStore.getState().sessions['s-sibling']
    expect(sibling.permission?.confirmed).toBe(false)
    expect(sibling.permission?.blockedReason).toBe('sibling downgrade failed')
    expect(sibling.hostFullAccess).not.toBe(true)
  })
})
