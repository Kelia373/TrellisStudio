import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool, ProviderCooldown } from '@/lib/model-pools-api'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { ModelPoolsSettings } from './ModelPoolsSettings'

const listModelPools = vi.fn()
const listProviderCooldowns = vi.fn()
const resumeProviderCooldown = vi.fn()
const deleteModelPool = vi.fn()
const pauseProviderCooldown = vi.fn()

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    listModelPools: (...args: unknown[]) => listModelPools(...args),
    listProviderCooldowns: (...args: unknown[]) => listProviderCooldowns(...args),
    resumeProviderCooldown: (...args: unknown[]) => resumeProviderCooldown(...args),
    deleteModelPool: (...args: unknown[]) => deleteModelPool(...args),
    pauseProviderCooldown: (...args: unknown[]) => pauseProviderCooldown(...args)
  }
})

const customPool: ModelPool = {
  id: 'pool_1',
  name: '团队主力',
  entries: [
    {
      id: 's1',
      accountId: 'agent-1',
      agentId: 'opencode',
      modelId: 'model-a',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const cooldownRow: ProviderCooldown = {
  accountKey: 'agent-1',
  status: 'cooldown',
  reason: '429',
  untilTs: Date.now() + 60_000,
  updatedAt: Date.now()
}

beforeEach(() => {
  listModelPools.mockResolvedValue({ ok: true, data: [customPool] })
  listProviderCooldowns.mockResolvedValue({ ok: true, data: [cooldownRow] })
  resumeProviderCooldown.mockImplementation(async (accountKey: string) => ({
    ok: true,
    data: { accountKey, status: 'active', updatedAt: Date.now() }
  }))
  deleteModelPool.mockResolvedValue({ ok: true, data: true })
  useModelPoolsStore.setState({
    pools: [],
    cooldowns: {},
    loaded: false,
    loading: false,
    error: null
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ModelPoolsSettings', () => {
  it('shows 自动路由 plus custom pools and lets the user resume a shared cooldown', async () => {
    render(<ModelPoolsSettings />)
    expect(await screen.findByTestId('pool-card-pool_1')).toHaveTextContent('团队主力')
    expect(screen.getByTestId('pool-card-pool_1')).toHaveTextContent('1 个槽位')
    expect(screen.getByTestId('cooldown-row-agent-1')).toHaveTextContent('冷却中')
    expect(screen.getByText('自动路由')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cooldown-resume-agent-1'))
    await waitFor(() => expect(resumeProviderCooldown).toHaveBeenCalledWith('agent-1'))
  })

  it('deletes a custom pool and opens the editor for a new one', async () => {
    render(<ModelPoolsSettings />)
    const card = await screen.findByTestId('pool-card-pool_1')
    const deleteButton = card.querySelector(
      'button[aria-label="删除路由池 团队主力"]'
    ) as HTMLButtonElement
    fireEvent.click(deleteButton)
    await waitFor(() => expect(deleteModelPool).toHaveBeenCalledWith('pool_1'))
    await waitFor(() => expect(screen.queryByTestId('pool-card-pool_1')).not.toBeInTheDocument())

    fireEvent.click(screen.getByTestId('pool-new'))
    expect(await screen.findByTestId('pool-editor')).toBeInTheDocument()
  })
})
