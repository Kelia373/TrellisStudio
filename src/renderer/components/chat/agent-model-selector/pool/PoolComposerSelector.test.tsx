import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool } from '@/lib/model-pools-api'
import { useAcpStore } from '@/stores/acp-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { PoolComposerSelector } from './PoolComposerSelector'
import { PoolConfirmBar } from './PoolConfirmBar'

const mocks = vi.hoisted(() => ({
  hotSwitchSession: vi.fn(),
  togglePoolAccountPaused: vi.fn(),
  leavePoolTemporarily: vi.fn(),
  confirmPendingPoolSwitch: vi.fn(),
  cancelPendingPoolSwitch: vi.fn(),
  clearPoolCooldownsAndRetry: vi.fn(),
  syncSessionBindingFromLive: vi.fn()
}))

vi.mock('@/stores/pool-routing-actions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/pool-routing-actions')>()
  return {
    ...actual,
    hotSwitchSession: (...args: unknown[]) => mocks.hotSwitchSession(...args),
    togglePoolAccountPaused: (...args: unknown[]) => mocks.togglePoolAccountPaused(...args),
    leavePoolTemporarily: (...args: unknown[]) => mocks.leavePoolTemporarily(...args),
    confirmPendingPoolSwitch: (...args: unknown[]) => mocks.confirmPendingPoolSwitch(...args),
    cancelPendingPoolSwitch: (...args: unknown[]) => mocks.cancelPendingPoolSwitch(...args),
    clearPoolCooldownsAndRetry: (...args: unknown[]) => mocks.clearPoolCooldownsAndRetry(...args),
    syncSessionBindingFromLive: (...args: unknown[]) => mocks.syncSessionBindingFromLive(...args)
  }
})

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    listModelPools: vi.fn(async () => ({ ok: true, data: [] })),
    listProviderCooldowns: vi.fn(async () => ({ ok: true, data: [] })),
    pauseProviderCooldown: vi.fn(async (accountKey: string) => ({
      ok: true,
      data: { accountKey, status: 'paused', updatedAt: 1 }
    })),
    resumeProviderCooldown: vi.fn(async (accountKey: string) => ({
      ok: true,
      data: { accountKey, status: 'active', updatedAt: 1 }
    }))
  }
})

