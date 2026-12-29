import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { needsYouCount } from '@/lib/bot-items-api'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import type { BotHomeEvent, BotHomeItem, BotNameLookup } from './bot-home-types'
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

beforeEach(() => {
  useBotWorkspaceStore.setState({ bots: [], loaded: true })
})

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

  it('resolves @slug handoff pills, event authors and comment mentions from the bot workspace store', () => {
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'bot-3', name: '架构Bot', avatar: null } as never],
      loaded: true
    })
    const events: BotHomeEvent[] = [
      {
        id: 'evt-comment',
        authorKind: 'bot',
        authorSlug: 'bot-3',
        kind: 'comment',
        body: '请 @bot-3 复核这个方案',
        createdAt: 10
      }
    ]
    const item: BotHomeItem = {
      ...handedOffChild,
      id: 'child-store',
      handoffToBotSlug: 'bot-3',
      events
    }
    const { unmount } = render(
      <HomeItemDetailView item={item} botNames={new Map()} onBack={() => {}} />
    )

    expect(screen.getByTestId('bot-home-item-handoff-child-store')).toHaveTextContent(
      '已转交 @架构Bot'
    )
    expect(screen.getByTestId('bot-home-item-event-child-store-evt-comment')).toHaveTextContent(
      '请 @架构Bot 复核这个方案'
    )
    expect(screen.getByTestId('bot-home-item-event-child-store-evt-comment')).toHaveTextContent(
      '架构Bot'
    )
    expect(screen.queryByText(/@bot-3/)).toBeNull()
    unmount()

    render(<HomeItemRow item={item} botNames={new Map()} />)
    expect(screen.getByTestId('bot-home-item-handoff-child-store')).toHaveTextContent(
      '已转交 @架构Bot'
    )
  })

  it('falls back to the slug only when the bot no longer exists', () => {
    const item: BotHomeItem = { ...handedOffChild, id: 'child-gone', handoffToBotSlug: 'bot-9' }
    render(<HomeItemDetailView item={item} botNames={new Map()} onBack={() => {}} />)
    expect(screen.getByTestId('bot-home-item-handoff-child-gone')).toHaveTextContent(
      '已转交 @bot-9'
    )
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
