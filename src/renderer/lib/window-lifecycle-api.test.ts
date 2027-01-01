import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockInvokeIpc, mockIsTauriContext } = vi.hoisted(() => ({
  mockInvokeIpc: vi.fn(),
  mockIsTauriContext: vi.fn(() => true)
}))

vi.mock('./ipc/tauri', () => ({ invokeIpc: mockInvokeIpc }))
vi.mock('./tauri-runtime', () => ({ isTauriContext: mockIsTauriContext }))

import { reportWindowLifecycleState, WINDOW_SET_LIFECYCLE_STATE } from './window-lifecycle-api'

describe('window-lifecycle-api', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsTauriContext.mockReturnValue(true)
    mockInvokeIpc.mockResolvedValue({ success: true })
  })

  it('reports the four states to the host command in desktop context', async () => {
    for (const state of ['focused', 'blurred', 'minimized', 'hidden'] as const) {
      await expect(reportWindowLifecycleState(state)).resolves.toEqual({ success: true })
      expect(mockInvokeIpc).toHaveBeenLastCalledWith(WINDOW_SET_LIFECYCLE_STATE, { state })
    }
  })

  it('is a safe no-op outside Tauri', async () => {
    mockIsTauriContext.mockReturnValue(false)
    await expect(reportWindowLifecycleState('hidden')).resolves.toEqual({
      success: true,
      data: undefined
    })
    expect(mockInvokeIpc).not.toHaveBeenCalled()
  })

  it('returns the IPC failure result without throwing (safe degradation)', async () => {
    mockInvokeIpc.mockResolvedValue({ success: false, error: 'unsupported', code: 'INVOKE_ERROR' })
    await expect(reportWindowLifecycleState('minimized')).resolves.toEqual({
      success: false,
      error: 'unsupported',
      code: 'INVOKE_ERROR'
    })
  })
})
