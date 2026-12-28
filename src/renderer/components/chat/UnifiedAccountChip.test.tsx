import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { UnifiedAccountChip } from './UnifiedAccountChip'

const { codexApi, commandApi } = vi.hoisted(() => ({
  codexApi: {
    list: vi.fn(),
    usage: vi.fn(),
    setDefault: vi.fn(),
    add: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    logout: vi.fn()
  },
  commandApi: {
    list: vi.fn(),
    usage: vi.fn(),
    setDefault: vi.fn(),
    add: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    logout: vi.fn()
  }
}))

vi.mock('@/lib/codex-accounts-api', () => ({ codexAccountsApi: codexApi }))
vi.mock('@/lib/commandcode-accounts-api', () => ({ commandCodeAccountsApi: commandApi }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

function seedSession(switching: { toConfigId: string; status: 'pending' } | null = null): void {
  useAcpStore.setState({
    ...FRESH,
    sessions: {
      s1: {
        id: 's1',
        agentId: 'a1',
        cwd: '/work',
        projectId: 'p1',
        status: 'active',
        title: null,
        activeTurn: false,
        openTurnId: null,
        modes: null,
        models: null,
        configOptions: [],
        lastError: null,
        createdAt: 1,
        switching
      }
    },
    configToLiveAgent: { 'acp-registry:codex-acp\0/work': 'a1' }
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  codexApi.list.mockResolvedValue({
    accounts: [{ id: 'default', name: 'Personal', builtin: true, signedIn: true }],
    defaultAccountId: 'default',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  codexApi.usage.mockResolvedValue([
    {
      accountId: 'default',
      status: 'ok',
      planType: 'plus',
      windows: [{ kind: 'session', resetsAt: null, percent: 2 }],
      checkedAt: 1,
      message: null
    }
  ])
  commandApi.list.mockResolvedValue({
    accounts: [{ id: 'default', name: 'Work', builtin: true, signedIn: true }],
    defaultAccountId: 'default',
    projectAccounts: {},
    chatAccounts: {},
    autoSwitch: false
  })
  commandApi.usage.mockResolvedValue([
    {
      accountId: 'default',
      status: 'ok',
      planType: 'goat',
      windows: [{ kind: 'credits', percent: 82, resetsAt: null, windowDurationMins: null }],
      checkedAt: 1,
      message: null
    }
  ])
})

afterEach(() => {
  cleanup()
})

describe('UnifiedAccountChip', () => {
  it('shows the live Codex account and switches to the armed Command Code target immediately', async () => {
    seedSession()
    render(<UnifiedAccountChip sessionId="s1" projectId="p1" />)

    const codex = await screen.findByTestId('codex-account-chip')
    expect(codex).toHaveTextContent('Personal5h 2%')

    act(() => {
      useAcpStore.setState((state) => ({
        sessions: {
          ...state.sessions,
          s1: {
            ...state.sessions.s1,
            switching: { toConfigId: 'acp-registry:command-code-acp', status: 'pending' }
          }
        }
      }))
    })

    const command = await screen.findByTestId('commandcode-account-chip')
    expect(command).toHaveTextContent('Work82%')
    expect(screen.queryByTestId('codex-account-chip')).toBeNull()
  })

  it('shows Command Code on the launcher and nothing for an agent with no account system', async () => {
    const { rerender } = render(
      <UnifiedAccountChip projectId="" configId="acp-registry:command-code-acp" />
    )
    expect(await screen.findByTestId('commandcode-account-chip')).toHaveTextContent('Work82%')

    rerender(<UnifiedAccountChip projectId="" configId="acp-registry:opencode" />)
    expect(screen.queryByTestId('commandcode-account-chip')).toBeNull()
  })
})
