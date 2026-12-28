import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UsageAnalyticsResponse } from '@/lib/usage-analytics'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import { UsageAnalyticsSection } from './usage-analytics-section'

const {
  mockFetchUsageAnalytics,
  mockSetUsageAccountIncluded,
  mockSetUsageAccountsIncluded,
  mockToastError
} = vi.hoisted(() => ({
  mockFetchUsageAnalytics: vi.fn(),
  mockSetUsageAccountIncluded: vi.fn(),
  mockSetUsageAccountsIncluded: vi.fn(),
  mockToastError: vi.fn()
}))

vi.mock('@/lib/usage-analytics', () => ({
  fetchUsageAnalytics: (...args: unknown[]) => mockFetchUsageAnalytics(...args),
  setUsageAccountIncluded: (...args: unknown[]) => mockSetUsageAccountIncluded(...args),
  setUsageAccountsIncluded: (...args: unknown[]) => mockSetUsageAccountsIncluded(...args)
}))

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn()
  }
}))

const SAMPLE_RESPONSE: UsageAnalyticsResponse = {
  updatedAtMs: new Date(2026, 11, 25, 18, 31).getTime(),
  trackingSince: '2026-11-25',
  range: '30d',
  accounts: [
    {
      accountId: 'codex:work',
      provider: 'codex',
      accountLabel: 'work@trellis.dev',
      source: 'merged',
      includedInOverview: true,
      sessions: 19,
      turns: 452,
      activeDays: 14,
      workingDurationMs: 7_200_000,
      tokens: {
        cached: 46_800_000,
        freshInput: 2_420_000,
        output: 380_000,
        reasoning: 112_000,
        total: 49_712_000
      },
      cost: {
        cached: 2.34,
        freshInput: 4.84,
        output: 3.8,
        reasoning: 0.42,
        total: 11.4
      },
      cacheSavedCost: 28.4,
      hasUnknownPricing: false,
      estimated: false,
      dailySeries: [{ date: '2026-12-25', tokens: 12_000_000, cost: 3.1, sessions: 5 }],
      models: [{ modelId: 'gpt-5.3-codex', tokens: 49_712_000, cacheHitRate: 0.951, cost: 11.4 }],
      projects: [
        {
          projectName: 'TrellisStudio',
          sessions: 13,
          turns: 348,
          tokens: 38_400_000,
          cost: 8.65,
          lastActiveAtMs: new Date(2026, 11, 25, 18, 0).getTime()
        }
      ]
    },
    {
      accountId: 'claude:personal',
      provider: 'claude',
      accountLabel: 'personal@gmail.com',
      source: 'trellis',
      includedInOverview: true,
      sessions: 6,
      turns: 90,
      activeDays: 4,
      workingDurationMs: 1_800_000,
      tokens: {
        cached: 2_000_000,
        freshInput: 800_000,
        output: 150_000,
        reasoning: 50_000,
        total: 3_000_000
      },
      cost: {
        cached: 0.2,
        freshInput: 0.8,
        output: 1.5,
        reasoning: 0.5,
        total: 3.0
      },
      cacheSavedCost: 2.1,
      hasUnknownPricing: false,
      estimated: false,
      dailySeries: [{ date: '2026-12-24', tokens: 3_000_000, cost: 3.0, sessions: 6 }],
      models: [{ modelId: 'claude-sonnet-4-6', tokens: 3_000_000, cacheHitRate: 0.714, cost: 3.0 }],
      projects: []
    }
  ]
}

