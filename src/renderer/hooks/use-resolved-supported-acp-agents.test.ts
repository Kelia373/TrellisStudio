import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { resolveMock } = vi.hoisted(() => ({ resolveMock: vi.fn() }))

vi.mock('@/lib/agents/supported-acp-agents', () => ({
  resolveSupportedAcpAgents: (...args: unknown[]) => resolveMock(...args)
}))

import { useSupportedAcpAgentCatalog } from './use-resolved-supported-acp-agents'

beforeEach(() => {
  resolveMock.mockReset()
  resolveMock.mockResolvedValue([])
})

describe('useSupportedAcpAgentCatalog', () => {
  it('rechecks the host catalog with a forced refresh when the window regains focus', async () => {
    const configs = []
    const { result } = renderHook(() => useSupportedAcpAgentCatalog(configs))
    await waitFor(() => expect(result.current.checking).toBe(false))
    expect(resolveMock).toHaveBeenCalledWith(configs, { refresh: false })

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })

    await waitFor(() => expect(resolveMock).toHaveBeenLastCalledWith(configs, { refresh: true }))
    expect(resolveMock).toHaveBeenCalledTimes(2)
  })
})
