import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspaceRouteStore } from '@/lib/workspace-route'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { useQuotaOverview } from './use-quota-overview'

type Source = {
  snapshot: unknown
  usage: Record<string, unknown>
  loading: boolean
  error: string | null
  refreshingUsage: boolean
  checkingAccountIds?: ReadonlySet<string>
  reload: ReturnType<typeof vi.fn>
  refreshUsage: ReturnType<typeof vi.fn>
  checkUsage?: ReturnType<typeof vi.fn>
}

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    snapshot: null,
    usage: {},
    loading: true,
    error: null,
    refreshingUsage: false,
    checkingAccountIds: new Set(),
    reload: vi.fn().mockResolvedValue(undefined),
    refreshUsage: vi.fn().mockResolvedValue(undefined),
    checkUsage: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

const sources = vi.hoisted(() => {
  const initial = () => ({
    snapshot: null as unknown,
    usage: {} as Record<string, unknown>,
    loading: true,
    error: null as string | null,
    refreshingUsage: false,
    checkingAccountIds: new Set<string>(),
    reload: vi.fn().mockResolvedValue(undefined),
    refreshUsage: vi.fn().mockResolvedValue(undefined),
    checkUsage: vi.fn().mockResolvedValue(undefined)
  })
  return {
    antigravity: initial(),
    claude: initial(),
    codex: initial(),
    commandcode: initial()
  }
})

vi.mock('@/hooks/use-antigravity-accounts', () => ({
  useAntigravityAccounts: () => sources.antigravity
}))
vi.mock('@/hooks/use-claude-accounts', () => ({
  useClaudeAccounts: () => sources.claude
}))
vi.mock('@/hooks/use-codex-accounts', () => ({
  useCodexAccounts: () => sources.codex
}))
vi.mock('@/hooks/use-commandcode-accounts', () => ({
  useCommandCodeAccounts: () => sources.commandcode
}))