describe('UsageAnalyticsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, language: 'en' } })
    mockFetchUsageAnalytics.mockResolvedValue({ success: true, data: SAMPLE_RESPONSE })
    mockSetUsageAccountIncluded.mockResolvedValue({
      success: true,
      data: { accountId: 'codex:work', includedInOverview: false }
    })
    mockSetUsageAccountsIncluded.mockResolvedValue({
      success: true,
      data: []
    })
  })

  it('renders overview KPIs, heatmap, token breakdown, and accounts list', async () => {
    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })

    expect(screen.getByTestId('kpi-estimated-cost')).toHaveTextContent('$14.40')
    expect(screen.getByTestId('usage-heatmap-matrix')).toBeInTheDocument()
    expect(screen.getByTestId('token-breakdown-list')).toBeInTheDocument()
    expect(screen.getByTestId('usage-account-row-codex:work')).toBeInTheDocument()
    expect(screen.getByTestId('usage-account-row-claude:personal')).toBeInTheDocument()
  })

  it('optimistically updates overview KPIs on switch toggle and persists preference', async () => {
    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })

    const codexRow = screen.getByTestId('usage-account-row-codex:work')
    const toggle = within(codexRow).getByRole('switch')
    fireEvent.click(toggle)

    // Immediately recomputed without waiting for a refetch
    expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('3.0M')
    expect(screen.getByTestId('kpi-estimated-cost')).toHaveTextContent('$3.00')
    expect(mockSetUsageAccountIncluded).toHaveBeenCalledWith('codex:work', false)
  })

  it('rolls back switch toggle and shows toast error when persistence fails', async () => {
    mockSetUsageAccountIncluded.mockResolvedValueOnce({
      success: false,
      error: 'Disk full'
    })

    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })

    const codexRow = screen.getByTestId('usage-account-row-codex:work')
    fireEvent.click(within(codexRow).getByRole('switch'))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Disk full')
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })
  })

  it('shows all-excluded banner and restores all accounts when clicked', async () => {
    const allOff: UsageAnalyticsResponse = {
      ...SAMPLE_RESPONSE,
      accounts: SAMPLE_RESPONSE.accounts.map((a) => ({ ...a, includedInOverview: false }))
    }
    mockFetchUsageAnalytics.mockResolvedValueOnce({ success: true, data: allOff })
    mockSetUsageAccountIncluded.mockResolvedValue({ success: true, data: {} })
    mockSetUsageAccountsIncluded.mockResolvedValue({ success: true, data: [] })

    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(
        screen.getByText('No accounts are currently included in the overview.')
      ).toBeInTheDocument()
    })
    expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('—')

    fireEvent.click(screen.getByRole('button', { name: 'Restore all' }))

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })
    expect(mockSetUsageAccountsIncluded).toHaveBeenCalledTimes(1)
    expect(mockSetUsageAccountsIncluded).toHaveBeenCalledWith([
      { accountId: 'codex:work', includedInOverview: true },
      { accountId: 'claude:personal', includedInOverview: true }
    ])
    expect(mockSetUsageAccountIncluded).not.toHaveBeenCalled()
  })

  it('rolls back restore all accounts when the batch write fails', async () => {
    const allOff: UsageAnalyticsResponse = {
      ...SAMPLE_RESPONSE,
      accounts: SAMPLE_RESPONSE.accounts.map((a) => ({ ...a, includedInOverview: false }))
    }
    mockFetchUsageAnalytics.mockResolvedValueOnce({ success: true, data: allOff })
    mockSetUsageAccountsIncluded.mockResolvedValueOnce({
      success: false,
      error: 'Batch write failed'
    })

    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(
        screen.getByText('No accounts are currently included in the overview.')
      ).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Restore all' }))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Batch write failed')
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('—')
    })
  })

  it('drills into single account on row click and returns to overview on Escape', async () => {
    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByTestId('usage-account-row-codex:work')).toBeInTheDocument()
    })

    const codexRow = screen.getByTestId('usage-account-row-codex:work')
    const drillBtn = within(codexRow).getAllByRole('button')[0]
    fireEvent.click(drillBtn)

    expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('49.7M')
    expect(screen.getByTestId('kpi-activity')).toHaveTextContent('19 sessions')
    expect(screen.getByText('gpt-5.3-codex')).toBeInTheDocument()
    expect(screen.getByText('TrellisStudio')).toBeInTheDocument()

    // Pressing Escape should return to overview and prevent default so SettingsWindow stays open.
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    window.dispatchEvent(escEvent)
    expect(escEvent.defaultPrevented).toBe(true)

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
      expect(screen.getByTestId('usage-account-row-claude:personal')).toBeInTheDocument()
    })
  })

  it('switches time ranges and triggers force refresh without clearing existing data', async () => {
    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByTestId('kpi-total-tokens')).toHaveTextContent('52.7M')
    })

    mockFetchUsageAnalytics.mockResolvedValueOnce({
      success: true,
      data: { ...SAMPLE_RESPONSE, range: '7d' }
    })

    fireEvent.click(screen.getByRole('radio', { name: '7d' }))

    await waitFor(() => {
      expect(mockFetchUsageAnalytics).toHaveBeenCalledWith('7d', false)
      expect(screen.getByTestId('usage-heatmap-7d')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage analytics' }))
    expect(mockFetchUsageAnalytics).toHaveBeenCalledWith('7d', true)
  })

  it('renders empty state when no usage accounts exist', async () => {
    mockFetchUsageAnalytics.mockResolvedValueOnce({
      success: true,
      data: { updatedAtMs: Date.now(), trackingSince: null, range: '30d', accounts: [] }
    })

    render(<UsageAnalyticsSection />)

    await waitFor(() => {
      expect(screen.getByText('No usage recorded yet')).toBeInTheDocument()
    })
  })
})
