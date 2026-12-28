import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { UsageRange } from '@/lib/usage-analytics'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import type { AggregatedUsageView, HeatmapCell } from './aggregation'
import {
  computeIntensityBarHeightPct,
  resolveAxisDateTicks,
  resolveIntensityDensity,
  UsageDataPlane
} from './UsageDataPlane'

function makeCells(
  count: number,
  activeMap: Record<number, Partial<HeatmapCell>> = {}
): HeatmapCell[] {
  const end = new Date(2026, 11, 26)
  const cells: HeatmapCell[] = []
  for (let i = 0; i < count; i += 1) {
    const day = new Date(end.getTime() - (count - 1 - i) * 86_400_000)
    const y = day.getFullYear()
    const m = String(day.getMonth() + 1).padStart(2, '0')
    const d = String(day.getDate()).padStart(2, '0')
    const override = activeMap[i]
    cells.push({
      date: `${y}-${m}-${d}`,
      tokens: override?.tokens ?? 0,
      cost: override?.cost ?? null,
      sessions: override?.sessions ?? 0,
      level: override?.level ?? 0
    })
  }
  return cells
}

function makeView(
  heatmap: HeatmapCell[],
  overrides: Partial<AggregatedUsageView> = {}
): AggregatedUsageView {
  return {
    scope: 'overview',
    selectedAccount: null,
    hasNoAccounts: false,
    allExcluded: false,
    totalAccounts: 2,
    includedAccounts: 2,
    tokens: {
      cached: 279_400_000,
      freshInput: 5_700_000,
      output: 382_100,
      reasoning: 20_500,
      total: 285_502_600
    },
    cost: {
      cached: 0,
      freshInput: 0.58,
      output: 0,
      reasoning: 0,
      total: 0.58
    },
    cacheSavedCost: 12,
    cacheHitRate: 98.0,
    hasUnknownPricing: false,
    estimated: false,
    sessions: 86,
    turns: 2068,
    activeDays: 9,
    rangeDays: 30,
    dailyAverageTokens: 31_700_000,
    peakDay: { date: '2026-12-19', tokens: 131_000_000 },
    workingDurationMs: 3_600_000,
    segments: [
      { key: 'cached', tokens: 279_400_000, ratio: 0.979, cost: 0 },
      { key: 'freshInput', tokens: 5_700_000, ratio: 0.02, cost: 0.58 },
      { key: 'output', tokens: 382_100, ratio: 0.001, cost: 0 },
      { key: 'reasoning', tokens: 20_500, ratio: 0, cost: 0 }
    ],
    heatmap,
    ...overrides
  }
}

describe('UsageDataPlane helpers', () => {
  it('selects full-width density tiers across 7d, 30d, 90d, and extended all-time spans', () => {
    expect(resolveIntensityDensity(7).tier).toBe('week')
    expect(resolveIntensityDensity(30).tier).toBe('month')
    expect(resolveIntensityDensity(35).tier).toBe('month')
    expect(resolveIntensityDensity(90).tier).toBe('quarter')
    expect(resolveIntensityDensity(91).tier).toBe('quarter')
    expect(resolveIntensityDensity(182).tier).toBe('extended')
  })

  it('scales non-zero bar heights monotonically with a visible floor under power-law spikes', () => {
    expect(computeIntensityBarHeightPct(0, 131_000_000)).toBe(0)
    expect(computeIntensityBarHeightPct(100, 0)).toBe(0)

    const peak = computeIntensityBarHeightPct(131_000_000, 131_000_000)
    const medium = computeIntensityBarHeightPct(20_000_000, 131_000_000)
    const tiny = computeIntensityBarHeightPct(300_000, 131_000_000)

    expect(peak).toBe(100)
    expect(medium).toBeGreaterThan(tiny)
    expect(medium).toBeLessThan(peak)
    expect(tiny).toBe(12)
  })

  it('produces evenly distributed date axis ticks by span length', () => {
    const seven = makeCells(7)
    expect(resolveAxisDateTicks(seven)).toHaveLength(7)

    const thirtyFive = makeCells(35)
    const ticks35 = resolveAxisDateTicks(thirtyFive)
    expect(ticks35).toHaveLength(3)
    expect(ticks35[0].date).toBe(thirtyFive[0].date)
    expect(ticks35[2].date).toBe(thirtyFive[34].date)

    const ninetyOne = makeCells(91)
    const ticks91 = resolveAxisDateTicks(ninetyOne)
    expect(ticks91).toHaveLength(4)
    expect(ticks91[0].date).toBe(ninetyOne[0].date)
    expect(ticks91[3].date).toBe(ninetyOne[90].date)
  })
})

