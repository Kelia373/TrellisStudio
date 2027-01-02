import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotGroupHome } from '@/lib/bot-groups-api'

const { itemApi, mailApi, sessionApi } = vi.hoisted(() => ({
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
  },
  sessionApi: {
    loadSessionPayload: vi.fn(async () => ({ messages: [] }))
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
  return { ...actual, loadSessionPayload: sessionApi.loadSessionPayload }
})
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { toast } from 'sonner'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { loadSessionPayload } from '@/lib/acp-history-persistence'
import { resetItemActionLocks } from '@/lib/item-action-locks'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'
import { useAcpStore } from '@/stores/acp-store'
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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function sessionEntry(
  overrides: Partial<SessionIndexEntry> & Pick<SessionIndexEntry, 'id'>
): SessionIndexEntry {
  return {
    agentId: 'agent-1',
    title: 'Group turn',
    cwd: '/tmp/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 1,
    messageCount: 1,
    status: 'closed',
    ...overrides
  }
}

const originalRefreshHome = useBotGroupsStore.getState().refreshHome

beforeEach(() => {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
  resetItemActionLocks()
  itemApi.answerBotItem.mockResolvedValue({ ok: true, data: {} })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 't1', messages: [] }
  })
  sessionApi.loadSessionPayload.mockResolvedValue({ messages: [] })
  useBotGroupsStore.setState({
    groups: [HOME.group],
    homesByGroup: { g1: HOME },
    refreshHome: vi.fn(async () => undefined)
  })
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
  vi.clearAllMocks()
  useAcpStore.setState({ sessionIndex: [] })
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, refreshHome: originalRefreshHome })
})

