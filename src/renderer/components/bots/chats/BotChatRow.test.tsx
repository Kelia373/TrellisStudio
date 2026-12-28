import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { BotChatRow } from './BotChatRow'

const baseProps = {
  title: 'Main chat',
  isHome: true,
  lastActivityAt: 1_700_000_000_000,
  active: true,
  onOpen: vi.fn()
}

describe('BotChatRow live state', () => {
  it('shows the theme-independent yellow running spinner only while the session live state is running', () => {
    const { container, rerender } = render(<BotChatRow {...baseProps} liveState="running" />)
    const mark = container.querySelector('[data-status-mark="running"]')
    expect(mark).toBeTruthy()
    expect(mark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(mark?.querySelector('svg[data-running-spinner]')).toBeTruthy()

    rerender(<BotChatRow {...baseProps} liveState="idle" />)
    expect(container.querySelector('[data-status-mark="running"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Main chat' })).toBeTruthy()
  })
})
