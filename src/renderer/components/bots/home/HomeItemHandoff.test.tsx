import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { needsYouCount } from '@/lib/bot-items-api'
import type { BotHomeItem, BotNameLookup } from './bot-home-types'
import { HomeItemDetailView } from './HomeItemDetailView'
import { HomeItemRow } from './HomeItemRow'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

const botNames: BotNameLookup = new Map([
  ['arch', '架构Bot'],
  ['writer', '写作Bot']
])

const handedOffChild: BotHomeItem = {
  id: 'child-1',
  number: 12,
  title: '完成子任务',
  status: 'done',
  parentItemId: 3,
  handoffToBotSlug: 'arch',
  events: [],
  createdAt: 1,
  updatedAt: 2,
  links: []
}

afterEach(cleanup)

describe('handed-off child item labels', () => {
  it('renders 已转交 @Bot in a HomeItemRow', () => {
    render(<HomeItemRow item={handedOffChild} botNames={botNames} />)

    const badge = screen.getByTestId('bot-home-item-handoff-child-1')
    expect(badge).toHaveTextContent('已转交 @架构Bot')
  })

  it('renders 已转交 @Bot in HomeItemDetailView', () => {
    render(<HomeItemDetailView item={handedOffChild} botNames={botNames} onBack={() => {}} />)

    const badge = screen.getByTestId('bot-home-item-handoff-child-1')
    expect(badge).toHaveTextContent('已转交 @架构Bot')
  })

  it('keeps handed-off child items out of owner needs_you counts', () => {
    const base = {
      botSlug: 'writer',
      title: 'Item',
      doneMeans: '',
      description: '',
      links: [],
      createdAt: 1,
      updatedAt: 1
    }
    expect(
      needsYouCount([
        {
          ...base,
          id: 'handed-off',
          status: 'needs_you',
          parentItemId: 3,
          handoffToBotSlug: 'arch'
        },
        { ...base, id: 'plain-child', status: 'needs_you', parentItemId: 3 },
        { ...base, id: 'owner-ask', status: 'needs_you' }
      ])
    ).toBe(2)
  })
})