const pool: ModelPool = {
  id: 'pool_1',
  name: '主力通道',
  entries: [
    {
      id: 's1',
      accountId: 'agent-open',
      agentId: 'opencode',
      modelId: 'model-a',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 's2',
      accountId: 'agent-codex',
      agentId: 'codex',
      modelId: 'model-b',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

function seedSession(poolId: string | null) {
  useAcpStore.setState({
    agentConfigs: [
      { id: 'opencode', name: 'OpenCode', command: 'opencode' },
      { id: 'codex', name: 'Codex', command: 'codex' }
    ],
    agentOptionsCache: {
      opencode: {
        models: {
          currentModelId: 'model-a',
          availableModels: [{ modelId: 'model-a', name: 'Model A' }]
        },
        configOptions: [],
        modes: null,
        updatedAt: 1
      },
      codex: {
        models: {
          currentModelId: 'model-b',
          availableModels: [{ modelId: 'model-b', name: 'Model B' }]
        },
        configOptions: [],
        modes: null,
        updatedAt: 1
      }
    },
    configToLiveAgent: {},
    sessionIndex: [{ id: 's1', agentConfigId: 'opencode' } as never],
    sessions: {
      s1: {
        id: 's1',
        agentId: 'live-1',
        cwd: '/tmp/project',
        projectId: 'p1',
        status: 'active',
        botSlug: 'dev',
        models: {
          currentModelId: 'model-a',
          availableModels: [{ modelId: 'model-a', name: 'Model A' }]
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'model-a',
            options: [{ value: 'model-a', name: 'Model A' }]
          },
          {
            id: 'thought_level',
            name: 'Effort',
            type: 'select',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' }
            ]
          }
        ],
        lastError: null
      } as never
    },
    messages: { s1: [] }
  })
  useSessionBindingsStore.setState({
    bindings: {
      s1: {
        accountId: 'agent-open',
        agentId: 'opencode',
        modelId: 'model-a',
        thinkingLevel: 'high',
        ...(poolId ? { poolId } : {})
      }
    },
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
}

beforeEach(() => {
  useModelPoolsStore.setState({
    pools: [
      {
        id: 'auto',
        name: '自动路由',
        entries: [],
        retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 },
        builtIn: true
      },
      pool
    ],
    cooldowns: {
      'agent-codex': { accountKey: 'agent-codex', status: 'paused', updatedAt: 1 }
    },
    loaded: true,
    loading: false,
    error: null
  })
  mocks.hotSwitchSession.mockResolvedValue({ ok: true, sessionId: 's1', switchedBody: false })
  mocks.leavePoolTemporarily.mockResolvedValue({ ok: true, sessionId: 's1', switchedBody: false })
  mocks.togglePoolAccountPaused.mockResolvedValue(undefined)
  mocks.confirmPendingPoolSwitch.mockResolvedValue(true)
  mocks.clearPoolCooldownsAndRetry.mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('PoolComposerSelector', () => {
  it('collapsed pill shows effective model + thinking and a custom-pool status dot', () => {
    seedSession('pool_1')
    render(<PoolComposerSelector sessionId="s1" />)
    const trigger = screen.getByTestId('agent-model-selector-trigger')
    expect(trigger).toHaveTextContent('Model A')
    expect(trigger).toHaveTextContent('High')
    expect(screen.getByTestId('pool-status-dot')).toBeInTheDocument()
  })

  it('custom pool panel lists only pool slots with health, hot-switches, and toggles pause/resume', async () => {
    seedSession('pool_1')
    render(<PoolComposerSelector sessionId="s1" />)
    fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('pool-composer-panel')).toBeInTheDocument())
    expect(screen.getByTestId('pool-slot-list')).toBeInTheDocument()
    expect(screen.getByTestId('pool-slot-item-0')).toHaveTextContent('可用')
    expect(screen.getByTestId('pool-slot-item-1')).toHaveTextContent('已暂停')
    expect(screen.queryByTestId('pool-models-auto')).toBeNull()

    fireEvent.click(screen.getByTestId('pool-slot-switch-0'))
    await waitFor(() =>
      expect(mocks.hotSwitchSession).toHaveBeenCalledWith(
        's1',
        {
          accountId: 'agent-open',
          agentId: 'opencode',
          modelId: 'model-a',
          thinkingLevel: 'high',
          poolId: 'pool_1'
        },
        expect.objectContaining({ autoSwitched: true })
      )
    )

    // A successful hot switch closes the panel; reopen it for the slot toggles.
    fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('pool-composer-panel')).toBeInTheDocument())

    // Slot 2 is paused: the one-click global toggle resumes it.
    fireEvent.click(screen.getByTestId('pool-slot-toggle-1'))
    await waitFor(() =>
      expect(mocks.togglePoolAccountPaused).toHaveBeenCalledWith('agent-codex', false)
    )
    // Slot 1 is available: the same toggle pauses it globally.
    fireEvent.click(screen.getByTestId('pool-slot-toggle-0'))
    await waitFor(() =>
      expect(mocks.togglePoolAccountPaused).toHaveBeenCalledWith('agent-open', true)
    )

    // The collapsed "临时选用池外模型" escape lists models when expanded.
    fireEvent.click(screen.getByTestId('pool-outside-toggle'))
    expect(await screen.findByTestId('pool-models-outside')).toBeInTheDocument()
  })

  it('shows POOL_EXHAUSTED diagnostic block inside the custom pool panel with dual escape actions', async () => {
    seedSession('pool_1')
    useModelPoolsStore.setState({
      cooldowns: {
        'agent-open': {
          accountKey: 'agent-open',
          status: 'cooldown',
          untilTs: Date.now() + 90_000,
          updatedAt: 1
        },
        'agent-codex': { accountKey: 'agent-codex', status: 'paused', updatedAt: 1 }
      }
    })
    render(<PoolComposerSelector sessionId="s1" />)
    const trigger = screen.getByTestId('agent-model-selector-trigger')
    expect(trigger).toHaveTextContent('路由池不可用')

    fireEvent.click(trigger)
    const diag = await screen.findByTestId('pool-panel-exhausted')
    expect(diag).toHaveTextContent('暂无可用槽位')
    expect(diag).toHaveTextContent('1 个冷却中，1 个已暂停')

    fireEvent.click(screen.getByTestId('pool-panel-exhausted-outside'))
    expect(await screen.findByTestId('pool-models-outside')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('pool-panel-exhausted-retry'))
    await waitFor(() => expect(mocks.clearPoolCooldownsAndRetry).toHaveBeenCalledWith('s1'))
  })

  it('auto route shows all available accounts/models without a status dot', async () => {
    seedSession(null)
    render(<PoolComposerSelector sessionId="s1" />)
    fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
    await waitFor(() => expect(screen.getByTestId('pool-composer-panel')).toBeInTheDocument())
    expect(screen.getByTestId('pool-models-auto')).toBeInTheDocument()
    expect(screen.queryByTestId('pool-status-dot')).toBeNull()
    fireEvent.click(screen.getByTestId('pool-model-auto-agent:opencode-model-a'))
    await waitFor(() =>
      expect(mocks.leavePoolTemporarily).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ accountId: 'agent:opencode', modelId: 'model-a' })
      )
    )
  })

  it('renders the inline requireConfirm bar with role=region, left cancel / right confirm, and routes actions', async () => {
    seedSession('pool_1')
    useSessionBindingsStore.setState({
      pendingConfirms: {
        s1: {
          sessionId: 's1',
          fromLabel: 'Model A',
          slot: pool.entries[1],
          reason: 'Quota exhausted'
        }
      }
    })
    render(<PoolConfirmBar sessionId="s1" />)
    const bar = screen.getByTestId('pool-confirm-bar')
    expect(bar).toHaveAttribute('role', 'region')
    expect(bar).toHaveAttribute('aria-live', 'assertive')
    expect(bar).toHaveTextContent('准备切至兜底槽位')

    // Left secondary (取消), right primary (确认切换并继续)
    const buttons = bar.querySelectorAll('button')
    expect(buttons[0]).toHaveTextContent('取消')
    expect(buttons[1]).toHaveTextContent('确认切换并继续')

    fireEvent.click(screen.getByTestId('pool-confirm-accept'))
    await waitFor(() => expect(mocks.confirmPendingPoolSwitch).toHaveBeenCalledWith('s1'))
    fireEvent.click(screen.getByTestId('pool-confirm-cancel'))
    await waitFor(() => expect(mocks.cancelPendingPoolSwitch).toHaveBeenCalledWith('s1'))
  })

  it('renders the POOL_EXHAUSTED bar with clear-cooldown retry and outside-model escape', async () => {
    seedSession('pool_1')
    useSessionBindingsStore.setState({
      exhausted: {
        s1: { sessionId: 's1', poolId: 'pool_1', message: '全部槽位不可用（POOL_EXHAUSTED）' }
      }
    })
    render(<PoolConfirmBar sessionId="s1" />)
    expect(screen.getByTestId('pool-exhausted-bar')).toHaveTextContent('POOL_EXHAUSTED')
    fireEvent.click(screen.getByTestId('pool-exhausted-clear-retry'))
    await waitFor(() => expect(mocks.clearPoolCooldownsAndRetry).toHaveBeenCalledWith('s1'))
    fireEvent.click(screen.getByTestId('pool-exhausted-outside'))
    expect(useSessionBindingsStore.getState().exhausted.s1).toBeUndefined()
  })
})
