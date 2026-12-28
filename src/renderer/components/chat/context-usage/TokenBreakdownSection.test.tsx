import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { translateText } from '@/lib/i18n'
import type { ContextTokenBreakdown } from '../context-usage-estimator'
import { TOKEN_SEGMENT_META, TokenBreakdownSection } from './TokenBreakdownSection'

const restoreIntl = vi.hoisted(() => {
  const OriginalNumberFormat = Intl.NumberFormat
  function LocaleNumberFormat(locales?: string | string[], options?: Intl.NumberFormatOptions) {
    return new OriginalNumberFormat(locales === undefined ? 'en-US' : locales, options)
  }
  Intl.NumberFormat = LocaleNumberFormat as unknown as typeof Intl.NumberFormat
  return () => {
    Intl.NumberFormat = OriginalNumberFormat
  }
})
afterAll(() => restoreIntl())
afterEach(() => cleanup())

function sampleBreakdown(overrides: Partial<ContextTokenBreakdown> = {}): ContextTokenBreakdown {
  return {
    totalTokens: 100_000,
    estimated: false,
    segments: [
      { key: 'systemAndTools', tokens: 20_000, percent: 20 },
      { key: 'injectedContext', tokens: 0, percent: 0 },
      { key: 'skills', tokens: 5_000, percent: 5 },
      { key: 'userMessages', tokens: 10_000, percent: 10 },
      { key: 'toolCalls', tokens: 45_000, percent: 45 },
      { key: 'thinking', tokens: 15_000, percent: 15 },
      { key: 'assistantReply', tokens: 5_000, percent: 5 }
    ],
    ...overrides
  }
}

describe('TokenBreakdownSection', () => {
  it('renders only non-zero segments with donut arcs and legend values', () => {
    render(<TokenBreakdownSection breakdown={sampleBreakdown()} />)

    expect(screen.getByTestId('token-breakdown-section')).toBeInTheDocument()
    expect(screen.getByTestId('token-breakdown-donut')).toBeInTheDocument()
    expect(screen.getByText('System & tools')).toBeInTheDocument()
    expect(screen.getByText('Skill injection')).toBeInTheDocument()
    expect(screen.getByText('User messages')).toBeInTheDocument()
    expect(screen.getByText('Tool calls')).toBeInTheDocument()
    expect(screen.getByText('Model thinking')).toBeInTheDocument()
    expect(screen.getByText('Assistant reply')).toBeInTheDocument()
    expect(screen.queryByText('Injected context')).not.toBeInTheDocument()

    expect(document.querySelectorAll('[data-segment-arc]')).toHaveLength(6)
    expect(document.querySelector('[data-segment-row="toolCalls"]')).toHaveTextContent('45.0%')
    expect(document.querySelector('[data-segment-row="toolCalls"]')).toHaveTextContent('45K')
  })

  it('prefixes token counts with ≈ when breakdown is locally estimated', () => {
    render(<TokenBreakdownSection breakdown={sampleBreakdown({ estimated: true })} />)

    expect(document.querySelector('[data-segment-row="systemAndTools"]')).toHaveTextContent('≈20K')
  })

  it('highlights the hovered segment and dims sibling arcs', () => {
    render(<TokenBreakdownSection breakdown={sampleBreakdown()} />)

    const toolRow = document.querySelector('[data-segment-row="toolCalls"]') as HTMLElement
    const toolArc = document.querySelector('[data-segment-arc="toolCalls"]') as Element
    const userArc = document.querySelector('[data-segment-arc="userMessages"]') as Element

    fireEvent.mouseEnter(toolRow)
    expect(toolArc.getAttribute('class')).toContain('opacity-100')
    expect(userArc.getAttribute('class')).toContain('opacity-25')

    fireEvent.mouseLeave(toolRow)
    expect(userArc.getAttribute('class')).toContain('opacity-100')
  })

  it('renders nothing when totalTokens is zero or all segments are empty', () => {
    const { container } = render(
      <TokenBreakdownSection
        breakdown={{
          totalTokens: 0,
          estimated: false,
          segments: [{ key: 'systemAndTools', tokens: 0, percent: 0 }]
        }}
      />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('translates all 7 segment labels into zh-CN via zh-cn/chat.ts', () => {
    expect(translateText(TOKEN_SEGMENT_META.systemAndTools.label, 'zh-CN')).toBe('系统与工具定义')
    expect(translateText(TOKEN_SEGMENT_META.injectedContext.label, 'zh-CN')).toBe('注入内容')
    expect(translateText(TOKEN_SEGMENT_META.skills.label, 'zh-CN')).toBe('技能注入')
    expect(translateText(TOKEN_SEGMENT_META.userMessages.label, 'zh-CN')).toBe('用户消息')
    expect(translateText(TOKEN_SEGMENT_META.toolCalls.label, 'zh-CN')).toBe('工具调用')
    expect(translateText(TOKEN_SEGMENT_META.thinking.label, 'zh-CN')).toBe('模型思考')
    expect(translateText(TOKEN_SEGMENT_META.assistantReply.label, 'zh-CN')).toBe('模型回复')
  })
})
