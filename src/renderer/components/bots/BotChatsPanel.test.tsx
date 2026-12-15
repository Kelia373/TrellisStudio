import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatEntry } from '@/lib/bot-chats'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { BotChatsPanel } from './BotChatsPanel'

const originalOpenBotChat = useBotWorkspaceStore.getState().openBotChat

const BOT = {
  slug: 'arch',
  name: '架构Bot',
  avatar: null,
  engineBinding: { kind: 'acp' as const, agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis' as const,
  includeUserMd: true,
  mcpMode: 'inherit' as const,
  mcpServerIds: [],
  skillMode: 'inherit' as const,
  skillNames: [],
  permissionBias: 'workspace-write' as const,
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

const chatEntry = (overrides: Partial<BotChatEntry>): BotChatEntry => ({
  id: 's-home',
  title: 'Home',
  botSlug: 'arch',
  lastActivityAt: 100,
  ...overrides
})

afterEach(() => {
  cleanup()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, openBotChat: originalOpenBotChat })
  useAcpStore.setState({ sessionIndex: [] })
})

describe('BotChatsPanel', () => {
  it('lists the main chat first, then the bot history, and opens the clicked chat', () => {
    const openBotChat = vi.fn()
    useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, openBotChat })
    useAcpStore.setState({
      sessionIndex: [
        chatEntry({ id: 's-2', title: 'Fix the build', botHome: false, lastActivityAt: 200 }),
        chatEntry({ id: 's-home', title: 'Home', botHome: true, lastActivityAt: 50 }),
        chatEntry({ id: 's-3', title: 'Other bot', botSlug: 'ui', lastActivityAt: 300 })
      ] as never
    })

    render(<BotChatsPanel botSlug="arch" />)
    expect(screen.getByRole('heading', { name: 'Chats' })).toBeInTheDocument()
    const buttons = screen.getAllByRole('button')
    const labels = buttons.map((button) => button.getAttribute('aria-label'))
    expect(labels).toContain('Main chat')
    expect(labels).toContain('Fix the build')
    expect(labels).not.toContain('Other bot')
    expect(labels.indexOf('Main chat')).toBeLessThan(labels.indexOf('Fix the build'))

    fireEvent.click(screen.getByRole('button', { name: 'Fix the build' }))
    expect(openBotChat).toHaveBeenCalledWith(BOT, 's-2')
  })

  it('shows an honest empty state when the bot has no chats', () => {
    useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, openBotChat: vi.fn() })
    useAcpStore.setState({ sessionIndex: [] })
    render(<BotChatsPanel botSlug="arch" />)
    expect(screen.getByText('No chats yet.')).toBeInTheDocument()
    expect(
      screen.getByText("Send a message in this Bot's workspace to start its first chat.")
    ).toBeInTheDocument()
  })
})
