import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import type { BotGroup, BotGroupHome } from '@/lib/bot-groups-api'
import type { BotItem } from '@/lib/bot-items-api'

const { itemApi, automationApi, mailApi, sessionApi } = vi.hoisted(() => ({
  itemApi: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    getBotItem: vi.fn(async () => ({ ok: true, data: { item: null, events: [] } })),
    listBotItems: vi.fn(async () => ({ ok: true, data: [] }))
  },
  automationApi: {
    createBotAutomation: vi.fn(async () => ({ success: true, data: {} })),
    listBotAutomations: vi.fn(async () => ({ success: true, data: [] })),
    listAutomationRuns: vi.fn(async () => ({ success: true, data: [] })),
    onAutomationChanged: vi.fn(() => () => {}),
    runAutomationNow: vi.fn(async () => ({ success: true, data: { id: 'run-1' } })),
    setAutomationEnabled: vi.fn(async () => ({ success: true, data: undefined }))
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
vi.mock('@/lib/automation-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/automation-api')>('@/lib/automation-api')
  return { ...actual, ...automationApi }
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

import { resetItemActionLocks } from '@/lib/item-action-locks'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { BotHomePanel } from './BotHomePanel'
import { GroupHomePanel } from './GroupHomePanel'

const originalRefreshHome = useBotGroupsStore.getState().refreshHome

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeGroup(id: string, slug: string, name: string): BotGroup {
  return {
    id,
    slug,
    name,
    description: '',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: id, botSlug: 'writer', joinedAt: 1 }]
  }
}

function makeItem(
  overrides: Partial<BotItem> & Pick<BotItem, 'id' | 'botSlug' | 'groupId'>
): BotItem {
  return {
    title: `Task ${overrides.id}`,
    doneMeans: '',
    description: '',
    status: 'needs_you',
    pendingAsk: { question: `Approve ${overrides.id}?`, options: ['Allow'] },
    links: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides
  }
}

function makeHome(group: BotGroup, items: BotItem[]): BotGroupHome {
  return { group, items, messages: [] }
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

beforeEach(() => {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
  resetItemActionLocks()
  itemApi.answerBotItem.mockReset()
  itemApi.answerBotItem.mockResolvedValue({ ok: true, data: {} })
  itemApi.listBotItems.mockReset()
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 't1', messages: [] }
  })
  sessionApi.loadSessionPayload.mockResolvedValue({ messages: [] })
  useAcpStore.setState({ sessionIndex: [] })
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: vi.fn(async () => undefined)
  })
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
  vi.clearAllMocks()
  resetItemActionLocks()
  useAcpStore.setState({ sessionIndex: [] })
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, refreshHome: originalRefreshHome })
})

