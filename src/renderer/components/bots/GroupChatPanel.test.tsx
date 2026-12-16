import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotGroupHome } from '@/lib/bot-groups-api'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

const { sendApi } = vi.hoisted(() => ({
  sendApi: vi.fn(async () => ({
    ok: true,
    data: {
      id: 'm-sent',
      groupId: 'g1',
      senderKind: 'owner' as const,
      body: 'hello @writer',
      mentions: ['writer'],
      createdAt: 30
    }
  }))
}))

vi.mock('@/lib/bot-groups-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/bot-groups-api')>('@/lib/bot-groups-api')
  return { ...actual, sendBotGroupMessage: sendApi }
})

import { GroupChatPanel } from './GroupChatPanel'

const HOME: BotGroupHome = {
  group: {
    id: 'g1',
    slug: 'crew',
    name: 'Review crew',
    description: 'Ship together',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [
      { groupId: 'g1', botSlug: 'writer', joinedAt: 1 },
      { groupId: 'g1', botSlug: 'reviewer', joinedAt: 1 }
    ]
  },
  items: [],
  messages: [
    {
      id: 'm1',
      groupId: 'g1',
      senderKind: 'owner',
      body: 'first @writer',
      mentions: ['writer'],
      createdAt: 10
    },
    {
      id: 'm2',
      groupId: 'g1',
      senderKind: 'bot',
      senderSlug: 'writer',
      body: 'reply from writer',
      mentions: [],
      createdAt: 20
    }
  ]
}

const originalRefreshHome = useBotGroupsStore.getState().refreshHome

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: originalRefreshHome
  })
  useBotWorkspaceStore.setState({ bots: [] })
})

describe('GroupChatPanel', () => {
  it('renders group messages and posts an owner message with mention chips', async () => {
    const refreshHome = vi.fn(async () => undefined)
    const markRead = vi.fn()
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome,
      markRead
    })
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'writer', name: 'Writer' } as never]
    })
    render(<GroupChatPanel groupId="g1" />)
    expect(screen.getByRole('heading', { name: 'Review crew' })).toBeInTheDocument()
    expect(screen.getByTestId('group-message-m1')).toHaveAttribute('data-sender-kind', 'owner')
    expect(screen.getByTestId('group-message-m2')).toHaveTextContent('reply from writer')
    expect(screen.getByTestId('group-member-chip-writer')).toHaveTextContent('Writer')

    fireEvent.click(screen.getByTestId('group-member-chip-reviewer'))
    const input = screen.getByTestId('group-chat-input') as HTMLTextAreaElement
    expect(input.value).toContain('@reviewer')
    fireEvent.change(input, { target: { value: 'hello @writer' } })
    fireEvent.click(screen.getByTestId('group-chat-send'))
    await waitFor(() => expect(sendApi).toHaveBeenCalledWith('g1', { body: 'hello @writer' }))
    expect(refreshHome).toHaveBeenCalledWith('g1')
    expect(markRead).toHaveBeenCalledWith('g1', expect.any(Number))
  })

  it('shows an empty timeline prompt when the group has no messages', () => {
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: { ...HOME, messages: [] } },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    expect(screen.getByText('No messages yet.')).toBeInTheDocument()
    expect(screen.getByTestId('group-chat-send')).toBeDisabled()
  })
})