const signedOutSnapshot = (): Record<string, unknown> => ({
  accounts: [{ id: 'default', name: 'Default', builtin: true, signedIn: false }],
  defaultAccountId: 'default',
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

function resetSources(overrides: Partial<Record<keyof typeof sources, Partial<Source>>> = {}) {
  sources.antigravity = makeSource({
    loading: false,
    snapshot: signedOutSnapshot(),
    ...overrides.antigravity
  })
  sources.claude = makeSource({
    loading: false,
    snapshot: signedOutSnapshot(),
    ...overrides.claude
  })
  sources.codex = makeSource({
    loading: false,
    snapshot: signedOutSnapshot(),
    ...overrides.codex
  })
  sources.commandcode = makeSource({
    loading: false,
    snapshot: signedOutSnapshot(),
    ...overrides.commandcode
  })
}

beforeEach(() => {
  useQuotaStore.getState().resetForTests()
  resetSources()
})

describe('useQuotaOverview home states', () => {
  it('reports loading while no provider is bound and a source is still loading', () => {
    resetSources({ claude: { loading: true, snapshot: null } })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.providers).toEqual([])
    expect(result.current.status).toBe('loading')
  })

  it('reports a temporary failure when an account list failed and nothing is bound', () => {
    resetSources({
      claude: { loading: false, snapshot: null, error: 'offline' }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.providers).toEqual([])
    expect(result.current.status).toBe('error')
  })

  it('reports empty once every source loaded and no account is bound', () => {
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.providers).toEqual([])
    expect(result.current.status).toBe('empty')
  })

  it('lists only providers with a confirmed bound account', () => {
    const boundSnapshot = {
      accounts: [{ id: 'work', name: 'Work', builtin: false, signedIn: true }],
      defaultAccountId: 'work',
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    }
    resetSources({
      claude: {
        snapshot: boundSnapshot,
        usage: {
          work: {
            accountId: 'work',
            status: 'ok',
            subscriptionType: 'max',
            windows: [
              {
                kind: 'session',
                group: null,
                scope: null,
                percent: 82,
                resetsAt: null,
                severity: null
              }
            ],
            checkedAt: 1000,
            message: null
          }
        }
      }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.status).toBe('ready')
    expect(result.current.providers.map((provider) => provider.id)).toEqual(['claude'])
    expect(result.current.trigger.percent).toBe(18)
  })

  it('lists every activated API account alongside OAuth providers', () => {
    useQuotaStore.setState({
      api: {
        ...useQuotaStore.getState().api,
        loaded: true,
        loading: false,
        error: null,
        refreshing: false,
        providers: [
          {
            id: 'apip-minimax',
            name: 'MiniMaxPlan',
            kind: 'anthropic',
            baseUrl: 'https://api.minimax.cn/anthropic',
            models: ['DeepSeek-Flash'],
            enabled: true,
            hasApiKey: true,
            effectiveAgentId: 'opencode'
          },
          {
            id: 'apip-deepseek',
            name: 'DeepSeek',
            kind: 'openai-compatible',
            baseUrl: 'https://api.deepseek.com/v1',
            models: ['deepseek-chat'],
            enabled: true,
            hasApiKey: true,
            effectiveAgentId: 'opencode'
          }
        ],
        quotas: {
          'apip-minimax': {
            status: 'ok',
            kind: 'windows',
            planName: 'Coding Plan',
            windows: [
              {
                id: '5h',
                label: '5-hour',
                percent: 35,
                resetsAt: null
              }
            ],
            checkedAt: 1000
          },
          'apip-deepseek': {
            status: 'ok',
            kind: 'balance',
            balance: { amount: 18.5, currency: 'CNY' },
            checkedAt: 1000
          }
        }
      }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.status).toBe('ready')
    expect(result.current.providers.map((provider) => provider.id)).toEqual([
      'api:apip-minimax',
      'api:apip-deepseek'
    ])
    expect(result.current.providers[0]?.activeAccount?.windows[0]?.usedPercent).toBe(35)
    expect(result.current.providers[1]?.activeAccount?.statusLabel).toBe('¥18.50')
  })

  it('does not list an API account that has no saved key as not checked', () => {
    useQuotaStore.setState({
      api: {
        ...useQuotaStore.getState().api,
        loaded: true,
        loading: false,
        error: null,
        refreshing: false,
        providers: [
          {
            id: 'apip-nokey',
            name: 'No Key',
            kind: 'anthropic',
            baseUrl: 'https://api.example.com',
            models: [],
            enabled: true,
            hasApiKey: false,
            effectiveAgentId: 'opencode'
          }
        ],
        quotas: {}
      }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.providers).toEqual([])
    expect(result.current.status).toBe('empty')
  })

  it('refreshes account lists as well as usage so a temporary failure can recover', async () => {
    resetSources({
      antigravity: { error: 'offline', snapshot: null, loading: false },
      claude: { error: 'offline', snapshot: null, loading: false },
      codex: { error: 'offline', snapshot: null, loading: false },
      commandcode: { error: 'offline', snapshot: null, loading: false }
    })
    const { result } = renderHook(() => useQuotaOverview())
    await act(async () => {
      await result.current.refreshAll(true)
    })
    for (const source of Object.values(sources)) {
      expect(source.reload).toHaveBeenCalled()
      expect(source.refreshUsage).toHaveBeenCalledWith(true)
    }
  })

  it('refreshes Antigravity by checking every signed-in account before refreshing the snapshot', async () => {
    const checkUsage = vi.fn().mockResolvedValue(undefined)
    const reload = vi.fn().mockResolvedValue(undefined)
    const refreshUsage = vi.fn().mockResolvedValue(undefined)
    resetSources({
      antigravity: {
        snapshot: {
          accounts: [
            { id: 'ag-a', name: 'A', builtin: true, signedIn: true },
            { id: 'ag-b', name: 'B', builtin: false, signedIn: true },
            { id: 'ag-signed-out', name: 'Out', builtin: false, signedIn: false }
          ],
          defaultAccountId: 'ag-a',
          projectAccounts: {},
          chatAccounts: {},
          autoSwitch: false
        },
        checkUsage,
        reload,
        refreshUsage
      }
    })
    const { result } = renderHook(() => useQuotaOverview())
    await act(async () => {
      await result.current.refreshAll(true)
    })
    expect(checkUsage.mock.calls.map((call) => call[0])).toEqual(['ag-a', 'ag-b'])
    expect(reload).toHaveBeenCalledTimes(1)
    expect(refreshUsage).toHaveBeenCalledWith(true)
    const checkOrder = Math.max(...checkUsage.mock.invocationCallOrder)
    expect(reload.mock.invocationCallOrder[0]!).toBeGreaterThan(checkOrder)
    expect(refreshUsage.mock.invocationCallOrder[0]!).toBeGreaterThan(checkOrder)

    await act(async () => {
      await result.current.refreshProvider('antigravity', true)
    })
    expect(checkUsage.mock.calls.map((call) => call[0])).toEqual(['ag-a', 'ag-b', 'ag-a', 'ag-b'])
    expect(result.current.providers.map((provider) => provider.id)).toEqual(['antigravity'])
  })

  it('hides a Command Code account whose usage read says signed out', () => {
    resetSources({
      commandcode: {
        snapshot: {
          accounts: [{ id: 'main', name: 'Main', builtin: true, signedIn: true }],
          defaultAccountId: 'main',
          projectAccounts: {},
          chatAccounts: {},
          autoSwitch: false
        },
        usage: {
          main: {
            accountId: 'main',
            status: 'signed_out',
            planType: null,
            checkedAt: 1000,
            message: null,
            windows: []
          }
        }
      }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.providers).toEqual([])
    expect(result.current.status).toBe('empty')
  })
})

const boundSnapshot = (id: string) => ({
  accounts: [{ id, name: id, builtin: true, signedIn: true }],
  defaultAccountId: id,
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

const signedOutSnapshotFor = (id: string) => ({
  accounts: [{ id, name: id, builtin: true, signedIn: false }],
  defaultAccountId: id,
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

function resetConversationStores() {
  useAcpStore.setState({ ...FRESH, selectedAgentConfigId: null } as never)
  useQuickChatStore.setState({ view: { mode: 'closed' } })
  useWorkspaceRouteStore.setState({ onWorkspaceRoute: true })
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: 'pane-quota', tabs: [], activeTabId: null },
    activePaneId: 'pane-quota',
    agentLauncherPaneId: null
  } as never)
}

function bindAllProvidersWithDifferentUsage() {
  resetSources({
    antigravity: {
      snapshot: boundSnapshot('ag'),
      usage: {
        ag: {
          accountId: 'ag',
          status: 'ok',
          planType: 'pro',
          checkedAt: 1000,
          message: null,
          windows: [
            {
              kind: 'model',
              label: 'Gemini',
              modelId: 'gemini',
              percent: 40,
              resetsAt: null
            }
          ]
        }
      }
    },
    claude: {
      snapshot: boundSnapshot('cl'),
      usage: {
        cl: {
          accountId: 'cl',
          status: 'ok',
          subscriptionType: 'max',
          checkedAt: 1000,
          message: null,
          windows: [
            {
              kind: 'session',
              group: null,
              scope: null,
              percent: 82,
              resetsAt: null,
              severity: null
            }
          ]
        }
      }
    },
    codex: {
      snapshot: boundSnapshot('cx'),
      usage: {
        cx: {
          accountId: 'cx',
          status: 'ok',
          planType: 'plus',
          checkedAt: 1000,
          message: null,
          windows: [{ kind: 'session', percent: 25, resetsAt: null, windowDurationMins: 300 }]
        }
      }
    },
    commandcode: {
      snapshot: boundSnapshot('cc'),
      usage: {
        cc: {
          accountId: 'cc',
          status: 'ok',
          planType: 'goat',
          checkedAt: 1000,
          message: null,
          windows: [{ kind: 'credits', percent: 60, resetsAt: null, windowDurationMins: null }]
        }
      }
    }
  })
}

function openWorkspaceChat(session: {
  agentId?: string
  launchConfigId?: string
  switching?: { toConfigId: string }
  liveConfigId?: string
}) {
  const sessionId = 's-open'
  useWorkspaceStore.setState({
    root: {
      type: 'leaf',
      id: 'pane-quota',
      tabs: [{ type: 'agent-chat', id: 'chat-s-open', sessionId }],
      activeTabId: 'chat-s-open'
    },
    activePaneId: 'pane-quota',
    agentLauncherPaneId: null
  } as never)
  useAcpStore.setState({
    ...FRESH,
    selectedAgentConfigId: null,
    sessions: {
      [sessionId]: {
        agentId: session.agentId ?? 'agent-1',
        ...(session.launchConfigId ? { launchConfigId: session.launchConfigId } : {}),
        ...(session.switching ? { switching: session.switching } : {})
      }
    },
    configToLiveAgent: session.liveConfigId
      ? { [`${session.liveConfigId}\0/work\0p1`]: session.agentId ?? 'agent-1' }
      : {}
  } as never)
}

describe('useQuotaOverview active conversation trigger', () => {
  beforeEach(() => {
    resetConversationStores()
    bindAllProvidersWithDifferentUsage()
  })

  afterEach(() => {
    cleanup()
    resetConversationStores()
  })

  it('shows the open chat provider instead of the globally tightest provider', () => {
    openWorkspaceChat({ liveConfigId: 'acp-registry:codex-acp', agentId: 'agent-1' })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.trigger).toEqual({
      percent: 75,
      usedPercent: 25,
      providerName: 'Codex',
      tone: 'normal'
    })
    // The popover still lists every signed-in provider.
    expect(result.current.providers.map((provider) => provider.id)).toEqual([
      'antigravity',
      'claude',
      'codex',
      'commandcode'
    ])
  })

  it('follows an armed switch target while the chat is still on its current agent', () => {
    openWorkspaceChat({
      liveConfigId: 'acp-registry:codex-acp',
      switching: { toConfigId: 'acp-registry:antigravity-acp' }
    })
    const { result } = renderHook(() => useQuotaOverview())
    expect(result.current.trigger).toMatchObject({
      providerName: 'Antigravity',
      percent: 60,
      usedPercent: 40
    })
  })

  it('follows the quick-chat draft agent and the open quick chat agent', () => {
    useQuickChatStore.setState({ view: { mode: 'launcher', id: 1 } })
    useAcpStore.setState({ selectedAgentConfigId: 'acp-registry:command-code-acp' } as never)
    const draft = renderHook(() => useQuotaOverview())
    expect(draft.result.current.trigger).toMatchObject({
      providerName: 'Command Code',
      percent: 40,
      usedPercent: 60
    })
    draft.unmount()

    useQuickChatStore.setState({ view: { mode: 'chat', sessionId: 'quick-1' } })
    useAcpStore.setState({
      sessions: {
        'quick-1': { agentId: 'agent-q', launchConfigId: 'acp-registry:codex-acp' }
      },
      selectedAgentConfigId: null
    } as never)
    const chat = renderHook(() => useQuotaOverview())
    expect(chat.result.current.trigger).toMatchObject({
      providerName: 'Codex',
      percent: 75
    })
  })

  it('falls back to the global tightest provider outside a chat or for unsupported agents', () => {
    useWorkspaceRouteStore.setState({ onWorkspaceRoute: false })
    useAcpStore.setState({ selectedAgentConfigId: 'acp-registry:codex-acp' } as never)
    const outside = renderHook(() => useQuotaOverview())
    expect(outside.result.current.trigger).toMatchObject({
      providerName: 'Claude Code',
      percent: 18,
      usedPercent: 82
    })
    outside.unmount()

    useWorkspaceRouteStore.setState({ onWorkspaceRoute: true })
    openWorkspaceChat({ liveConfigId: 'custom-gemini-cli' })
    const custom = renderHook(() => useQuotaOverview())
    expect(custom.result.current.trigger).toMatchObject({
      providerName: 'Claude Code',
      percent: 18
    })
    custom.unmount()

    resetSources({
      antigravity: { snapshot: signedOutSnapshotFor('ag') },
      claude: sources.claude,
      codex: { snapshot: signedOutSnapshotFor('cx') },
      commandcode: { snapshot: signedOutSnapshotFor('cc') }
    })
    openWorkspaceChat({ liveConfigId: 'acp-registry:codex-acp' })
    const signedOut = renderHook(() => useQuotaOverview())
    expect(signedOut.result.current.trigger).toMatchObject({
      providerName: 'Claude Code',
      percent: 18
    })
  })
})