describe('GroupHomePanel', () => {
  it('aggregates group items into Needs you / Active / Closed with worktree status', () => {
    render(<GroupHomePanel groupId="g1" />)
    expect(screen.getByTestId('bot-home-item-gate-1')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-active-1')).toBeInTheDocument()
    fireEvent.click(
      within(screen.getByTestId('bot-home-closed')).getByRole('button', { name: /已关闭/ })
    )
    expect(screen.getByTestId('bot-home-item-closed-1')).toBeInTheDocument()
    expect(screen.getByTestId('bot-home-item-worktree-gate-1')).toHaveTextContent(
      'feat/wt · C:/repo/.termul/worktrees/wt'
    )
  })

  it('shows and opens only sessions belonging to this group', async () => {
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 'group-session',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1',
          status: 'closed'
        },
        {
          id: 'failed-session',
          botSlug: 'reviewer',
          botSessionKind: 'group',
          refId: 'group:g1',
          status: 'error'
        },
        { id: 'other-session', botSlug: 'writer', botSessionKind: 'group', refId: 'group:g2' }
      ] as never
    })
    render(<GroupHomePanel groupId="g1" />)
    expect(screen.queryByTestId('group-session-other-session')).toBeNull()
    expect(screen.getByTestId('group-session-failed-session')).toHaveAttribute(
      'data-session-status',
      'failed'
    )
    expect(screen.getByTestId('group-session-failed-session')).toHaveTextContent('failed')
    fireEvent.click(screen.getByTestId('group-session-group-session'))
    await waitFor(() => expect(loadSessionPayload).toHaveBeenCalledWith('group-session'))
  })
  it('answers a needs_you item against its owning bot and refreshes the group home', async () => {
    render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'gate-1', { optionIndex: 0 })
    )
    await waitFor(() => expect(useBotGroupsStore.getState().refreshHome).toHaveBeenCalledWith('g1'))
  })

  it('links the owning bot newest active item task session, not another bot or an archived attempt', async () => {
    const owned: BotGroupHome = {
      ...HOME,
      items: [
        {
          id: 'owned-item',
          botSlug: 'writer',
          title: 'Owned task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g1'
        }
      ]
    }
    useBotGroupsStore.setState({
      groups: [owned.group],
      homesByGroup: { g1: owned },
      refreshHome: vi.fn(async () => undefined)
    })
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'task-reviewer-new',
          botSlug: 'reviewer',
          botSessionKind: 'task',
          refId: 'item:owned-item',
          lastActivityAt: 900
        }),
        sessionEntry({
          id: 'task-writer-old-archived',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'item:owned-item',
          lastActivityAt: 500,
          archivedAt: 600
        }),
        sessionEntry({
          id: 'task-writer-new',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'item:owned-item',
          lastActivityAt: 300
        })
      ]
    })

    render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(
      within(await screen.findByTestId('bot-home-item-owned-item')).getByRole('button')
    )
    fireEvent.click(await screen.findByTestId('bot-home-task-session-owned-item'))
    await waitFor(() =>
      expect(sessionApi.loadSessionPayload).toHaveBeenCalledWith('task-writer-new')
    )
  })

  it('does not guess an item task session when ownership is missing', async () => {
    const unowned: BotGroupHome = {
      ...HOME,
      items: [
        {
          id: 'unowned-item',
          botSlug: '',
          title: 'Unowned task',
          doneMeans: '',
          description: '',
          status: 'in_progress',
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g1'
        }
      ]
    }
    useBotGroupsStore.setState({
      groups: [unowned.group],
      homesByGroup: { g1: unowned },
      refreshHome: vi.fn(async () => undefined)
    })
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'task-writer',
          botSlug: 'writer',
          botSessionKind: 'task',
          refId: 'item:unowned-item',
          lastActivityAt: 900
        })
      ]
    })

    render(<GroupHomePanel groupId="g1" />)
    expect(await screen.findByTestId('bot-home-item-unowned-item')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-home-task-session-unowned-item')).toBeNull()
  })

  it('keeps a newer task session replay when an earlier request resolves later', async () => {
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'group-first',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1',
          title: 'First group turn'
        }),
        sessionEntry({
          id: 'group-second',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1',
          title: 'Second group turn'
        })
      ]
    })
    const first = deferred<{
      messages: {
        id: string
        role: string
        blocks: { type: string; text: string }[]
        streaming: boolean
        timestamp: number
        seq: number
      }[]
    }>()
    sessionApi.loadSessionPayload.mockReturnValueOnce(first.promise as never)
    sessionApi.loadSessionPayload.mockResolvedValueOnce({
      messages: [
        {
          id: 'second-message',
          role: 'agent',
          blocks: [{ type: 'text', text: 'second replay body' }],
          streaming: false,
          timestamp: 20,
          seq: 1
        }
      ]
    } as never)

    render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(screen.getByTestId('group-session-group-first'))
    await waitFor(() => expect(sessionApi.loadSessionPayload).toHaveBeenCalledWith('group-first'))
    fireEvent.click(screen.getByRole('button', { name: '关闭回放' }))
    expect(screen.queryByTestId('bot-home-replay')).toBeNull()
    fireEvent.click(screen.getByTestId('group-session-group-second'))
    await waitFor(() => expect(sessionApi.loadSessionPayload).toHaveBeenCalledWith('group-second'))
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-replay')).toHaveTextContent('second replay body')
    )

    await act(async () => {
      first.resolve({
        messages: [
          {
            id: 'first-message',
            role: 'agent',
            blocks: [{ type: 'text', text: 'stale first replay body' }],
            streaming: false,
            timestamp: 10,
            seq: 1
          }
        ]
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('bot-home-replay')).toHaveTextContent('second replay body')
    expect(screen.getByTestId('bot-home-replay')).not.toHaveTextContent('stale first replay body')
  })

  it('drops a late replay load and error after switching groups', async () => {
    const secondGroup = {
      ...HOME.group,
      id: 'g2',
      slug: 'crew-two',
      name: 'Second crew'
    }
    const secondHome: BotGroupHome = {
      ...HOME,
      group: secondGroup,
      items: []
    }
    useBotGroupsStore.setState({
      groups: [HOME.group, secondGroup],
      homesByGroup: { g1: HOME, g2: secondHome },
      refreshHome: vi.fn(async () => undefined)
    })
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'group-first',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1',
          title: 'First group turn'
        }),
        sessionEntry({
          id: 'group-g2',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g2',
          title: 'Second group turn'
        })
      ]
    })
    const pending = deferred<{ messages: never[] }>()
    sessionApi.loadSessionPayload.mockReturnValueOnce(pending.promise as never)

    const view = render(<GroupHomePanel groupId="g1" />)
    fireEvent.click(screen.getByTestId('group-session-group-first'))
    await waitFor(() => expect(sessionApi.loadSessionPayload).toHaveBeenCalledWith('group-first'))
    view.rerender(<GroupHomePanel groupId="g2" />)
    expect(screen.queryByTestId('bot-home-replay')).toBeNull()

    await act(async () => {
      pending.reject(new Error('old group session failed'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByTestId('bot-home-replay')).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()

    // The same request for a new group's own session must still work.
    sessionApi.loadSessionPayload.mockResolvedValueOnce({
      messages: [
        {
          id: 'g2-message',
          role: 'agent',
          blocks: [{ type: 'text', text: 'fresh second group replay' }],
          streaming: false,
          timestamp: 30,
          seq: 1
        }
      ]
    } as never)
    fireEvent.click(screen.getByTestId('group-session-group-g2'))
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-replay')).toHaveTextContent('fresh second group replay')
    )
  })

  it('isolates pending answers per item and group without cross-group errors or duplicate submits', async () => {
    const secondGroup = {
      ...HOME.group,
      id: 'g2',
      slug: 'crew-two',
      name: 'Second crew'
    }
    const g1: BotGroupHome = {
      ...HOME,
      items: [
        {
          id: 'gate-a',
          botSlug: 'writer',
          title: 'Writer gate',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Approve writer?', options: ['Allow'] },
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g1'
        },
        {
          id: 'gate-b',
          botSlug: 'reviewer',
          title: 'Reviewer gate',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Approve reviewer?', options: ['Allow'] },
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g1'
        }
      ]
    }
    const g2: BotGroupHome = {
      ...HOME,
      group: secondGroup,
      items: [
        {
          id: 'gate-c',
          botSlug: 'writer',
          title: 'Second crew gate',
          doneMeans: '',
          description: '',
          status: 'needs_you',
          pendingAsk: { question: 'Approve second crew?', options: ['Allow'] },
          links: [],
          createdAt: 1,
          updatedAt: 2,
          groupId: 'g2'
        }
      ]
    }
    useBotGroupsStore.setState({
      groups: [HOME.group, secondGroup],
      homesByGroup: { g1, g2 },
      refreshHome: vi.fn(async () => undefined)
    })
    const answerA = deferred<{ ok: boolean; message?: string }>()
    const answerB = deferred<{ ok: boolean; message?: string }>()
    const answerC = deferred<{ ok: boolean; message?: string }>()
    itemApi.answerBotItem
      .mockReturnValueOnce(answerA.promise as never)
      .mockReturnValueOnce(answerB.promise as never)
      .mockReturnValueOnce(answerC.promise as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    const view = render(<GroupHomePanel groupId="g1" />)
    const cardA = screen.getByTestId('bot-home-item-gate-a')
    const cardB = screen.getByTestId('bot-home-item-gate-b')
    const allowA = within(cardA).getByRole('button', { name: 'Allow' })
    const allowB = within(cardB).getByRole('button', { name: 'Allow' })

    fireEvent.click(allowA)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'gate-a', { optionIndex: 0 })
    )
    expect(allowA).toBeDisabled()
    expect(allowB).toBeEnabled()

    fireEvent.click(allowB)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('reviewer', 'gate-b', {
        optionIndex: 0
      })
    )
    expect(allowB).toBeDisabled()
    await act(async () => {
      answerB.resolve({ ok: true, data: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(allowB).toBeEnabled())
    expect(allowA).toBeDisabled()

    view.rerender(<GroupHomePanel groupId="g2" />)
    const cardC = screen.getByTestId('bot-home-item-gate-c')
    const allowC = within(cardC).getByRole('button', { name: 'Allow' })
    expect(allowC).toBeEnabled()
    fireEvent.click(allowC)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'gate-c', { optionIndex: 0 })
    )
    expect(allowC).toBeDisabled()

    // Returning to g1 while its answer is still pending must not allow a
    // duplicate submit and must leave g2's pending answer untouched.
    view.rerender(<GroupHomePanel groupId="g1" />)
    const allowAAgain = within(screen.getByTestId('bot-home-item-gate-a')).getByRole('button', {
      name: 'Allow'
    })
    expect(allowAAgain).toBeDisabled()
    fireEvent.click(allowAAgain)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(3)

    view.rerender(<GroupHomePanel groupId="g2" />)
    await act(async () => {
      answerA.resolve({ ok: false, message: 'Writer failed' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(toast.error).not.toHaveBeenCalled()
    const allowCAgain = within(screen.getByTestId('bot-home-item-gate-c')).getByRole('button', {
      name: 'Allow'
    })
    expect(allowCAgain).toBeDisabled()

    await act(async () => {
      answerC.resolve({ ok: true, data: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(allowCAgain).toBeEnabled())

    view.rerender(<GroupHomePanel groupId="g1" />)
    const allowARetry = within(screen.getByTestId('bot-home-item-gate-a')).getByRole('button', {
      name: 'Allow'
    })
    await waitFor(() => expect(allowARetry).toBeEnabled())
    fireEvent.click(allowARetry)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(4))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(4, 'writer', 'gate-a', {
      optionIndex: 0
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports a failed answer in the active group and allows a clean retry', async () => {
    itemApi.answerBotItem
      .mockResolvedValueOnce({ ok: false, message: 'Denied by group server' } as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    render(<GroupHomePanel groupId="g1" />)
    const allow = within(screen.getByTestId('bot-home-item-gate-1')).getByRole('button', {
      name: 'Allow'
    })
    fireEvent.click(allow)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Denied by group server'))
    await waitFor(() => expect(allow).toBeEnabled())
    fireEvent.click(allow)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(1, 'writer', 'gate-1', {
      optionIndex: 0
    })
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(2, 'writer', 'gate-1', {
      optionIndex: 0
    })
  })
})
