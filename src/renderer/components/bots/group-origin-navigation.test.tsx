import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotGroup, BotGroupHome, BotGroupMessage } from '@/lib/bot-groups-api'
import type { BotItem } from '@/lib/bot-items-api'
import type { BotMail } from '@/lib/bot-mail-api'
import { resetItemActionLocks } from '@/lib/item-action-locks'
import { botWorkspaceId, groupWorkspaceId } from '@/lib/workspace-target'

const { itemApi, automationApi, mailApi, sessionApi, groupApi } = vi.hoisted(() => ({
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
  },
  groupApi: {
    sendBotGroupMessage: vi.fn(async () => ({ ok: true })),
    retryBotGroupMessage: vi.fn(async () => ({ ok: true }))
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
vi.mock('@/lib/bot-groups-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/bot-groups-api')>('@/lib/bot-groups-api')
  return { ...actual, ...groupApi }
})
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() }
}))

import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { createProjectWorkspace, useWorkspaceStore } from '@/stores/workspace-store'
import { BotHomePanel } from './BotHomePanel'
import { GroupChatPanel } from './GroupChatPanel'
import { GroupHomePanel } from './GroupHomePanel'
import { HomeOriginReturnBanner } from './HomeOriginReturnBanner'
import { resetHomeNavigationForTests } from './home-navigation'

const originalRefreshHome = useBotGroupsStore.getState().refreshHome

function makeGroup(id: string, name: string): BotGroup {
  return {
    id,
    slug: `slug-${id}`,
    name,
    description: '',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: id, botSlug: 'writer', joinedAt: 1 }]
  }
}

function makeMessage(
  groupId: string,
  overrides: Partial<BotGroupMessage> & Pick<BotGroupMessage, 'id'>
): BotGroupMessage {
  return {
    groupId,
    senderKind: 'owner',
    body: `Message ${overrides.id}`,
    mentions: [],
    createdAt: 10,
    ...overrides
  }
}

function makeItem(overrides: Partial<BotItem> & Pick<BotItem, 'id' | 'botSlug'>): BotItem {
  return {
    title: `Todo ${overrides.id}`,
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

function makeHome(group: BotGroup, items: BotItem[], messages: BotGroupMessage[]): BotGroupHome {
  return { group, items, messages }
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

beforeEach(() => {
  resetItemActionLocks()
  resetHomeNavigationForTests()
  vi.clearAllMocks()
  itemApi.listBotItems.mockResolvedValue({ ok: true, data: [] })
  automationApi.listBotAutomations.mockResolvedValue({ success: true, data: [] })
  automationApi.listAutomationRuns.mockResolvedValue({ success: true, data: [] })
  mailApi.listBotMail.mockResolvedValue({ ok: true, data: [] as BotMail[] })
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 't1', messages: [] }
  })
  sessionApi.loadSessionPayload.mockResolvedValue({ messages: [] })
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useAcpStore.setState({ sessionIndex: [], pendingPermissions: {} })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: vi.fn(async () => undefined)
  })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: '',
    parkedTrees: {}
  })
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'unavailable',
    sidePanelVisible: true,
    lastColumnTabByProject: {}
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  resetHomeNavigationForTests()
  useBotWorkspaceStore.setState({ bots: [], loaded: false })
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, refreshHome: originalRefreshHome })
  useWorkspaceStore.setState({
    ...createProjectWorkspace(),
    activeProjectId: '',
    parkedTrees: {}
  })
  resetShellLayoutStoreForTests()
})

