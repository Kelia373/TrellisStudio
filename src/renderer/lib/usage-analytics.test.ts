import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getJson: vi.fn(),
  putJson: vi.fn(),
  isTauriContext: vi.fn(() => true)
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/lib/ipc/http', () => ({
  getJson: mocks.getJson,
  putJson: mocks.putJson
}))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: mocks.isTauriContext }))

import {
  fetchUsageAnalytics,
  setUsageAccountIncluded,
  setUsageAccountsIncluded,
  type UsageAnalyticsResponse
} from './usage-analytics'

const RESPONSE: UsageAnalyticsResponse = {
  updatedAtMs: 1_700_000_000_000,
  trackingSince: '2026-01-01',
  range: '30d',
  accounts: []
}

describe('usage-analytics transport parity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauriContext.mockReturnValue(true)
  })

  it('desktop fetches through the Rust usage_analytics_get command (real JSON, no relative fetch)', async () => {
    mocks.invoke.mockResolvedValueOnce({ success: true, data: RESPONSE })
    await expect(fetchUsageAnalytics('7d', true)).resolves.toEqual({
      success: true,
      data: RESPONSE
    })
    expect(mocks.invoke).toHaveBeenCalledWith('usage_analytics_get', { range: '7d', force: true })
    expect(mocks.getJson).not.toHaveBeenCalled()
  })

  it('desktop defaults the range to 30d and force to false', async () => {
    mocks.invoke.mockResolvedValueOnce({ success: true, data: RESPONSE })
    await fetchUsageAnalytics()
    expect(mocks.invoke).toHaveBeenCalledWith('usage_analytics_get', {
      range: '30d',
      force: false
    })
  })

  it('desktop persists overview inclusion through usage_analytics_set_preference', async () => {
    const preference = { accountId: 'claude:default', includedInOverview: false }
    mocks.invoke.mockResolvedValueOnce({ success: true, data: preference })
    await expect(setUsageAccountIncluded('claude:default', false)).resolves.toEqual({
      success: true,
      data: preference
    })
    expect(mocks.invoke).toHaveBeenCalledWith('usage_analytics_set_preference', {
      accountId: 'claude:default',
      includedInOverview: false
    })
    expect(mocks.putJson).not.toHaveBeenCalled()
  })

  it('desktop maps an invoke rejection to a structured IpcResult failure', async () => {
    mocks.invoke.mockRejectedValueOnce(new Error('command failed'))
    await expect(fetchUsageAnalytics()).resolves.toEqual({
      success: false,
      error: 'command failed',
      code: 'INVOKE_ERROR'
    })
  })

  it('web keeps using the same-origin HTTP facade with query/body shapes unchanged', async () => {
    mocks.isTauriContext.mockReturnValue(false)
    mocks.getJson.mockResolvedValueOnce({ success: true, data: RESPONSE })
    await fetchUsageAnalytics('90d', true)
    expect(mocks.getJson).toHaveBeenCalledWith('/api/usage-analytics?range=90d&force=true')
    expect(mocks.invoke).not.toHaveBeenCalled()

    const preference = { accountId: 'claude:default', includedInOverview: true }
    mocks.putJson.mockResolvedValueOnce({ success: true, data: preference })
    await setUsageAccountIncluded('claude:default', true)
    expect(mocks.putJson).toHaveBeenCalledWith('/api/usage-analytics/preferences', {
      accountId: 'claude:default',
      includedInOverview: true
    })

    const preferences = [
      { accountId: 'claude:default', includedInOverview: true },
      { accountId: 'codex:work', includedInOverview: true }
    ]
    mocks.putJson.mockResolvedValueOnce({ success: true, data: preferences })
    await setUsageAccountsIncluded(preferences)
    expect(mocks.putJson).toHaveBeenCalledWith('/api/usage-analytics/preferences/batch', {
      preferences
    })
  })

  it('desktop persists a batch through usage_analytics_set_preferences', async () => {
    const preferences = [
      { accountId: 'claude:default', includedInOverview: true },
      { accountId: 'codex:work', includedInOverview: true }
    ]
    mocks.invoke.mockResolvedValueOnce({ success: true, data: preferences })
    await expect(setUsageAccountsIncluded(preferences)).resolves.toEqual({
      success: true,
      data: preferences
    })
    expect(mocks.invoke).toHaveBeenCalledWith('usage_analytics_set_preferences', {
      preferences
    })
  })
})
