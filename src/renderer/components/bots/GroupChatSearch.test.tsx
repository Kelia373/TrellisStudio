import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { BotGroupMessage } from '@/lib/bot-groups-api'
import { GroupChatSearch } from './GroupChatSearch'

const MESSAGES: BotGroupMessage[] = [
  {
    id: 'm1',
    groupId: 'g1',
    senderKind: 'owner',
    body: 'first deploy @reviewer',
    mentions: ['reviewer'],
    createdAt: 10
  },
  {
    id: 'm2',
    groupId: 'g1',
    senderKind: 'bot',
    senderSlug: 'writer',
    body: 'reply about BETA rollout',
    mentions: [],
    createdAt: 20
  },
  {
    id: 'm3',
    groupId: 'g1',
    senderKind: 'system',
    body: 'system note: beta failed',
    mentions: [],
    createdAt: 30
  }
]

describe('GroupChatSearch', () => {
  it('searches only the supplied loaded messages and states the loaded scope', () => {
    const onLocate = vi.fn()
    render(
      <GroupChatSearch
        messages={MESSAGES}
        awayFromLatest={false}
        onLocate={onLocate}
        onReturnToLatest={vi.fn()}
      />
    )

    expect(screen.getByTestId('group-chat-search-scope')).toHaveTextContent(
      'Loaded messages only (3)'
    )
    const input = screen.getByTestId('group-chat-search-input')
    fireEvent.change(input, { target: { value: 'BETA' } })

    expect(screen.getByTestId('group-chat-search-count')).toHaveTextContent('1 / 2')
    const results = screen.getByTestId('group-chat-search-results')
    expect(within(results).getByTestId('group-chat-search-result-m2')).toHaveTextContent(
      'reply about BETA rollout'
    )
    expect(within(results).getByTestId('group-chat-search-result-m3')).toHaveTextContent(
      'system note: beta failed'
    )
    expect(within(results).queryByTestId('group-chat-search-result-m1')).toBeNull()
    expect(onLocate).not.toHaveBeenCalled()
  })

  it('locates a clicked result and cycles matching results with next/prev/Enter', () => {
    const onLocate = vi.fn()
    render(
      <GroupChatSearch
        messages={MESSAGES}
        awayFromLatest={false}
        onLocate={onLocate}
        onReturnToLatest={vi.fn()}
      />
    )

    const input = screen.getByTestId('group-chat-search-input')
    fireEvent.change(input, { target: { value: 'beta' } })

    fireEvent.click(screen.getByTestId('group-chat-search-result-m2'))
    expect(onLocate).toHaveBeenLastCalledWith('m2')
    expect(screen.getByTestId('group-chat-search-result-m2')).toHaveAttribute(
      'aria-current',
      'true'
    )

    fireEvent.click(screen.getByTestId('group-chat-search-next'))
    expect(onLocate).toHaveBeenLastCalledWith('m3')
    expect(screen.getByTestId('group-chat-search-count')).toHaveTextContent('2 / 2')

    fireEvent.click(screen.getByTestId('group-chat-search-next'))
    expect(onLocate).toHaveBeenLastCalledWith('m2')
    expect(screen.getByTestId('group-chat-search-count')).toHaveTextContent('1 / 2')

    fireEvent.click(screen.getByTestId('group-chat-search-prev'))
    expect(onLocate).toHaveBeenLastCalledWith('m3')

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onLocate).toHaveBeenLastCalledWith('m3')
  })

  it('matches senders as well as bodies, is case-insensitive, and reports no matches in loaded range', () => {
    const onLocate = vi.fn()
    render(
      <GroupChatSearch
        messages={MESSAGES}
        awayFromLatest={false}
        onLocate={onLocate}
        onReturnToLatest={vi.fn()}
      />
    )

    const input = screen.getByTestId('group-chat-search-input')
    fireEvent.change(input, { target: { value: '@writer' } })
    expect(screen.getByTestId('group-chat-search-result-m2')).toBeInTheDocument()
    expect(screen.queryByTestId('group-chat-search-result-m1')).toBeNull()

    fireEvent.change(input, { target: { value: 'not-in-loaded-range' } })
    expect(screen.queryByTestId('group-chat-search-results')).toBeNull()
    expect(screen.getByTestId('group-chat-search-empty')).toHaveTextContent(
      'No matches in loaded messages.'
    )
    expect(screen.getByTestId('group-chat-search-scope')).toHaveTextContent(
      'Loaded messages only (3)'
    )
  })

  it('offers Return to latest only while the reader is away and invokes the callback', () => {
    const onReturnToLatest = vi.fn()
    const view = render(
      <GroupChatSearch
        messages={MESSAGES}
        awayFromLatest={false}
        onLocate={vi.fn()}
        onReturnToLatest={onReturnToLatest}
      />
    )
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()

    view.rerender(
      <GroupChatSearch
        messages={MESSAGES}
        awayFromLatest
        onLocate={vi.fn()}
        onReturnToLatest={onReturnToLatest}
      />
    )
    fireEvent.click(screen.getByTestId('group-chat-return-latest'))
    expect(onReturnToLatest).toHaveBeenCalledTimes(1)
  })
})
