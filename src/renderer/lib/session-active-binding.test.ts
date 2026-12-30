import { afterEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSessionActiveBinding: vi.fn(),
  setSessionActiveBinding: vi.fn(),
  listSessionActiveBindings: vi.fn()
}))

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    getSessionActiveBinding: (...args: unknown[]) => api.getSessionActiveBinding(...args),
    setSessionActiveBinding: (...args: unknown[]) => api.setSessionActiveBinding(...args),
    listSessionActiveBindings: (...args: unknown[]) => api.listSessionActiveBindings(...args)
  }
})

import { logFrontendError } from '@/lib/log-api'
import { loadSessionActiveBinding, persistSessionActiveBinding } from '@/lib/session-active-binding'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

const binding = {
  accountId: 'pool-a-account',
  agentId: 'opencode',
  modelId: 'model-a',
  thinkingLevel: 'high',
  poolId: 'pool-a'
}

afterEach(() => {
  vi.clearAllMocks()
  globalThis.localStorage?.clear()
  useSessionBindingsStore.setState({
    bindings: {},
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
})

describe('session active binding host truth (Item #238)', () => {
  it('never resurrects a host-deleted binding from local storage', async () => {
    globalThis.localStorage?.setItem(
      'trellis.session-active-bindings.v1',
      JSON.stringify({ 's-deleted': binding })
    )
    useSessionBindingsStore.setState({ bindings: { 's-deleted': binding } })
    api.getSessionActiveBinding.mockResolvedValue({ ok: true, data: null })

    const loaded = await useSessionBindingsStore.getState().loadBinding('s-deleted')

    expect(loaded).toBeNull()
    expect(useSessionBindingsStore.getState().bindings['s-deleted']).toBeUndefined()
  })

  it('does not fake a successful write when the host rejects it', async () => {
    api.setSessionActiveBinding.mockResolvedValue({
      ok: false,
      code: 'ROUTING_INVALID_INPUT',
      message: 'disk full'
    })

    const saved = await useSessionBindingsStore.getState().setBinding('s1', binding)

    expect(saved).toBe(false)
    expect(useSessionBindingsStore.getState().bindings.s1).toBeUndefined()
    expect(await persistSessionActiveBinding('s1', binding)).toBe(false)
    expect(logFrontendError).toHaveBeenCalled()
  })

  it('projects the host reply after a successful write and verifies reads on every load', async () => {
    api.setSessionActiveBinding.mockResolvedValue({ ok: true, data: binding })
    const saved = await useSessionBindingsStore.getState().setBinding('s1', binding)
    expect(saved).toBe(true)
    expect(useSessionBindingsStore.getState().bindings.s1).toEqual(binding)

    api.getSessionActiveBinding.mockResolvedValue({ ok: true, data: binding })
    const loaded = await loadSessionActiveBinding('s1')
    expect(loaded).toEqual({ ok: true, binding })
    expect(api.getSessionActiveBinding).toHaveBeenCalledWith('s1')

    api.getSessionActiveBinding.mockResolvedValue({ ok: true, data: null })
    expect(await loadSessionActiveBinding('s1')).toEqual({ ok: true, binding: null })
  })
})
