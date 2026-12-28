import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getJson: vi.fn(),
  postJsonOnce: vi.fn(),
  deleteJson: vi.fn(),
  isTauriContext: vi.fn(() => true)
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/lib/ipc/http', () => ({
  getJson: mocks.getJson,
  postJsonOnce: mocks.postJsonOnce,
  deleteJson: mocks.deleteJson
}))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: mocks.isTauriContext }))

import { retryBotGroupMessage } from './bot-groups-api'

const MESSAGE = {
  id: 'm-owner',
  groupId: 'g 1',
  senderKind: 'owner' as const,
  body: '@writer status',
  mentions: ['writer'],
  createdAt: 10
}

describe('retryBotGroupMessage transport parity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauriContext.mockReturnValue(true)
  })

  it('desktop calls bots_groups_retry with group/message ids and the expected failed targets', async () => {
    mocks.invoke.mockResolvedValueOnce(MESSAGE)
    await expect(retryBotGroupMessage('g 1', 'm/1', ['writer', 'ui'])).resolves.toEqual({
      ok: true,
      data: MESSAGE
    })
    expect(mocks.invoke).toHaveBeenCalledWith('bots_groups_retry', {
      request: { id: 'g 1', messageId: 'm/1', expectedFailedTargets: ['writer', 'ui'] }
    })
    expect(mocks.postJsonOnce).not.toHaveBeenCalled()
  })

  it('web POSTs the encoded group/message retry route with the same ids and expected targets', async () => {
    mocks.isTauriContext.mockReturnValue(false)
    mocks.postJsonOnce.mockResolvedValueOnce({ success: true, data: MESSAGE })
    await expect(retryBotGroupMessage('g 1', 'm/1', ['writer', 'ui'])).resolves.toEqual({
      ok: true,
      data: MESSAGE
    })
    expect(mocks.postJsonOnce).toHaveBeenCalledWith('/bots/groups/g%201/messages/m%2F1/retry', {
      expectedFailedTargets: ['writer', 'ui']
    })
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('passes structured failures through both transports', async () => {
    mocks.isTauriContext.mockReturnValue(false)
    mocks.postJsonOnce.mockResolvedValueOnce({
      success: false,
      error: 'message belongs to another group',
      code: 'BOT_GROUP_INVALID_INPUT'
    })
    await expect(retryBotGroupMessage('g1', 'm1', ['writer'])).resolves.toEqual({
      ok: false,
      message: 'message belongs to another group',
      code: 'BOT_GROUP_INVALID_INPUT'
    })
  })
})
