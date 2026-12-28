import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentReuseKey } from '@/stores/acp-reuse-keys'
import { CodexCliAuthSync } from './CodexCliAuthSync'

const { list, live } = vi.hoisted(() => ({
  list: vi.fn(),
  live: { state: null as unknown }
}))

vi.mock('@/lib/codex-accounts-api', () => ({
  codexAccountsApi: { list }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: { getState: () => live.state },
  plainLastError: (message: string) => ({ message })
}))
vi.mock('@/stores/acp-store/slices/agent', () => ({
  isAnyAgentAuthInFlight: () => false
}))
vi.mock('@/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ projects: [] }) }
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => ({}) },
  agentChatTabId: (sessionId: string) => `chat-${sessionId}`,
  findPaneContainingTab: () => null
}))

const EMPTY_STATE = {
  agents: {},
  agentStatus: {},
  agentConfigs: [],
  configToLiveAgent: {},
  sessions: {},
  prepareChatErrors: {},
  pendingSignIn: {}
}

function liveCodexState() {
  const configId = 'acp-registry:codex-acp'
  return {
    ...EMPTY_STATE,
    agentConfigs: [{ id: configId, name: 'Codex', command: 'codex-acp', args: [], env: {} }],
    agents: { a1: { id: 'a1', capabilities: {} } },
    agentStatus: { a1: 'connected' },
    configToLiveAgent: { [agentReuseKey(configId, '/work', 'p1')]: 'a1' }
  }
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  live.state = { ...EMPTY_STATE }
  list.mockResolvedValue({
    accounts: [],
    projectAccounts: {},
    defaultAccountId: null
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
})

afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible'
  })
})

describe('CodexCliAuthSync polling gates', () => {
  it('does not poll when no live Codex agent exists', async () => {
    live.state = {
      ...EMPTY_STATE,
      agentConfigs: [
        { id: 'acp-registry:codex-acp', name: 'Codex', command: 'codex-acp', args: [], env: {} }
      ]
    }
    render(<CodexCliAuthSync />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000)
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('does not poll while the document is hidden', async () => {
    live.state = liveCodexState()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden'
    })
    render(<CodexCliAuthSync />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000)
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('polls every 4s only while visible with a live Codex agent', async () => {
    live.state = liveCodexState()
    render(<CodexCliAuthSync />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(list).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(list).toHaveBeenCalledTimes(2)

    act(() => setVisibility('hidden'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000)
    })
    expect(list).toHaveBeenCalledTimes(2)

    act(() => setVisibility('visible'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(list).toHaveBeenCalledTimes(3)
  })
})
