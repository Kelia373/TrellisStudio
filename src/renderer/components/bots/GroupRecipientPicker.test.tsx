import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type GroupRecipientPreference, previewGroupRecipients } from '@/lib/bot-group-recipients'
import type { BotGroup } from '@/lib/bot-groups-api'
import { GroupRecipientPicker } from './GroupRecipientPicker'

const BOTS = [
  { slug: 'writer', name: 'Writer' },
  { slug: 'reviewer', name: 'Reviewer' }
]

function makeGroup(memberSlugs: string[] = ['writer', 'reviewer']): BotGroup {
  return {
    id: 'g1',
    slug: 'crew',
    name: 'Review crew',
    description: 'Ship together',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: memberSlugs.map((botSlug) => ({ groupId: 'g1', botSlug, joinedAt: 1 }))
  }
}

interface HarnessProps {
  group?: BotGroup
  preference: GroupRecipientPreference
  body?: string
  onChange?: (next: GroupRecipientPreference) => void
}

function Harness({ group = makeGroup(), preference, body = '', onChange }: HarnessProps) {
  const [current, setCurrent] = useState(preference)
  const preview = previewGroupRecipients(group, BOTS, body, current)
  return (
    <GroupRecipientPicker
      group={group}
      bots={BOTS}
      preference={current}
      preview={preview}
      onChange={(next) => {
        setCurrent(next)
        onChange?.(next)
      }}
    />
  )
}

afterEach(() => {
  cleanup()
})

describe('GroupRecipientPicker', () => {
  it('selects a member from a non-selected mode and reflects aria-pressed', () => {
    const onChange = vi.fn()
    render(<Harness preference={{ mode: 'mentions', selected: [] }} onChange={onChange} />)

    expect(screen.getByTestId('recipient-mode-mentions')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('recipient-toggle-writer')).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(screen.getByTestId('recipient-toggle-writer'))

    expect(onChange).toHaveBeenCalledWith({ mode: 'selected', selected: ['writer'] })
    expect(screen.getByTestId('recipient-mode-mentions')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('recipient-toggle-writer')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('recipient-toggle-reviewer')).toHaveAttribute('aria-pressed', 'false')
  })

  it('deselects the last member without leaving selected mode and preserves selection across mode switches', () => {
    const onChange = vi.fn()
    const { unmount } = render(
      <Harness preference={{ mode: 'selected', selected: ['writer'] }} onChange={onChange} />
    )

    fireEvent.click(screen.getByTestId('recipient-toggle-writer'))

    expect(onChange).toHaveBeenLastCalledWith({ mode: 'selected', selected: [] })
    expect(screen.getByTestId('recipient-toggle-writer')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('recipient-mode-mentions')).toHaveAttribute('aria-pressed', 'false')
    unmount()

    const onChangeAll = vi.fn()
    render(
      <Harness preference={{ mode: 'selected', selected: ['writer'] }} onChange={onChangeAll} />
    )
    fireEvent.click(screen.getByTestId('recipient-mode-all'))
    expect(onChangeAll).toHaveBeenLastCalledWith({ mode: 'all', selected: ['writer'] })
    expect(screen.getByTestId('recipient-mode-all')).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByTestId('recipient-mode-mentions'))
    expect(onChangeAll).toHaveBeenLastCalledWith({
      mode: 'mentions',
      selected: ['writer']
    })
  })

  it('renders preview targets, all-members preview, empty state, and the error alert', () => {
    let view = render(
      <Harness preference={{ mode: 'mentions', selected: [] }} body="hello @writer" />
    )

    const preview = screen.getByTestId('group-recipient-preview')
    expect(preview).toHaveAttribute('data-recipient-mode', 'mentions')
    expect(preview).toHaveTextContent('Only @mentions preview:')
    expect(screen.getByTestId('recipient-preview-writer')).toHaveTextContent('@writer')
    expect(screen.getByTestId('recipient-preview-writer')).toHaveTextContent('Writer')
    expect(screen.queryByTestId('recipient-preview-reviewer')).toBeNull()
    expect(screen.queryByTestId('group-recipient-error')).toBeNull()
    view.unmount()

    view = render(<Harness preference={{ mode: 'all', selected: [] }} body="standup" />)
    expect(screen.getByTestId('group-recipient-preview')).toHaveAttribute(
      'data-recipient-mode',
      'all'
    )
    expect(screen.getByTestId('group-recipient-preview')).toHaveTextContent('All members preview:')
    expect(screen.getByTestId('recipient-preview-writer')).toBeInTheDocument()
    expect(screen.getByTestId('recipient-preview-reviewer')).toHaveTextContent('Reviewer')
    view.unmount()

    render(<Harness preference={{ mode: 'selected', selected: [] }} body="standup" />)
    expect(screen.getByTestId('group-recipient-preview')).toHaveTextContent(
      'Default + @mentions preview:'
    )
    expect(screen.getByTestId('group-recipient-preview')).toHaveTextContent('No one')
    const error = screen.getByTestId('group-recipient-error')
    expect(error).toHaveAttribute('role', 'alert')
    expect(error).toHaveTextContent('Choose at least one member')
  })

  it('removes a stale selected recipient without touching valid selections', () => {
    const onChange = vi.fn()
    render(
      <Harness
        group={makeGroup(['reviewer'])}
        preference={{ mode: 'selected', selected: ['writer', 'reviewer'] }}
        onChange={onChange}
      />
    )

    const stale = screen.getByTestId('recipient-remove-stale-writer')
    expect(stale).toHaveTextContent('@writer (removed) ×')
    expect(screen.getByTestId('recipient-toggle-reviewer')).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(stale)

    expect(onChange).toHaveBeenCalledWith({
      mode: 'selected',
      selected: ['reviewer']
    })
    expect(screen.queryByTestId('recipient-remove-stale-writer')).toBeNull()
    expect(screen.getByTestId('recipient-toggle-reviewer')).toHaveAttribute('aria-pressed', 'true')
  })
})
