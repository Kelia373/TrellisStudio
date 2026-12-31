import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool, ProviderCooldown } from '@/lib/model-pools-api'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { ModelPoolsSettings } from './ModelPoolsSettings'

const listModelPools = vi.fn()
const listProviderCooldowns = vi.fn()
const resumeProviderCooldown = vi.fn()
const resumePoolCooldown = vi.fn()
const deleteModelPool = vi.fn()
const pauseProviderCooldown = vi.fn()
const updateModelPool = vi.fn()

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    listModelPools: (...args: unknown[]) => listModelPools(...args),
    listProviderCooldowns: (...args: unknown[]) => listProviderCooldowns(...args),
    resumeProviderCooldown: (...args: unknown[]) => resumeProviderCooldown(...args),
    resumePoolCooldown: (...args: unknown[]) => resumePoolCooldown(...args),
    deleteModelPool: (...args: unknown[]) => deleteModelPool(...args),
    pauseProviderCooldown: (...args: unknown[]) => pauseProviderCooldown(...args),
    updateModelPool: (...args: unknown[]) => updateModelPool(...args)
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
  resumePoolCooldown.mockImplementation(async (accountKey: string) => ({
    ok: true,
    data: { accountKey, status: 'active', updatedAt: Date.now() }
  }))
  deleteModelPool.mockResolvedValue({ ok: true, data: true })
  updateModelPool.mockImplementation(async (input: ModelPool) => ({ ok: true, data: input }))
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
  it('shows built-in 自动路由, custom pools with cooling banner, and lets user resume cooldowns', async () => {
    render(<ModelPoolsSettings />)
    expect(await screen.findByTestId('pool-card-pool_1')).toHaveTextContent('团队主力')
    expect(screen.getByTestId('pool-cooling-banner-pool_1')).toHaveTextContent('1 个槽位冷却中')
    expect(screen.getByTestId('cooldown-row-agent-1')).toHaveTextContent('冷却中')
    expect(screen.getByText('自动路由')).toBeInTheDocument()
    expect(screen.getByText('系统内置')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cooldown-resume-agent-1'))
    await waitFor(() => expect(resumePoolCooldown).toHaveBeenCalledWith('agent-1'))
  })

  it('requires danger ConfirmDialog before deleting a custom pool and opens create pool dialog', async () => {
    render(<ModelPoolsSettings />)
    const card = await screen.findByTestId('pool-card-pool_1')
    const deleteButton = card.querySelector(
      'button[aria-label="删除路由池 团队主力"]'
    ) as HTMLButtonElement
    fireEvent.click(deleteButton)

    // Delete is gated by ConfirmDialog — not called yet.
    expect(deleteModelPool).not.toHaveBeenCalled()
    const confirmBtn = await screen.findByRole('button', { name: '删除路由池' })
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(deleteModelPool).toHaveBeenCalledWith('pool_1'))
    await waitFor(() => expect(screen.queryByTestId('pool-card-pool_1')).not.toBeInTheDocument())
    expect(screen.getByText('尚未创建自定义路由池')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('pool-new'))
    expect(await screen.findByTestId('pool-editor')).toBeInTheDocument()
  })

  it('toggles requireConfirm on a slot row and persists the pool', async () => {
    render(<ModelPoolsSettings />)
    const confirmToggle = await screen.findByTestId('pool-slot-confirm-pool_1-0')
    expect(confirmToggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(confirmToggle)
    await waitFor(() =>
      expect(updateModelPool).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'pool_1',
          entries: [expect.objectContaining({ id: 's1', requireConfirm: true })]
        })
      )
    )
  })
})
