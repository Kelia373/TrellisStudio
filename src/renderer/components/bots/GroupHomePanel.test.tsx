import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotGroupHome } from '@/lib/bot-groups-api'

const { itemApi, mailApi } = vi.hoisted(() => ({
  itemApi: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    getBotItem: vi.fn(async () => ({ ok: true, data: { item: null, events: [] } }))
  },
  mailApi: {
    listBotMail: vi.fn(async () => ({ ok: true, data: [] })),
    getBotMailThread: vi.fn(async () => ({
      ok: true,
      data: { threadId: 't1', messages: [] }
    }))
  }
}))

vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...itemApi }
})
vi.mock('@/lib/bot-mail-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-mail-api')>('@/lib/bot-mail-api')
  return { ...actual, ...mailApi }
})
vi.mock('@/lib/acp-history-persistence', async () => {
  const actual = await vi.importActual<typeof import('@/lib/acp-history-persistence')>(
    '@/lib/acp-history-persistence'
  )
  return { ...actual, loadSessionPayload: vi.fn(async () => ({ messages: [] })) }
})
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { GroupHomePanel } from './GroupHomePanel'

const HOME: BotGroupHome = {
  group: {
    id: 'g1',
    slug: 'crew',
    name: 'Review crew',
    description: '',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: 'g1', botSlug: 'writer', joinedAt: 1 }]
  },
  messages: [],
  items: [
    {
      id: 'gate-1',
      botSlug: 'writer',
      title: 'Approve release',
      doneMeans: '',
      description: '',
      status: 'needs_you',
      waitingNote: 'Waiting on you',
      pendingAsk: { question: 'Ship now?', options: ['Allow', 'Deny'], recommended: 0 },
      links: [],
      createdAt: 1,
      updatedAt: 2,
      groupId: 'g1',
      worktreePath: 'C:/repo/.termul/worktrees/wt',
      worktreeBranch: 'feat/wt'
    },
    {
      id: 'active-1',
      botSlug: 'writer',
      title: 'Review build',
      doneMeans: '',
      description: 'Check the diff',
      status: 'in_progress',
      links: [],
      createdAt: 1,
      updatedAt: 2,
      groupId: 'g1'
    },
    {
      id: 'closed-1',
      botSlug: 'writer',
      title: 'Done task',
      doneMeans: '',
      description: '',
      status: 'done',
      links: [],
      createdAt: 1,
      updatedAt: 2,
      closedAt: 3,
      groupId: 'g1'
    }
  ]
}

const originalRefreshHome = useBotGroupsStore.getState().refreshHome

beforeEach(() => {
  useBotGroupsStore.setState({
    groups: [HOME.group],
    homesByGroup: { g1: HOME },
    refreshHome: vi.fn(async () => undefined)
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, refreshHome: originalRefreshHome })
})

describe('GroupHomePanel', () => {
  it('aggregates group items into Needs you / Active / Closed with worktree status', () => {
    render(<GroupHomePanel groupId="g1" />)
    expect(screen.getByTestId('bot-home-item-gate-1')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-active-1')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-closed-1')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-worktree-gate-1')).toHaveTextContent(
      'feat/wt · C:/repo/.termul/worktrees/wt'
    )
  })

  it('answers a needs_you item against its owning bot and refreshes the group home', async () => {
    render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'gate-1', { optionIndex: 0 })
    )
    await waitFor(() => expect(useBotGroupsStore.getState().refreshHome).toHaveBeenCalledWith('g1'))
  })
})
