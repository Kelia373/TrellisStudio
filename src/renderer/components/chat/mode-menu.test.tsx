import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ModeMenuList, modeChipShortLabel } from './mode-menu'

describe('ModeMenuList', () => {
  it('moves focus with ArrowDown and ArrowUp', () => {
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

    const ask = screen.getByRole('button', { name: 'Ask' })
    const agent = screen.getByRole('button', { name: 'Agent' })
    ask.focus()
    fireEvent.keyDown(ask, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(agent)
    fireEvent.keyDown(agent, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(ask)
  })
})

describe('modeChipShortLabel', () => {
  it('shortens known modes and keeps a word for risky ones', () => {
    expect(modeChipShortLabel('bypassPermissions', 'Bypass permissions')).toBe('Bypass')
    expect(modeChipShortLabel('agent-full-access', 'Agent (full access)')).toBe('Full access')
    expect(modeChipShortLabel('acceptEdits', 'Accept edits')).toBe('Edits')
    expect(modeChipShortLabel('default', 'Default')).toBe('Ask first')
  })

  it('keeps the name of an unknown mode', () => {
    expect(modeChipShortLabel('custom', 'Custom mode')).toBe('Custom mode')
    expect(modeChipShortLabel(undefined, 'Agent')).toBe('Agent')
  })
})
