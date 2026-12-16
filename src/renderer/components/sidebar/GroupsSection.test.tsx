import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { GroupsSection } from './GroupsSection'

const GROUP: BotGroup = {
  id: 'g1',
  slug: 'crew',
  name: 'Review crew',
  description: '',
  projectIds: [],
  createdAt: 1,
  updatedAt: 2,
  members: [{ groupId: 'g1', botSlug: 'writer', joinedAt: 1 }]
}

const HOME: BotGroupHome = {
  group: GROUP,
  messages: [
    {
      id: 'm1',
      groupId: 'g1',
      senderKind: 'bot',
      senderSlug: 'writer',
      body: 'ready',
      mentions: [],
      createdAt: 100
    }
  ],
  items: [
    {
      id: 'i1',
      botSlug: 'writer',
      title: 'Needs you',
      doneMeans: '',
      description: '',
      status: 'needs_you',
      links: [],
      createdAt: 1,
      updatedAt: 2,
      groupId: 'g1'
    }
  ]
}

const originalRefreshGroups = useBotGroupsStore.getState().refreshGroups
const originalEnter = useBotGroupsStore.getState().enterGroupWorkspace

const renderSection = (): ReturnType<typeof render> =>
  render(
    <TooltipProvider>
      <GroupsSection />
    </TooltipProvider>
  )

afterEach(() => {
  cleanup()
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    readAtByGroup: {},
    selectedProjectByGroup: {},
    refreshGroups: originalRefreshGroups,
    enterGroupWorkspace: originalEnter
  })
  useWorkspaceStore.setState({ activeProjectId: '' })
})

describe('GroupsSection', () => {
  it('renders groups with unread and needs-you badges and enters the workspace', () => {
    const enterGroupWorkspace = vi.fn()
    useBotGroupsStore.setState({
      groups: [GROUP],
      homesByGroup: { g1: HOME },
      readAtByGroup: {},
      refreshGroups: vi.fn(async () => [GROUP]),
      enterGroupWorkspace
    })
    renderSection()
    expect(screen.getByRole('heading', { name: 'Bot Groups' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New bot group' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New group' })).toBeNull()
    expect(screen.getByTestId('group-item-g1')).toBeInTheDocument()
    expect(screen.getByTestId('group-unread-g1')).toHaveTextContent('1')
    expect(screen.getByTestId('group-needs-you-g1')).toHaveTextContent('1')
    fireEvent.click(screen.getByText('Review crew'))
    expect(enterGroupWorkspace).toHaveBeenCalledWith(GROUP)
  })

  it('hides unread badges when the group has been read', () => {
    useBotGroupsStore.setState({
      groups: [GROUP],
      homesByGroup: { g1: HOME },
      readAtByGroup: { g1: 200 },
      refreshGroups: vi.fn(async () => [GROUP])
    })
    renderSection()
    expect(screen.queryByTestId('group-unread-g1')).toBeNull()
    expect(screen.getByTestId('group-needs-you-g1')).toBeInTheDocument()
  })
})
