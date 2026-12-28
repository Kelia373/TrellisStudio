import { beforeEach, describe, expect, it, vi } from 'vitest'
import { type BotConnectorsConfig, emptyBotConnectorsConfig } from '@/lib/bots-api'
import { resetBotConnectorsStoreForTests, useBotConnectorsStore } from './bot-connectors-store'

const api = vi.hoisted(() => ({
  readBotConnectors: vi.fn(),
  saveBotConnectors: vi.fn(),
  getComposioStatus: vi.fn(),
  listConnectorStatuses: vi.fn()
}))
vi.mock('@/lib/bots-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')),
  ...api
}))

function pending<T>() {
  let finish!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    finish = resolve
  })
  return { promise, finish }
}

const state = useBotConnectorsStore.getState
const enable = (id: 'github' | 'google') => (config: BotConnectorsConfig) => ({
  ...config,
  [id]: { ...config[id], enabled: true }
})

describe('Bot connector ordering', () => {
  beforeEach(() => {
    resetBotConnectorsStoreForTests()
    vi.clearAllMocks()
    api.readBotConnectors.mockResolvedValue({ ok: true, data: emptyBotConnectorsConfig() })
    api.saveBotConnectors.mockImplementation(async (_slug: string, data: BotConnectorsConfig) => ({
      ok: true,
      data
    }))
  })

  it('rejects writes before the first successful read and ignores superseded reads', async () => {
    const stale = pending<unknown>()
    api.readBotConnectors
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
    const first = state().loadConfig('dev')
    expect((await state().saveConfig('dev', enable('github'))).ok).toBe(false)
    await state().loadConfig('dev', true)
    expect(state().configErrors.dev).toBe('offline')
    expect((await state().saveConfig('dev', enable('github'))).ok).toBe(false)
    expect(api.saveBotConnectors).not.toHaveBeenCalled()
    await state().loadConfig('dev', true)
    stale.finish({ ok: true, data: enable('google')(emptyBotConnectorsConfig()) })
    await first
    expect(state().configs.dev.google.enabled).toBe(false)
  })

  it('serializes one bot, keeps other bots independent and prevents refresh from undoing a save', async () => {
    await Promise.all([state().loadConfig('dev'), state().loadConfig('arch')])
    const stale = pending<unknown>()
    api.readBotConnectors.mockReturnValueOnce(stale.promise)
    const read = state().loadConfig('dev', true)
    const first = pending<unknown>()
    api.saveBotConnectors.mockReturnValueOnce(first.promise)
    const a = state().saveConfig('dev', enable('github'))
    const b = state().saveConfig('dev', enable('google'))
    await state().saveConfig('arch', enable('google'))
    await state().loadConfig('dev', true)
    expect(api.readBotConnectors).toHaveBeenCalledTimes(3)
    expect(api.saveBotConnectors).toHaveBeenCalledTimes(2)
    expect(state().saving.dev).toBe(true)
    expect(state().saving.arch).toBe(false)
    first.finish({ ok: true, data: enable('github')(emptyBotConnectorsConfig()) })
    await Promise.all([a, b])
    stale.finish({ ok: true, data: emptyBotConnectorsConfig() })
    await read
    expect(api.saveBotConnectors).toHaveBeenLastCalledWith(
      'dev',
      expect.objectContaining({
        github: expect.objectContaining({ enabled: true }),
        google: expect.objectContaining({ enabled: true })
      })
    )
    expect(state().configs.dev.github.enabled).toBe(true)
    expect(state().configs.dev.google.enabled).toBe(true)
    expect(state().configLoading.dev).toBe(false)
  })

  it('does not replay failed edits and rolls back to the last confirmed write', async () => {
    await state().loadConfig('dev')
    api.saveBotConnectors.mockResolvedValueOnce({ ok: false, message: 'denied' })
    const a = state().saveConfig('dev', enable('github'))
    const b = state().saveConfig('dev', enable('google'))
    expect(await a).toMatchObject({ ok: false, message: 'denied' })
    await b
    expect(state().configs.dev.github.enabled).toBe(false)
    expect(state().configs.dev.google.enabled).toBe(true)
    api.saveBotConnectors.mockResolvedValueOnce({ ok: false, message: 'denied' })
    await state().saveConfig('dev', enable('github'))
    expect(state().configs.dev.github.enabled).toBe(false)
    expect(state().configs.dev.google.enabled).toBe(true)
    expect(state().saving.dev).toBe(false)
  })

  it('ignores a stale host result and does not replace verified app status with a delayed probe', async () => {
    const stale = pending<unknown>()
    const current = pending<unknown>()
    api.listConnectorStatuses
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise)
    api.getComposioStatus.mockResolvedValueOnce({
      ok: true,
      data: { configured: true, accounts: [] }
    })
    const previous = state().loadStatuses()
    const latest = state().refreshConnectors()
    current.finish({ ok: true, data: [{ id: 'composio', connected: false }] })
    await latest
    stale.finish({ ok: false, message: 'stale' })
    await previous
    expect(state().statuses?.[0].connected).toBe(true)
    expect(state().statusesError).toBeNull()
    expect(api.listConnectorStatuses).toHaveBeenLastCalledWith(true)
  })

  it('keeps the newest Composio response and clears verification on refresh failure', async () => {
    const stale = pending<unknown>()
    const data = { configured: true, accounts: [] }
    api.getComposioStatus
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ok: true, data })
    const read = state().loadComposioStatus()
    await state().loadComposioStatus(true)
    stale.finish({ ok: false, message: 'old' })
    await read
    expect(state().composio).toEqual(data)
    api.getComposioStatus.mockResolvedValueOnce({ ok: false, message: 'offline' })
    await state().loadComposioStatus(true)
    expect(state().composio).toBeNull()
    expect(state().composioError).toBe('offline')
  })
})
