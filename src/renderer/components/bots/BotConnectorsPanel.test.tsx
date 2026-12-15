import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotConnectorsPanel } from './BotConnectorsPanel'

const originalOpenBot = useSettingsModalStore.getState().openBot

afterEach(() => {
  cleanup()
  useSettingsModalStore.setState({ openBot: originalOpenBot })
})

describe('BotConnectorsPanel', () => {
  it('reuses the honest connectors view and jumps to Bot settings for tools/MCP', () => {
    const openBot = vi.fn()
    useSettingsModalStore.setState({ openBot })
    render(<BotConnectorsPanel botSlug="arch" />)
    expect(screen.getByTestId('bot-connectors-panel')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Connectors', level: 2 })).toBeInTheDocument()
    expect(
      screen.getByText(/A registry of connectors is coming\. Until then nothing can be connected/)
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Manage tools and MCP' }))
    expect(openBot).toHaveBeenCalledWith('arch', 'tools')

    fireEvent.click(screen.getByRole('button', { name: 'Bot settings' }))
    expect(openBot).toHaveBeenCalledWith('arch', 'connectors')
  })
})
