import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ModeMenuList } from './mode-menu'

describe('ModeMenuList', () => {
  it('moves focus with ArrowDown and ArrowUp across the enabled rows in order', () => {
    render(
      <ModeMenuList
        modes={[
          { id: 'ask', name: 'Ask' },
          { id: 'agent', name: 'Agent' }
        ]}
        selectedId="ask"
        touch={false}
        onPick={vi.fn()}
      />
    )

    const ask = screen.getByRole('button', { name: /^Ask for approval/ })
    const accept = screen.getByRole('button', { name: /^Accept edits/ })
    const fullAccess = screen.getByRole('button', { name: /^Full access/ })
    expect(fullAccess).toBeEnabled()
    expect(fullAccess).toHaveAttribute('data-host-full-access', 'true')
    ask.focus()
    fireEvent.keyDown(ask, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(accept)
    fireEvent.keyDown(accept, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(fullAccess)
    fireEvent.keyDown(fullAccess, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(ask)
    fireEvent.keyDown(accept, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(ask)
    fireEvent.keyDown(ask, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(fullAccess)
  })
})