describe('Home item action locks', () => {
  it('keeps an in-flight answer across keyed group switches and a real Home reopen', async () => {
    const g1Group = makeGroup('g1', 'crew', 'Review crew')
    const g2Group = makeGroup('g2', 'crew-two', 'Second crew')
    const gateA = makeItem({ id: 'gate-a', botSlug: 'writer', groupId: 'g1' })
    const gateB = makeItem({ id: 'gate-b', botSlug: 'reviewer', groupId: 'g1' })
    const gateC = makeItem({ id: 'gate-c', botSlug: 'writer', groupId: 'g2' })
    const g1 = makeHome(g1Group, [gateA, gateB])
    const g2 = makeHome(g2Group, [gateC])
    useBotGroupsStore.setState({
      groups: [g1Group, g2Group],
      homesByGroup: { g1, g2 }
    })
    useAcpStore.setState({
      sessionIndex: [
        sessionEntry({
          id: 'g1-session',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1'
        })
      ]
    })
    const answerA = deferred<{ ok: boolean; message?: string }>()
    itemApi.answerBotItem
      .mockReturnValueOnce(answerA.promise as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    const view = render(<GroupHomePanel key="g1" groupId="g1" />)
    const allowA = within(screen.getByTestId('bot-home-item-gate-a')).getByRole('button', {
      name: 'Allow'
    })
    const allowB = within(screen.getByTestId('bot-home-item-gate-b')).getByRole('button', {
      name: 'Allow'
    })
    fireEvent.click(allowA)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'gate-a', { optionIndex: 0 })
    )
    expect(allowA).toBeDisabled()
    expect(allowB).toBeEnabled()

    // Real SidePanelColumn behavior: key={groupId} unmounts g1 and mounts g2.
    view.rerender(<GroupHomePanel key="g2" groupId="g2" />)
    const allowC = within(screen.getByTestId('bot-home-item-gate-c')).getByRole('button', {
      name: 'Allow'
    })
    expect(allowC).toBeEnabled()

    view.rerender(<GroupHomePanel key="g1" groupId="g1" />)
    const allowAAgain = within(screen.getByTestId('bot-home-item-gate-a')).getByRole('button', {
      name: 'Allow'
    })
    expect(allowAAgain).toBeDisabled()
    fireEvent.click(allowAAgain)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(1)

    // Closing and reopening Home is a real unmount/remount while the answer is
    // still in flight; the lock must be read on mount.
    view.unmount()
    const reopened = render(<GroupHomePanel key="g1" groupId="g1" />)
    const allowAReopened = within(screen.getByTestId('bot-home-item-gate-a')).getByRole('button', {
      name: 'Allow'
    })
    expect(allowAReopened).toBeDisabled()
    fireEvent.click(allowAReopened)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(1)

    await act(async () => {
      answerA.resolve({ ok: true, data: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(allowAReopened).toBeEnabled())
    fireEvent.click(allowAReopened)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(2, 'writer', 'gate-a', {
      optionIndex: 0
    })
    reopened.unmount()
  })

  it('shares the lock from Group Home to Bot Home, drops stale errors, and retries after failure', async () => {
    const group = makeGroup('g1', 'crew', 'Review crew')
    const shared = makeItem({ id: 'shared-item', botSlug: 'writer', groupId: 'g1' })
    const other = makeItem({ id: 'other-item', botSlug: 'writer', groupId: 'g1' })
    useBotGroupsStore.setState({
      groups: [group],
      homesByGroup: { g1: makeHome(group, [shared]) }
    })
    itemApi.listBotItems.mockImplementation(async (slug: string) => ({
      ok: true,
      data: slug === 'writer' ? [shared, other] : []
    }))
    const firstAnswer = deferred<{ ok: boolean; message?: string }>()
    itemApi.answerBotItem
      .mockReturnValueOnce(firstAnswer.promise as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    const groupView = render(<GroupHomePanel groupId="g1" />)
    const groupAllow = within(screen.getByTestId('bot-home-item-shared-item')).getByRole('button', {
      name: 'Allow'
    })
    fireEvent.click(groupAllow)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('writer', 'shared-item', {
        optionIndex: 0
      })
    )
    expect(groupAllow).toBeDisabled()
    groupView.unmount()

    render(<BotHomePanel botSlug="writer" />)
    expect(await screen.findByTestId('bot-home-item-shared-item')).toBeInTheDocument()
    const botAllow = within(screen.getByTestId('bot-home-item-shared-item')).getByRole('button', {
      name: 'Allow'
    })
    const otherAllow = within(screen.getByTestId('bot-home-item-other-item')).getByRole('button', {
      name: 'Allow'
    })
    expect(botAllow).toBeDisabled()
    expect(otherAllow).toBeEnabled()
    fireEvent.click(botAllow)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(1)

    // The old Group Home instance is unmounted, so its late failure must not
    // toast in Bot Home, but it must release the shared lock for retry.
    await act(async () => {
      firstAnswer.resolve({ ok: false, message: 'Old group answer failed' })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(botAllow).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()

    fireEvent.click(botAllow)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(2, 'writer', 'shared-item', {
      optionIndex: 0
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps an in-flight Bot Home answer locked after a real close and reopen', async () => {
    const archItem = makeItem({ id: 'arch-item', botSlug: 'arch', groupId: null })
    itemApi.listBotItems.mockImplementation(async (slug: string) => ({
      ok: true,
      data: slug === 'arch' ? [archItem] : []
    }))
    const answer = deferred<{ ok: boolean; message?: string }>()
    itemApi.answerBotItem
      .mockReturnValueOnce(answer.promise as never)
      .mockResolvedValueOnce({ ok: true, data: {} } as never)

    const first = render(<BotHomePanel botSlug="arch" />)
    const allow = within(await screen.findByTestId('bot-home-item-arch-item')).getByRole('button', {
      name: 'Allow'
    })
    fireEvent.click(allow)
    await waitFor(() =>
      expect(itemApi.answerBotItem).toHaveBeenCalledWith('arch', 'arch-item', { optionIndex: 0 })
    )
    expect(allow).toBeDisabled()
    first.unmount()

    render(<BotHomePanel botSlug="arch" />)
    const reopenedAllow = within(await screen.findByTestId('bot-home-item-arch-item')).getByRole(
      'button',
      { name: 'Allow' }
    )
    expect(reopenedAllow).toBeDisabled()
    fireEvent.click(reopenedAllow)
    expect(itemApi.answerBotItem).toHaveBeenCalledTimes(1)

    await act(async () => {
      answer.resolve({ ok: true, data: {} })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reopenedAllow).toBeEnabled())
    fireEvent.click(reopenedAllow)
    await waitFor(() => expect(itemApi.answerBotItem).toHaveBeenCalledTimes(2))
    expect(itemApi.answerBotItem).toHaveBeenNthCalledWith(2, 'arch', 'arch-item', {
      optionIndex: 0
    })
  })
})
