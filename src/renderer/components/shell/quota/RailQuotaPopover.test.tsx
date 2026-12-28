import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type RailDensity, RailDensityProvider } from '@/components/shell/rail/rail-density'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import type { ProviderQuotaSummary } from './quota-summary'
import { RailQuotaPopover } from './RailQuotaPopover'
import type { QuotaOverviewState } from './use-quota-overview'

const mockOpenApp = vi.fn()
const mockUseQuotaOverview = vi.fn<() => QuotaOverviewState>()
let mockTouchPointer = false

vi.mock('@/stores/settings-modal-store', () => ({
  useSettingsModalStore: {
    getState: () => ({ openApp: mockOpenApp })
  }
}))

vi.mock('@/hooks/use-touch-primary-pointer', () => ({
  useTouchPrimaryPointer: () => mockTouchPointer
}))

vi.mock('@/lib/agents/agent-icon-catalog', () => ({
  useAgentIconCatalog: () => ({ byKey: () => undefined })
}))

vi.mock('./use-quota-overview', () => ({
  useQuotaOverview: () => mockUseQuotaOverview()
}))

const SAMPLE_PROVIDERS: ProviderQuotaSummary[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    iconKey: 'acp:antigravity-acp',
    loading: false,
    refreshing: false,
    error: null,
    activeAccount: {
      id: 'ag-1',
      name: 'kelicrush37@gmail.com',
      isDefault: true,
      plan: 'Pro',
      tone: 'ok',
      statusLabel: 'Signed in',
      usageStatus: 'ok',
      checkedAt: Date.now() - 120_000,
      windows: [
        {
          id: 'gem-wk',
          label: 'Gemini · Weekly',
          shortLabel: 'Gemini Wk',
          usedPercent: 23,
          tone: 'normal',
          resetsAt: null,
          resetLabel: 'Resets in 5d 19h'
        },
        {
          id: 'gem-5h',
          label: 'Gemini · 5h',
          shortLabel: 'Gemini 5h',
          usedPercent: 6,
          tone: 'normal',
          resetsAt: null,
          resetLabel: 'Resets in 4h 42m'
        }
      ],
      primaryWindow: {
        id: 'gem-wk',
        label: 'Gemini · Weekly',
        shortLabel: 'Gemini Wk',
        usedPercent: 23,
        tone: 'normal',
        resetsAt: null,
        resetLabel: 'Resets in 5d 19h'
      }
    },
    savedAccounts: [
      {
        id: 'ag-2',
        name: 'backup@gmail.com',
        isDefault: false,
        plan: null,
        tone: 'unknown',
        statusLabel: 'Usage unknown: not checked yet',
        usageStatus: 'not_checked',
        checkedAt: null,
        windows: [],
        primaryWindow: null
      }
    ],
    primaryWindow: {
      id: 'gem-wk',
      label: 'Gemini · Weekly',
      shortLabel: 'Gemini Wk',
      usedPercent: 23,
      tone: 'normal',
      resetsAt: null,
      resetLabel: 'Resets in 5d 19h'
    },
    nearestReset: 'Resets in 4h 42m',
    lastChecked: Date.now() - 120_000,
    statusLabel: 'Active',
    tone: 'normal'
  },
  {
    id: 'claude',
    name: 'Claude Code',
    iconKey: 'acp:claude-acp',
    loading: false,
    refreshing: false,
    error: null,
    activeAccount: {
      id: 'c-1',
      name: 'Work',
      isDefault: true,
      plan: 'Max',
      tone: 'warning',
      statusLabel: 'Signed in',
      usageStatus: 'ok',
      checkedAt: Date.now() - 60_000,
      windows: [
        {
          id: 'session',
          label: '5-hour',
          shortLabel: '5h',
          usedPercent: 82,
          tone: 'warning',
          resetsAt: null,
          resetLabel: 'Resets in 2h 10m'
        }
      ],
      primaryWindow: {
        id: 'session',
        label: '5-hour',
        shortLabel: '5h',
        usedPercent: 82,
        tone: 'warning',
        resetsAt: null,
        resetLabel: 'Resets in 2h 10m'
      }
    },
    savedAccounts: [],
    primaryWindow: {
      id: 'session',
      label: '5-hour',
      shortLabel: '5h',
      usedPercent: 82,
      tone: 'warning',
      resetsAt: null,
      resetLabel: 'Resets in 2h 10m'
    },
    nearestReset: 'Resets in 2h 10m',
    lastChecked: Date.now() - 60_000,
    statusLabel: 'Active',
    tone: 'warning'
  },
  {
    id: 'codex',
    name: 'Codex',
    iconKey: 'acp:codex-acp',
    loading: false,
    refreshing: false,
    error: null,
    activeAccount: null,
    savedAccounts: [],
    primaryWindow: null,
    nearestReset: null,
    lastChecked: null,
    statusLabel: 'No accounts',
    tone: 'muted'
  }
]

