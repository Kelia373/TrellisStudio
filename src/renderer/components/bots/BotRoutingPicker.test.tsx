import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool } from '@/lib/model-pools-api'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotRoutingPicker } from './BotRoutingPicker'

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    listModelPools: vi.fn(async () => ({ ok: true, data: [] })),
    listProviderCooldowns: vi.fn(async () => ({ ok: true, data: [] })),
    listApiProviders: vi.fn(async () => ({ ok: true, data: [] }))
  }
})

const customPool: ModelPool = {
  id: 'pool_1',
  name: '团队主力',
  entries: [
    {
      id: 's1',
      accountId: 'agent-claude',
      agentId: 'claude',
      modelId: 'claude-sonnet-4',
      enabled: true,
      requireConfirm: true
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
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
      customPool
    ],
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  })
})

afterEach(() => {
  cleanup()
  useSettingsModalStore.setState({ view: null, appPage: null })
  vi.clearAllMocks()
})

describe('BotRoutingPicker naming law', () => {
  it('shows 自动路由 in CreateBotDialog mode and never exposes vendor/model names or BotModelPicker', () => {
    const onChange = vi.fn()
    render(
      <BotRoutingPicker
        value={{ kind: 'acp', agentId: 'claude', model: 'claude-sonnet-4', poolId: 'auto' }}
        showPoolSummary={false}
        onChange={onChange}
      />
    )
    const picker = screen.getByTestId('bot-routing-picker')
    const trigger = screen.getByTestId('bot-routing-select')
    expect(trigger).toHaveTextContent('自动路由')
    expect(picker).not.toHaveTextContent('Claude')
    expect(picker).not.toHaveTextContent('claude-sonnet-4')
    expect(screen.queryByTestId('bot-routing-auto-defaults')).toBeNull()
  })

  it('selects a custom pool by its user name only and exposes the manage link', async () => {
    const onChange = vi.fn()
    render(
      <BotRoutingPicker
        value={{ kind: 'acp', agentId: 'claude', poolId: 'pool_1' }}
        showPoolSummary={false}
        onChange={onChange}
      />
    )
    const trigger = screen.getByTestId('bot-routing-select')
    expect(trigger).toHaveTextContent('团队主力')
    expect(trigger).not.toHaveTextContent('claude-sonnet-4')
    expect(screen.queryByTestId('bot-routing-pool-summary')).toBeNull()

    fireEvent.click(screen.getByTestId('bot-routing-manage'))
    await waitFor(() => {
      expect(useSettingsModalStore.getState().view).toBe('app')
      expect(useSettingsModalStore.getState().appPage).toBe('model-pools')
    })
  })

  it('shows the read-only priority list with live health and exhausted notice in Bot settings', () => {
    useModelPoolsStore.setState({
      cooldowns: {
        'agent-claude': { accountKey: 'agent-claude', status: 'paused', updatedAt: 1 }
      }
    })
    render(
      <BotRoutingPicker
        value={{ kind: 'acp', agentId: 'claude', poolId: 'pool_1' }}
        onChange={vi.fn()}
      />
    )
    expect(screen.getByTestId('bot-routing-pool-summary')).toBeInTheDocument()
    expect(screen.getByTestId('bot-routing-slot-0')).toHaveTextContent('已暂停')
    expect(screen.getByTestId('bot-routing-slot-0')).toHaveTextContent('需确认')
    expect(screen.getByTestId('bot-routing-pool-exhausted-notice')).toBeInTheDocument()
  })
})