describe('UsageDataPlane component', () => {
  beforeEach(() => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS, language: 'zh-CN' } })
  })

  it.each<{ range: UsageRange; days: number; testId: string; density: string; axisCount: number }>([
    { range: '7d', days: 7, testId: 'usage-heatmap-7d', density: 'week', axisCount: 7 },
    { range: '30d', days: 35, testId: 'usage-heatmap-matrix', density: 'month', axisCount: 3 },
    { range: '90d', days: 91, testId: 'usage-heatmap-matrix', density: 'quarter', axisCount: 4 },
    { range: 'all', days: 182, testId: 'usage-heatmap-matrix', density: 'extended', axisCount: 4 }
  ])('fills full width with adaptive density for $range ($days days)', ({
    range,
    days,
    testId,
    density,
    axisCount
  }) => {
    const cells = makeCells(days, {
      [days - 1]: { tokens: 131_000_000, cost: 0.58, sessions: 15, level: 4 },
      [days - 3]: { tokens: 12_000_000, cost: 0.12, sessions: 4, level: 2 }
    })

    render(<UsageDataPlane view={makeView(cells)} range={range} />)

    const track = screen.getByTestId(testId)
    expect(track).toHaveAttribute('data-density', density)
    expect(track).toHaveClass('w-full')

    const buttons = within(track).getAllByRole('button')
    expect(buttons).toHaveLength(days)
    for (const button of buttons) {
      expect(button).toHaveClass('flex-1')
    }

    const axis = screen.getByTestId('usage-heatmap-axis')
    expect(axis.children).toHaveLength(axisCount)
  })

  it('shows live single-day readout on hover and supports roving keyboard arrow navigation', () => {
    const cells = makeCells(30, {
      28: { tokens: 18_500_000, cost: 0.24, sessions: 6, level: 2 },
      29: { tokens: 131_000_000, cost: 0.58, sessions: 15, level: 4 }
    })

    render(<UsageDataPlane view={makeView(cells)} range="30d" />)

    const track = screen.getByTestId('usage-heatmap-matrix')
    const buttons = within(track).getAllByRole('button')
    const lastBtn = buttons[29]
    const prevBtn = buttons[28]

    // Roving tabindex: only the active/last day is in the initial tab order
    expect(lastBtn).toHaveAttribute('tabindex', '0')
    expect(prevBtn).toHaveAttribute('tabindex', '-1')

    // Hover displays exact single-day tooltip + readout and stays stable until pointer leaves track
    fireEvent.mouseEnter(prevBtn)
    const tooltip = screen.getByTestId('usage-heatmap-tooltip')
    expect(tooltip).toHaveAttribute('role', 'tooltip')
    expect(tooltip).toHaveTextContent('12月25日')
    expect(tooltip).toHaveTextContent('18.5M')
    expect(tooltip).toHaveTextContent('$0.24')
    expect(tooltip).toHaveTextContent('6')
    expect(prevBtn).toHaveAttribute('aria-describedby', tooltip.id)
    expect(screen.getByTestId('usage-heatmap-readout')).toHaveTextContent(
      '12月25日 · 18.5M tokens · $0.24 · 6 会话'
    )
    fireEvent.mouseLeave(track)
    expect(screen.queryByTestId('usage-heatmap-tooltip')).not.toBeInTheDocument()
    expect(screen.queryByTestId('usage-heatmap-readout')).not.toBeInTheDocument()

    // Keyboard focus + ArrowLeft moves focus and updates readout
    fireEvent.focus(lastBtn)
    expect(screen.getByTestId('usage-heatmap-readout')).toHaveTextContent(
      '12月26日 · 131.0M tokens · $0.58 · 15 会话'
    )

    fireEvent.keyDown(lastBtn, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(prevBtn)
    expect(prevBtn).toHaveAttribute('tabindex', '0')
    expect(lastBtn).toHaveAttribute('tabindex', '-1')
    expect(screen.getByTestId('usage-heatmap-readout')).toHaveTextContent(
      '12月25日 · 18.5M tokens · $0.24 · 6 会话'
    )

    fireEvent.keyDown(prevBtn, { key: 'Home' })
    expect(document.activeElement).toBe(buttons[0])

    fireEvent.keyDown(buttons[0], { key: 'End' })
    expect(document.activeElement).toBe(lastBtn)
  })

  it('renders baseline stubs safely when all accounts are excluded', () => {
    const cells = makeCells(35)
    render(<UsageDataPlane view={makeView(cells, { allExcluded: true })} range="30d" />)

    const track = screen.getByTestId('usage-heatmap-matrix')
    const buttons = within(track).getAllByRole('button')
    expect(buttons).toHaveLength(35)

    for (const button of buttons) {
      const bar = button.querySelector('span')
      expect(bar).not.toBeNull()
      expect(bar?.style.height).toBe('')
    }
  })
})