function makeState(overrides: Partial<QuotaOverviewState> = {}): QuotaOverviewState {
  return {
    providers: SAMPLE_PROVIDERS,
    trigger: {
      percent: 18,
      usedPercent: 82,
      providerName: 'Claude Code',
      tone: 'warning'
    },
    refreshing: false,
    status: 'ready' as const,
    displayMode: 'remaining',
    density: 'detailed',
    toggleDisplayMode: vi.fn(),
    setDensity: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    refreshProvider: vi.fn().mockResolvedValue(undefined),
    ...overrides
  }
}

function renderPopover(density: RailDensity = 'expanded') {
  return render(
    <TooltipProvider>
      <RailDensityProvider density={density}>
        <RailQuotaPopover />
      </RailDensityProvider>
    </TooltipProvider>
  )
}

describe('RailQuotaPopover', () => {
  const originalInnerWidth = window.innerWidth

  beforeEach(() => {
    mockOpenApp.mockReset()
    mockTouchPointer = false
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true })
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockUseQuotaOverview.mockReturnValue(makeState())
  })

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      value: originalInnerWidth,
      configurable: true
    })
    vi.useRealTimers()
  })

  it('shows ring + tightest percentage when expanded and icon-only when collapsed', () => {
    const { rerender } = renderPopover('expanded')
    const trigger = screen.getByTestId('rail-quota-trigger')
    expect(trigger).toHaveTextContent('18%')

    rerender(
      <TooltipProvider>
        <RailDensityProvider density="collapsed">
          <RailQuotaPopover />
        </RailDensityProvider>
      </TooltipProvider>
    )
    expect(screen.getByTestId('rail-quota-trigger')).not.toHaveTextContent('18%')
  })

  it('opens Level-1 menu on click and reveals bottom-aligned Level-2 flyout on row hover', () => {
    const state = makeState()
    mockUseQuotaOverview.mockReturnValue(state)
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    expect(screen.getByTestId('quota-popover-l1')).toBeInTheDocument()
    expect(screen.getByText('Antigravity')).toBeInTheDocument()
    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getByText('Codex')).toBeInTheDocument()

    // Hover Antigravity row to open Level-2 flyout
    fireEvent.mouseEnter(screen.getByTestId('quota-provider-row-antigravity'))
    const flyoutShell = screen.getByTestId('quota-flyout-shell')
    expect(flyoutShell.className).toContain('bottom-0')
    expect(screen.getByTestId('quota-flyout-antigravity')).toBeInTheDocument()
    expect(screen.getByText('kelicrush37@gmail.com')).toBeInTheDocument()
    expect(screen.getByText('backup@gmail.com')).toBeInTheDocument()

    expect(screen.getByText('Usage unknown: not checked yet')).toBeInTheDocument()
  })

  it('toggles Remaining/Used, Detailed/Compact, and opens provider settings on Manage accounts', () => {
    const state = makeState()
    mockUseQuotaOverview.mockReturnValue(state)
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    fireEvent.click(screen.getByTestId('quota-mode-toggle'))
    expect(state.toggleDisplayMode).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('quota-density-compact'))
    expect(state.setDensity).toHaveBeenCalledWith('compact')

    fireEvent.click(screen.getByTestId('quota-manage-accounts'))
    expect(mockOpenApp).toHaveBeenCalledWith('provider')
  })

  it('shows a loading placeholder while every usage source is still loading', () => {
    mockUseQuotaOverview.mockReturnValue(
      makeState({
        providers: [],
        status: 'loading',
        trigger: { percent: null, usedPercent: null, providerName: null, tone: 'muted' }
      })
    )
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    expect(screen.getByTestId('quota-popover-loading')).toHaveTextContent('Loading usage…')
    expect(screen.getByTestId('quota-popover-loading')).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByTestId('quota-provider-row-antigravity')).not.toBeInTheDocument()
  })

  it('shows an empty placeholder when no provider has a bound account', () => {
    mockUseQuotaOverview.mockReturnValue(
      makeState({
        providers: [],
        status: 'empty',
        trigger: { percent: null, usedPercent: null, providerName: null, tone: 'muted' }
      })
    )
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    expect(screen.getByTestId('quota-popover-empty')).toHaveTextContent('No accounts connected')
    expect(screen.getByTestId('quota-popover-empty')).toHaveTextContent(
      'Sign in to an account to see usage here.'
    )
    expect(screen.getByTestId('quota-manage-accounts')).toBeInTheDocument()
  })

  it('shows a temporary failure with Try again and retries all usage sources', () => {
    const refreshAll = vi.fn().mockResolvedValue(undefined)
    mockUseQuotaOverview.mockReturnValue(
      makeState({
        providers: [],
        status: 'error',
        trigger: { percent: null, usedPercent: null, providerName: null, tone: 'muted' },
        refreshAll
      })
    )
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    expect(screen.getByTestId('quota-popover-error')).toHaveTextContent(
      'Usage is not available right now.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refreshAll).toHaveBeenCalledWith(true)
  })

  it('drills down inline on touch devices with a Back button', () => {
    mockTouchPointer = true
    mockUseQuotaOverview.mockReturnValue(makeState())
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    fireEvent.click(screen.getByTestId('quota-provider-row-antigravity'))

    expect(screen.getByTestId('quota-flyout-antigravity')).toBeInTheDocument()
    expect(screen.queryByTestId('quota-popover-l1')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Back to all agents' }))
    expect(screen.getByTestId('quota-popover-l1')).toBeInTheDocument()
  })

  it('expands inline without clipping when viewport is 741–940px wide', () => {
    Object.defineProperty(window, 'innerWidth', { value: 840, configurable: true })
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    fireEvent.mouseEnter(screen.getByTestId('quota-provider-row-antigravity'))
    expect(screen.queryByTestId('quota-flyout-shell')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quota-provider-row-antigravity'))
    expect(screen.getByTestId('quota-inline-detail-antigravity')).toBeInTheDocument()
    expect(screen.getByTestId('quota-flyout-antigravity')).toBeInTheDocument()
    expect(screen.queryByTestId('quota-flyout-shell')).not.toBeInTheDocument()

    // Clicking the same row again collapses it.
    fireEvent.click(screen.getByTestId('quota-provider-row-antigravity'))
    expect(screen.queryByTestId('quota-inline-detail-antigravity')).not.toBeInTheDocument()
  })

  it('pins the side flyout on click so mouse leave does not dismiss it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    const row = screen.getByTestId('quota-provider-row-antigravity')
    fireEvent.click(row)
    expect(row).toHaveAttribute('data-pinned', 'true')
    expect(screen.getByTestId('quota-flyout-shell')).toBeInTheDocument()

    fireEvent.mouseLeave(row)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(screen.getByTestId('quota-flyout-shell')).toBeInTheDocument()

    // Clicking again unpins and closes the side flyout.
    fireEvent.click(row)
    expect(row).not.toHaveAttribute('data-pinned')
    expect(row).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => {
      expect(screen.queryByTestId('quota-flyout-shell')).not.toBeInTheDocument()
    })
  })

  it('translates dynamic refresh and short window labels in zh-CN', () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, language: 'zh-CN' },
      isLoaded: true
    })
    renderPopover('expanded')

    fireEvent.click(screen.getByTestId('rail-quota-trigger'))
    expect(screen.getByText('Gemini · 每周')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('quota-provider-row-antigravity'))
    expect(screen.getByRole('button', { name: '刷新 Antigravity 使用量' })).toBeInTheDocument()
    expect(screen.getByText(/更新于 \d+ 分钟前/)).toBeInTheDocument()
  })
})
