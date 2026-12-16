import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { BotHomePanel, BotHomePanelView } from './BotHomePanel'

afterEach(cleanup)

describe('BotHomePanel', () => {
  it('renders the three Bot Home sections with clear empty states', () => {
    render(<BotHomePanel botSlug="arch" />)
    expect(screen.getByTestId('bot-home-panel')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-needs-you')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-closed')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-automations')).toBeInTheDocument()
    expect(screen.getByText('Needs you')).toBeInTheDocument()
    expect(screen.getByText('Closed')).toBeInTheDocument()
    expect(screen.getByText('Automations')).toBeInTheDocument()
    expect(screen.getByText('Nothing needs you right now.')).toBeInTheDocument()
    expect(screen.getByText('Nothing closed yet.')).toBeInTheDocument()
    expect(screen.getByText('No automations yet.')).toBeInTheDocument()
    expect(
      screen.getByText(/Items and automations for this bot will live here/)
    ).toBeInTheDocument()
  })

  it('renders supplied items and automations, replacing the matching empty state', () => {
    render(
      <BotHomePanelView
        data={{
          needsYou: [{ id: 'i1', title: 'Review the failing build' }],
          closed: [{ id: 'i2', title: 'Ship release notes' }],
          automations: [{ id: 'a1', name: 'Nightly triage', schedule: 'Daily at 02:00' }]
        }}
      />
    )
    expect(screen.getByText('Review the failing build')).toBeInTheDocument()
    expect(screen.getByText('Ship release notes')).toBeInTheDocument()
    expect(screen.getByText('Nightly triage')).toBeInTheDocument()
    expect(screen.getByText('Daily at 02:00')).toBeInTheDocument()
    expect(screen.queryByText('Nothing needs you right now.')).toBeNull()
    expect(screen.queryByText('No automations yet.')).toBeNull()
  })
})