describe('Home group origin navigation', () => {
  it('jumps from a todo source link to the exact same-named group, highlights the message, and returns to the origin todo', async () => {
    const g1 = makeGroup('g1', 'Same Crew')
    const g2 = makeGroup('g2', 'Same Crew')
    const sourceMessage = makeMessage('g1', { id: 'm-source' })
    const wrongGroupMessage = makeMessage('g2', { id: 'm-source' })
    const item = makeItem({
      id: 'source-item',
      botSlug: 'writer',
      title: 'Escalated group handoff',
      groupId: null,
      links: [
        {
          kind: 'bot_group',
          escalation: 'group_round_limit',
          group_id: 'g1',
          name: 'Same Crew',
          source_message_id: 'm-source',
          targets: ['writer']
        }
      ]
    })
    itemApi.listBotItems.mockImplementation(async (slug: string) => ({
      ok: true,
      data: slug === 'writer' ? [item] : []
    }))
    useBotGroupsStore.setState({
      groups: [g2, g1],
      homesByGroup: {
        g1: makeHome(g1, [item], [sourceMessage]),
        g2: makeHome(g2, [], [wrongGroupMessage])
      }
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('writer'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: true,
      lastColumnTabByProject: { [botWorkspaceId('writer')]: 'home' }
    })
    useBotWorkspaceStore.setState({
      bots: [
        {
          slug: 'writer',
          name: 'Writer',
          engineBinding: { kind: 'acp' },
          memoryMode: 'trellis',
          includeUserMd: true,
          mcpMode: 'inherit',
          mcpServerIds: [],
          skillMode: 'inherit',
          skillNames: [],
          permissionBias: 'same-as-chat',
          enabled: true,
          extraArgs: [],
          soulBytes: 0,
          folderPath: '/tmp/writer',
          memoryLines: 0,
          skills: []
        } as never
      ],
      loaded: true
    })

    render(<BotHomePanel botSlug="writer" />)
    const card = await screen.findByTestId('bot-home-item-source-item')
    const linkButton = within(card).getByTestId('bot-home-group-source-source-item-0')
    fireEvent.click(linkButton)

    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g1'))
    )
    expect(useWorkspaceStore.getState().parkedTrees[botWorkspaceId('writer')]).toBeDefined()

    render(<GroupChatPanel groupId="g1" />)
    await waitFor(() =>
      expect(screen.getByTestId('group-message-m-source')).toHaveAttribute('data-located', 'true')
    )
    expect(screen.queryByTestId('group-message-m-source')).toBeInTheDocument()

    const banner = render(<HomeOriginReturnBanner />)
    expect(await screen.findByTestId('home-origin-return-button')).toHaveTextContent(
      'Escalated group handoff'
    )

    // Switching away from the target must not lose the path back to the
    // origin todo; the return banner still restores the original context.
    act(() => useWorkspaceStore.getState().activateProject(groupWorkspaceId('g2')))
    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    fireEvent.click(screen.getByTestId('home-origin-return-button'))

    await waitFor(() =>
      expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('writer'))
    )
    expect(useWorkspaceStore.getState().parkedTrees[groupWorkspaceId('g2')]).toBeDefined()
    expect(useShellLayoutStore.getState().lastColumnTabByProject[botWorkspaceId('writer')]).toBe(
      'home'
    )
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject[botWorkspaceId('writer')]).toBe(
      true
    )
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-item-source-item')).toHaveAttribute(
        'data-focused',
        'true'
      )
    )
    expect(toast.error).not.toHaveBeenCalled()
    banner.unmount()
  })

  it('shows explicit feedback for missing source data and never guesses another message or group', async () => {
    const g1 = makeGroup('g1', 'Same Crew')
    const g2 = makeGroup('g2', 'Same Crew')
    const foreignMessage = makeMessage('g2', { id: 'm-foreign' })
    const item = makeItem({
      id: 'missing-source',
      botSlug: 'writer',
      links: [
        {
          kind: 'bot_group',
          group_id: 'g1',
          name: 'Same Crew',
          source_message_id: 'm-foreign'
        }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    useBotItemsStore.setState({
      itemsBySlug: { writer: [item] },
      loaded: { writer: true },
      refreshing: {}
    })
    const refreshHome = vi.fn(async (groupId: string) => {
      if (groupId === 'g1') return makeHome(g1, [item], [])
      return makeHome(g2, [], [foreignMessage])
    })
    useBotGroupsStore.setState({
      groups: [g2, g1],
      homesByGroup: { g1: makeHome(g1, [item], []), g2: makeHome(g2, [], [foreignMessage]) },
      refreshHome
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('writer'),
      parkedTrees: {}
    })

    render(<BotHomePanel botSlug="writer" />)
    const card = await screen.findByTestId('bot-home-item-missing-source')
    const link = within(card).getByTestId('bot-home-group-source-missing-source-0')
    fireEvent.click(link)

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Source message not found',
        expect.objectContaining({ description: expect.stringContaining('no longer in that group') })
      )
    )
    expect(refreshHome).toHaveBeenCalledWith('g1')
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('writer'))
    expect(useWorkspaceStore.getState().parkedTrees[groupWorkspaceId('g2')]).toBeUndefined()
    expect(screen.queryByTestId('home-origin-return')).toBeNull()

    vi.mocked(toast.error).mockClear()
    const incomplete = makeItem({
      id: 'incomplete-source',
      botSlug: 'writer',
      links: [{ kind: 'bot_group', group_id: 'g1', name: 'Same Crew' }]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [incomplete] } as never)
    useBotItemsStore.setState({
      itemsBySlug: { writer: [incomplete] },
      loaded: { writer: true },
      refreshing: {}
    })
    cleanup()
    render(<BotHomePanel botSlug="writer" />)
    fireEvent.click(screen.getByTestId('bot-home-group-source-incomplete-source-0'))
    expect(toast.error).toHaveBeenCalledWith(
      'This group source link is missing its group or source message ID'
    )
    expect(useWorkspaceStore.getState().activeProjectId).toBe(botWorkspaceId('writer'))
  })

  it('drops a late source-group refresh after the user switches away', async () => {
    const g1 = makeGroup('g1', 'Same Crew')
    const g2 = makeGroup('g2', 'Other Crew')
    const pending = deferred<BotGroupHome>()
    const item = makeItem({
      id: 'late-source',
      botSlug: 'writer',
      links: [
        { kind: 'bot_group', group_id: 'g1', source_message_id: 'm-source', name: 'Same Crew' }
      ]
    })
    itemApi.listBotItems.mockResolvedValue({ ok: true, data: [item] } as never)
    useBotItemsStore.setState({
      itemsBySlug: { writer: [item] },
      loaded: { writer: true },
      refreshing: {}
    })
    const refreshHome = vi.fn(() => pending.promise)
    useBotGroupsStore.setState({
      groups: [g1, g2],
      homesByGroup: { g2: makeHome(g2, [], []) },
      refreshHome
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: botWorkspaceId('writer'),
      parkedTrees: {}
    })

    render(
      <>
        <BotHomePanel botSlug="writer" />
        <HomeOriginReturnBanner />
      </>
    )
    fireEvent.click(screen.getByTestId('bot-home-group-source-late-source-0'))
    await waitFor(() => expect(refreshHome).toHaveBeenCalledWith('g1'))

    act(() => useWorkspaceStore.getState().activateProject(groupWorkspaceId('g2')))
    await act(async () => {
      pending.resolve(
        makeHome(g1, [item], [makeMessage('g1', { id: 'm-source', body: 'late source' })])
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    expect(screen.queryByTestId('home-origin-return')).toBeNull()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('opens the exact Group Home todo from a system itemId message and highlights it', async () => {
    const g1 = makeGroup('g1', 'Review crew')
    const target = makeItem({
      id: 'item-1',
      botSlug: 'writer',
      title: 'Escalated decision',
      groupId: 'g1'
    })
    const other = makeItem({
      id: 'item-2',
      botSlug: 'writer',
      title: 'Other decision',
      groupId: 'g1'
    })
    const systemMessage = makeMessage('g1', {
      id: 'm-sys',
      senderKind: 'system',
      body: 'Group reached the round limit; escalated to owner.',
      itemId: 'item-1'
    })
    useBotGroupsStore.setState({
      groups: [g1],
      homesByGroup: {
        g1: makeHome(g1, [target, other], [systemMessage])
      }
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: groupWorkspaceId('g1'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: false,
      lastColumnTabByProject: {}
    })

    render(<GroupChatPanel groupId="g1" />)
    const message = await screen.findByTestId('group-message-m-sys')
    fireEvent.click(within(message).getByTestId('group-message-item-link-m-sys'))

    await waitFor(() =>
      expect(useShellLayoutStore.getState().lastColumnTabByProject[groupWorkspaceId('g1')]).toBe(
        'home'
      )
    )
    expect(useShellLayoutStore.getState().sidePanelVisibleByProject[groupWorkspaceId('g1')]).toBe(
      true
    )

    render(<GroupHomePanel groupId="g1" />)
    await waitFor(() =>
      expect(screen.getByTestId('bot-home-item-item-1')).toHaveAttribute('data-focused', 'true')
    )
    expect(screen.getByTestId('bot-home-item-item-2')).not.toHaveAttribute('data-focused')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('shows an explicit missing-item prompt instead of guessing and cancels a late item open after switching away', async () => {
    const g1 = makeGroup('g1', 'Review crew')
    const g2 = makeGroup('g2', 'Other crew')
    const systemMessage = makeMessage('g1', {
      id: 'm-sys-missing',
      senderKind: 'system',
      body: 'Escalated to owner.',
      itemId: 'missing-item'
    })
    const pending = deferred<BotGroupHome>()
    const refreshHome = vi.fn(() => pending.promise)
    useBotGroupsStore.setState({
      groups: [g1, g2],
      homesByGroup: {
        g1: makeHome(g1, [], [systemMessage]),
        g2: makeHome(g2, [], [])
      },
      refreshHome
    })
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: groupWorkspaceId('g1'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: false,
      lastColumnTabByProject: {}
    })

    render(<GroupChatPanel groupId="g1" />)
    const message = await screen.findByTestId('group-message-m-sys-missing')
    fireEvent.click(within(message).getByTestId('group-message-item-link-m-sys-missing'))
    await waitFor(() => expect(refreshHome).toHaveBeenCalledWith('g1'))

    // User moves to another workspace while the Home refresh is pending; the
    // late result must not open the panel or steal the new selection.
    act(() => useWorkspaceStore.getState().activateProject(groupWorkspaceId('g2')))
    await act(async () => {
      pending.resolve(makeHome(g1, [], [systemMessage]))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useWorkspaceStore.getState().activeProjectId).toBe(groupWorkspaceId('g2'))
    expect(useShellLayoutStore.getState().sidePanelVisible).toBe(false)
    expect(
      useShellLayoutStore.getState().lastColumnTabByProject[groupWorkspaceId('g1')]
    ).toBeUndefined()

    // A request made in the active group with the item still absent gives a
    // clear prompt and does not guess the first item in Home.
    cleanup()
    refreshHome.mockResolvedValueOnce(makeHome(g1, [], [systemMessage]))
    useWorkspaceStore.setState({
      ...createProjectWorkspace(),
      activeProjectId: groupWorkspaceId('g1'),
      parkedTrees: {}
    })
    useShellLayoutStore.setState({
      status: 'unavailable',
      sidePanelVisible: false,
      lastColumnTabByProject: {}
    })
    render(<GroupChatPanel groupId="g1" />)
    const again = await screen.findByTestId('group-message-m-sys-missing')
    fireEvent.click(within(again).getByTestId('group-message-item-link-m-sys-missing'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Home item not found',
        expect.objectContaining({
          description: expect.stringContaining('not loaded in this group')
        })
      )
    )
    expect(useShellLayoutStore.getState().sidePanelVisible).toBe(false)
  })
})
