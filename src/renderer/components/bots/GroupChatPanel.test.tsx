import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearGroupRecipientPreferences,
  saveGroupRecipientPreference
} from '@/lib/bot-group-recipients'
import type { BotGroupHome } from '@/lib/bot-groups-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import {
  getGroupChatReadingAnchor,
  resetGroupChatReadingAnchorsForTesting
} from './group-chat-reading-position'

const { sendApi, retryApi, getApi } = vi.hoisted(() => ({
  getApi: vi.fn(),
  retryApi: vi.fn(),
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

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() }
}))

vi.mock('@/lib/bot-groups-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/bot-groups-api')>('@/lib/bot-groups-api')
  return {
    ...actual,
    sendBotGroupMessage: sendApi,
    retryBotGroupMessage: retryApi,
    getBotGroup: getApi
  }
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
let scrollerLayout = { clientHeight: 0, scrollHeight: 0 }
let originalClientHeightDesc: PropertyDescriptor | undefined
let originalScrollHeightDesc: PropertyDescriptor | undefined
let layoutInstalled = false

function installScrollerLayout(clientHeight: number, scrollHeight: number): void {
  scrollerLayout = { clientHeight, scrollHeight }
  if (layoutInstalled) return
  originalClientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  originalScrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return this.getAttribute('data-testid') === 'group-chat-messages'
        ? scrollerLayout.clientHeight
        : 0
    }
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      return this.getAttribute('data-testid') === 'group-chat-messages'
        ? scrollerLayout.scrollHeight
        : 0
    }
  })
  layoutInstalled = true
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  clearGroupRecipientPreferences()
  if (layoutInstalled) {
    if (originalClientHeightDesc) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeightDesc)
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
    }
    if (originalScrollHeightDesc) {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeightDesc)
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight
    }
    layoutInstalled = false
  }
  scrollerLayout = { clientHeight: 0, scrollHeight: 0 }
  resetGroupChatReadingAnchorsForTesting()
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: originalRefreshHome
  })
  useBotWorkspaceStore.setState({ bots: [] })
  useAcpStore.setState({ sessionIndex: [], pendingPermissions: {} })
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
    await waitFor(() =>
      expect(screen.getByTestId('group-message-m-sent')).toHaveTextContent('hello @writer')
    )
    expect(refreshHome).toHaveBeenCalledWith('g1')
    expect(markRead).toHaveBeenCalledWith('g1', expect.any(Number))
  })

  it('keeps a scrolled-up reader anchored when a new message arrives and offers Return to latest', async () => {
    installScrollerLayout(200, 1000)
    const refreshHome = vi.fn(async () => undefined)
    const markRead = vi.fn()
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome,
      markRead
    })
    render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    // Initial mount follows the latest edge.
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))

    // User scrolls up to read older messages.
    scroller.scrollTop = 300
    fireEvent.scroll(scroller)
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()

    // A new message arrives while scrolled up; the viewport must not jump down.
    scrollerLayout.scrollHeight = 1200
    const newMessage: BotGroupHome['messages'][number] = {
      id: 'm3',
      groupId: 'g1',
      senderKind: 'bot',
      senderSlug: 'reviewer',
      body: 'late reply while reading up',
      mentions: [],
      createdAt: 30
    }
    act(() => {
      useBotGroupsStore.setState({
        homesByGroup: { g1: { ...HOME, messages: [...HOME.messages, newMessage] } }
      })
    })
    expect(screen.getByTestId('group-message-m3')).toBeInTheDocument()
    expect(scroller.scrollTop).toBe(300)
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('group-chat-return-latest'))
    expect(scroller.scrollTop).toBe(1200)
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()
  })

  it('still follows new messages when the reader is already at the latest edge', async () => {
    installScrollerLayout(200, 1000)
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))

    scrollerLayout.scrollHeight = 1200
    act(() => {
      useBotGroupsStore.setState({
        homesByGroup: {
          g1: {
            ...HOME,
            messages: [
              ...HOME.messages,
              {
                id: 'm3',
                groupId: 'g1',
                senderKind: 'bot',
                senderSlug: 'writer',
                body: 'newest reply',
                mentions: [],
                createdAt: 30
              }
            ]
          }
        }
      })
    })
    expect(scroller.scrollTop).toBe(1200)
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()
  })

  it('keeps an in-memory reading anchor per group and never carries a scroll position across groups', async () => {
    installScrollerLayout(200, 1000)
    const g2: BotGroupHome = {
      ...HOME,
      group: { ...HOME.group, id: 'g2', slug: 'other', name: 'Other crew' },
      messages: [
        {
          id: 'n1',
          groupId: 'g2',
          senderKind: 'owner',
          body: 'g2 first @writer',
          mentions: ['writer'],
          createdAt: 11
        },
        {
          id: 'n2',
          groupId: 'g2',
          senderKind: 'bot',
          senderSlug: 'writer',
          body: 'g2 second reply',
          mentions: [],
          createdAt: 22
        }
      ]
    }
    useBotGroupsStore.setState({
      groups: [HOME.group, g2.group],
      homesByGroup: { g1: HOME, g2 },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    const view = render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))

    scroller.scrollTop = 250
    fireEvent.scroll(scroller)

    // Switch to g2: no anchor yet, so it opens at its own latest edge.
    scrollerLayout.scrollHeight = 900
    act(() => {
      view.rerender(<GroupChatPanel groupId="g2" />)
    })
    expect(screen.getByTestId('group-chat-panel')).toHaveAttribute('data-group-id', 'g2')
    expect(scroller.scrollTop).toBe(900)
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()

    scroller.scrollTop = 400
    fireEvent.scroll(scroller)
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()

    // Back to g1 restores g1's saved anchor, not g2's.
    scrollerLayout.scrollHeight = 1000
    act(() => {
      view.rerender(<GroupChatPanel groupId="g1" />)
    })
    expect(scroller.scrollTop).toBe(250)
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()

    // And g2 keeps its own anchor.
    scrollerLayout.scrollHeight = 900
    act(() => {
      view.rerender(<GroupChatPanel groupId="g2" />)
    })
    expect(scroller.scrollTop).toBe(400)

    // Remounting the panel keeps the in-memory anchors too (app-session scope).
    view.unmount()
    const remounted = render(<GroupChatPanel groupId="g1" />)
    const remountedScroller = screen.getByTestId('group-chat-messages')
    expect(remountedScroller.scrollTop).toBe(250)
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()
    remounted.unmount()
    render(<GroupChatPanel groupId="g2" />)
    expect(screen.getByTestId('group-chat-messages').scrollTop).toBe(400)
  })

  it('restores an old group anchor after an empty-list mount finishes loading asynchronously', async () => {
    installScrollerLayout(200, 1000)
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    const first = render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))
    scroller.scrollTop = 250
    fireEvent.scroll(scroller)
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ scrollTop: 250, atLatest: false })
    first.unmount()

    // Re-enter the same group while its cached home has an empty list; its
    // refresh then loads the messages asynchronously.
    scrollerLayout.scrollHeight = 0
    const refreshHome = vi.fn(async () => {
      scrollerLayout.scrollHeight = 1000
      useBotGroupsStore.setState({ homesByGroup: { g1: HOME } })
      return HOME
    })
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: { ...HOME, messages: [] } },
      refreshHome,
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const mountedScroller = screen.getByTestId('group-chat-messages')
    await vi.waitFor(() => expect(screen.getByTestId('group-message-m1')).toBeInTheDocument())
    expect(refreshHome).toHaveBeenCalledWith('g1')
    // The old scrolled-up anchor must survive the empty -> loaded transition,
    // not be overwritten by a latest-edge follow.
    expect(mountedScroller.scrollTop).toBe(250)
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ scrollTop: 250, atLatest: false })
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()
  })

  it('lets explicit Return to latest during an empty-list wait win over the pending old anchor', async () => {
    installScrollerLayout(200, 1000)
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    const first = render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))
    scroller.scrollTop = 250
    fireEvent.scroll(scroller)
    first.unmount()

    scrollerLayout.scrollHeight = 0
    let finishLoad: (() => void) | null = null
    const refreshHome = vi.fn(
      () =>
        new Promise<BotGroupHome | undefined>((resolve) => {
          finishLoad = () => {
            scrollerLayout.scrollHeight = 1000
            useBotGroupsStore.setState({ homesByGroup: { g1: HOME } })
            resolve(HOME)
          }
        })
    )
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: { ...HOME, messages: [] } },
      refreshHome,
      markRead: vi.fn()
    })
    const view = render(<GroupChatPanel groupId="g1" />)
    const mountedScroller = screen.getByTestId('group-chat-messages')
    expect(refreshHome).toHaveBeenCalledWith('g1')
    // The old scrolled-up anchor is pending while the empty list waits.
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('group-chat-return-latest'))
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ atLatest: true })

    act(() => finishLoad?.())
    await vi.waitFor(() => expect(screen.getByTestId('group-message-m1')).toBeInTheDocument())
    // Explicit latest choice wins when the first messages arrive.
    expect(mountedScroller.scrollTop).toBe(1000)
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ atLatest: true })

    // Remounting still lands at the bottom, not the old scrolled-up anchor.
    view.unmount()
    useBotGroupsStore.setState({ refreshHome: vi.fn(async () => HOME) })
    render(<GroupChatPanel groupId="g1" />)
    const remounted = screen.getByTestId('group-chat-messages')
    expect(remounted.scrollTop).toBe(1000)
    expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()
  })

  it('does not let passive scroll during an empty-list wait overwrite the pending old anchor', async () => {
    installScrollerLayout(200, 1000)
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    const first = render(<GroupChatPanel groupId="g1" />)
    const scroller = screen.getByTestId('group-chat-messages')
    await waitFor(() => expect(scroller.scrollTop).toBe(1000))
    scroller.scrollTop = 250
    fireEvent.scroll(scroller)
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ scrollTop: 250, atLatest: false })
    first.unmount()

    scrollerLayout.scrollHeight = 0
    let finishLoad: (() => void) | null = null
    const refreshHome = vi.fn(
      () =>
        new Promise<BotGroupHome | undefined>((resolve) => {
          finishLoad = () => {
            scrollerLayout.scrollHeight = 1000
            useBotGroupsStore.setState({ homesByGroup: { g1: HOME } })
            resolve(HOME)
          }
        })
    )
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: { ...HOME, messages: [] } },
      refreshHome,
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const mountedScroller = screen.getByTestId('group-chat-messages')
    // Simulate a browser clamp/programmatic scroll event while empty.
    mountedScroller.scrollTop = 0
    fireEvent.scroll(mountedScroller)
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ scrollTop: 250, atLatest: false })

    act(() => finishLoad?.())
    await vi.waitFor(() => expect(screen.getByTestId('group-message-m1')).toBeInTheDocument())
    // Without an explicit Return to latest click, the old anchor still wins.
    expect(mountedScroller.scrollTop).toBe(250)
    expect(getGroupChatReadingAnchor('g1')).toMatchObject({ scrollTop: 250, atLatest: false })
    expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()
  })

  it('locates a matching loaded message from group search, highlights it, and can return to latest', async () => {
    installScrollerLayout(200, 1000)
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    let scroller: HTMLElement | null = null
    const scrollIntoView = vi.fn(function (this: HTMLElement) {
      const container = this.closest('[data-testid="group-chat-messages"]') as HTMLElement | null
      if (container) container.scrollTop = 400
    })
    const original = HTMLElement.prototype.scrollIntoView
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView
    })
    try {
      render(<GroupChatPanel groupId="g1" />)
      scroller = screen.getByTestId('group-chat-messages')

      const input = screen.getByTestId('group-chat-search-input')
      fireEvent.change(input, { target: { value: 'first' } })
      const result = screen.getByTestId('group-chat-search-result-m1')
      fireEvent.click(result)

      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' })
      expect(screen.getByTestId('group-message-m1')).toHaveAttribute('data-located', 'true')
      expect(screen.getByTestId('group-message-m2')).not.toHaveAttribute('data-located')
      expect((scroller as HTMLElement).scrollTop).toBe(400)
      expect(screen.getByTestId('group-chat-return-latest')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('group-chat-return-latest'))
      expect((scroller as HTMLElement).scrollTop).toBe(1000)
      expect(screen.getByTestId('group-message-m1')).not.toHaveAttribute('data-located')
      expect(screen.queryByTestId('group-chat-return-latest')).toBeNull()

      fireEvent.change(input, { target: { value: 'not-in-loaded' } })
      expect(screen.getByTestId('group-chat-search-empty')).toHaveTextContent(
        'No matches in loaded messages.'
      )
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        value: original
      })
    }
  })

  it('does not lose or duplicate acknowledged messages when watch snapshots refresh', async () => {
    useBotGroupsStore.setState({ groups: [HOME.group], homesByGroup: { g1: HOME } })
    const sent = (await sendApi()).data
    const store = useBotGroupsStore.getState()
    store.recordMessage(sent)
    getApi.mockResolvedValueOnce({ ok: true, data: HOME })
    await store.refreshHome('g1')
    expect(useBotGroupsStore.getState().homesByGroup.g1.messages).toContainEqual(sent)
    getApi.mockResolvedValueOnce({
      ok: true,
      data: { ...HOME, messages: [...HOME.messages, sent] }
    })
    await store.refreshHome('g1')
    expect(
      useBotGroupsStore
        .getState()
        .homesByGroup.g1.messages.filter((message) => message.id === sent.id)
    ).toHaveLength(1)
  })
  function openComposer() {
    const other = { ...HOME, group: { ...HOME.group, id: 'g2' }, messages: [] }
    useBotGroupsStore.setState({
      homesByGroup: { g1: HOME, g2: other },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    const view = render(<GroupChatPanel groupId="g1" />)
    const input = screen.getByTestId('group-chat-input')
    fireEvent.change(input, { target: { value: 'draft for g1 @writer' } })
    return { input, view }
  }

  it('does not send while Enter confirms an IME candidate', () => {
    const { input } = openComposer()
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(sendApi).not.toHaveBeenCalled()
  })

  it('keeps a new draft typed while the previous message is sending', async () => {
    const { input } = openComposer()
    fireEvent.click(screen.getByTestId('group-chat-send'))
    fireEvent.change(input, { target: { value: 'next draft' } })
    await screen.findByTestId('group-message-m-sent')
    expect(input).toHaveValue('next draft')
  })

  it('never carries an unsent draft into a different group', () => {
    const { view } = openComposer()
    view.rerender(<GroupChatPanel groupId="g2" />)
    expect(screen.getByTestId('group-chat-input')).toHaveValue('')
    view.rerender(<GroupChatPanel groupId="g1" />)
    expect(screen.getByTestId('group-chat-input')).toHaveValue('draft for g1 @writer')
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

  it('keeps default recipients separate from a one-off mention and previews the union', async () => {
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    useBotWorkspaceStore.setState({
      bots: [
        { slug: 'writer', name: 'Writer' } as never,
        { slug: 'reviewer', name: 'Reviewer' } as never
      ]
    })
    sendApi.mockResolvedValueOnce({
      ok: true,
      data: {
        id: 'm-union',
        groupId: 'g1',
        senderKind: 'owner' as const,
        body: 'hello @reviewer',
        mentions: ['writer', 'reviewer'],
        createdAt: 31
      }
    })
    const view = render(<GroupChatPanel groupId="g1" />)
    fireEvent.click(screen.getByTestId('recipient-toggle-writer'))
    const input = screen.getByTestId('group-chat-input')
    fireEvent.change(input, { target: { value: 'hello @reviewer' } })
    expect(screen.getByTestId('recipient-toggle-writer')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('recipient-preview-writer')).toBeInTheDocument()
    expect(screen.getByTestId('recipient-preview-reviewer')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('group-chat-send'))
    await waitFor(() =>
      expect(sendApi).toHaveBeenCalledWith('g1', {
        body: 'hello @reviewer',
        mentions: ['writer']
      })
    )
    await screen.findByTestId('group-message-m-union')
    view.unmount()
    render(<GroupChatPanel groupId="g1" />)
    expect(screen.getByTestId('recipient-toggle-writer')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('recipient-mode-mentions')).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows explicit all-members sends and posts every member as explicit targets', async () => {
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    sendApi.mockResolvedValueOnce({
      ok: true,
      data: {
        id: 'm-all',
        groupId: 'g1',
        senderKind: 'owner' as const,
        body: 'standup',
        mentions: ['writer', 'reviewer'],
        createdAt: 32
      }
    })
    render(<GroupChatPanel groupId="g1" />)
    fireEvent.click(screen.getByTestId('recipient-mode-all'))
    expect(screen.getByTestId('group-recipient-preview')).toHaveAttribute(
      'data-recipient-mode',
      'all'
    )
    expect(screen.getByTestId('recipient-preview-writer')).toBeInTheDocument()
    expect(screen.getByTestId('recipient-preview-reviewer')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('group-chat-input'), { target: { value: 'standup' } })
    fireEvent.click(screen.getByTestId('group-chat-send'))
    await waitFor(() =>
      expect(sendApi).toHaveBeenCalledWith('g1', {
        body: 'standup',
        mentions: ['writer', 'reviewer']
      })
    )
  })

  it('blocks stale selected recipients and preserves the draft until they are fixed', () => {
    saveGroupRecipientPreference('g1', { mode: 'selected', selected: ['writer'] })
    const withoutWriter: BotGroupHome = {
      ...HOME,
      group: {
        ...HOME.group,
        members: [{ groupId: 'g1', botSlug: 'reviewer', joinedAt: 1 }]
      }
    }
    useBotGroupsStore.setState({
      groups: [withoutWriter.group],
      homesByGroup: { g1: withoutWriter },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const input = screen.getByTestId('group-chat-input')
    fireEvent.change(input, { target: { value: 'hello @reviewer' } })
    expect(screen.getByTestId('group-recipient-error')).toHaveTextContent('@writer')
    expect(screen.getByTestId('group-chat-send')).toBeDisabled()
    fireEvent.click(screen.getByTestId('group-chat-send'))
    expect(sendApi).not.toHaveBeenCalled()
    expect(input).toHaveValue('hello @reviewer')
  })

  it('blocks a message with no wake target and keeps the unsent draft', () => {
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const input = screen.getByTestId('group-chat-input')
    fireEvent.change(input, { target: { value: 'plain status without a target' } })
    expect(screen.getByTestId('group-recipient-error')).toHaveTextContent(
      'No group member would be woken'
    )
    expect(screen.getByTestId('group-chat-send')).toBeDisabled()
    fireEvent.click(screen.getByTestId('group-chat-send'))
    expect(sendApi).not.toHaveBeenCalled()
    expect(input).toHaveValue('plain status without a target')
  })

  it('shows the persistent failed member list per original message and blocks rapid repeat clicks', async () => {
    const ownerMessage = {
      id: 'm-owner',
      groupId: 'g1',
      senderKind: 'owner' as const,
      body: '@writer @reviewer status',
      mentions: ['writer', 'reviewer'],
      createdAt: 10
    }
    const failedHome: BotGroupHome = {
      ...HOME,
      failedDeliveries: [{ sourceMessageId: 'm-owner', targetBotSlugs: ['writer', 'reviewer'] }],
      messages: [
        ownerMessage,
        {
          id: 'm-fail-writer',
          groupId: 'g1',
          senderKind: 'system',
          body: 'Bot @writer could not reply to message m-owner: boom',
          mentions: ['writer'],
          createdAt: 20
        },
        {
          id: 'm-fail-reviewer',
          groupId: 'g1',
          senderKind: 'system',
          body: 'Bot @reviewer could not reply to message m-owner: timeout',
          mentions: ['reviewer'],
          createdAt: 25
        },
        {
          id: 'm-writer-m2-ok',
          groupId: 'g1',
          senderKind: 'bot',
          senderSlug: 'writer',
          body: 'later M2 reply from writer',
          mentions: [],
          createdAt: 35
        }
      ]
    }
    let resolveRetry!: (value: unknown) => void
    retryApi.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetry = resolve
        })
    )
    const refreshHome = vi.fn(async () => undefined)
    useBotGroupsStore.setState({
      groups: [failedHome.group],
      homesByGroup: { g1: failedHome },
      refreshHome,
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const retry = screen.getByTestId('group-retry-m-owner')
    expect(retry).toHaveTextContent('Retry 2 failed members')
    expect(retry).toHaveAttribute('data-retry-message', 'm-owner')
    expect(retry).toHaveAttribute('data-failed-bots', 'writer,reviewer')
    expect(screen.getByTestId('group-failed-target-m-owner-writer')).toHaveTextContent('@writer')
    expect(screen.getByTestId('group-failed-target-m-owner-reviewer')).toHaveTextContent(
      '@reviewer'
    )
    // System failure notes never carry their own retry action, even when a
    // later reply from the same member exists.
    expect(screen.queryByTestId('group-retry-m-fail-writer')).toBeNull()
    expect(screen.queryByTestId('group-retry-m-fail-reviewer')).toBeNull()
    expect(screen.getByTestId('group-message-m-writer-m2-ok')).toHaveTextContent(
      'later M2 reply from writer'
    )
    fireEvent.click(retry)
    fireEvent.click(retry)
    expect(retryApi).toHaveBeenCalledTimes(1)
    expect(retryApi).toHaveBeenCalledWith('g1', 'm-owner', ['writer', 'reviewer'])
    expect(retry).toBeDisabled()
    expect(retry).toHaveTextContent('Retrying…')
    resolveRetry({ ok: true, data: ownerMessage })
    await waitFor(() => expect(retry).toHaveAttribute('data-retry-status', 'idle'))
    expect(refreshHome).toHaveBeenCalledTimes(2)
    expect(retry).toBeEnabled()
  })

  it('derives retry visibility and scope only from refreshed queue state and clears after requeue', async () => {
    const ownerMessage = {
      id: 'm-owner',
      groupId: 'g1',
      senderKind: 'owner' as const,
      body: '@writer @reviewer status',
      mentions: ['writer', 'reviewer'],
      createdAt: 10
    }
    const failedHome: BotGroupHome = {
      ...HOME,
      failedDeliveries: [{ sourceMessageId: 'm-owner', targetBotSlugs: ['writer', 'reviewer'] }],
      messages: [
        ownerMessage,
        {
          id: 'm-fail-writer',
          groupId: 'g1',
          senderKind: 'system',
          body: 'Bot @writer could not reply to message m-owner: boom',
          mentions: ['writer'],
          createdAt: 20
        }
      ]
    }
    retryApi.mockResolvedValueOnce({ ok: true, data: ownerMessage })
    let refreshCalls = 0
    const refreshHome = vi.fn(async () => {
      refreshCalls += 1
      if (refreshCalls === 1) return // initial mount fetch
      const current = useBotGroupsStore.getState().homesByGroup.g1
      useBotGroupsStore.setState({
        homesByGroup: { g1: { ...current, failedDeliveries: [] } }
      })
    })
    useBotGroupsStore.setState({
      groups: [failedHome.group],
      homesByGroup: { g1: failedHome },
      refreshHome,
      markRead: vi.fn()
    })
    const view = render(<GroupChatPanel groupId="g1" />)
    await waitFor(() => expect(refreshHome).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('group-retry-m-owner'))
    await waitFor(() =>
      expect(retryApi).toHaveBeenCalledWith('g1', 'm-owner', ['writer', 'reviewer'])
    )
    await waitFor(() => expect(screen.queryByTestId('group-retry-m-owner')).toBeNull())
    // Old failure system note stays in the append-only timeline but no longer
    // offers a retry once the persistent queue is no longer failed.
    expect(screen.getByTestId('group-message-m-fail-writer')).toHaveTextContent(
      'Bot @writer could not reply to message m-owner: boom'
    )
    expect(screen.queryByTestId('group-failed-deliveries-m-owner')).toBeNull()

    // A fresh persisted failure list after reload shows the new actual target,
    // not a lingering local "Retried" state.
    const clearedHome = useBotGroupsStore.getState().homesByGroup.g1
    view.unmount()
    useBotGroupsStore.setState({
      homesByGroup: {
        g1: {
          ...clearedHome,
          failedDeliveries: [{ sourceMessageId: 'm-owner', targetBotSlugs: ['reviewer'] }]
        }
      },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    const retried = screen.getByTestId('group-retry-m-owner')
    expect(retried).toHaveTextContent('Retry @reviewer')
    expect(retried).toHaveAttribute('data-failed-bots', 'reviewer')
    expect(screen.queryByTestId('group-failed-target-m-owner-writer')).toBeNull()
    expect(screen.getByTestId('group-failed-target-m-owner-reviewer')).toBeInTheDocument()
  })

  it('refreshes after the failed target set changed and retries only the newly displayed list', async () => {
    const ownerMessage = {
      id: 'm-owner',
      groupId: 'g1',
      senderKind: 'owner' as const,
      body: '@writer status',
      mentions: ['writer'],
      createdAt: 10
    }
    const initialHome: BotGroupHome = {
      ...HOME,
      failedDeliveries: [{ sourceMessageId: 'm-owner', targetBotSlugs: ['writer'] }],
      messages: [
        ownerMessage,
        {
          id: 'm-fail-writer',
          groupId: 'g1',
          senderKind: 'system',
          body: 'Bot @writer could not reply to message m-owner: boom',
          mentions: ['writer'],
          createdAt: 20
        }
      ]
    }
    retryApi
      .mockResolvedValueOnce({
        ok: false,
        message:
          'failed group members for message m-owner changed since this retry was requested (current: @writer, @reviewer); refresh and click Retry again'
      })
      .mockResolvedValueOnce({ ok: true, data: ownerMessage })
    let refreshCalls = 0
    const refreshHome = vi.fn(async () => {
      refreshCalls += 1
      if (refreshCalls === 1) return // initial mount fetch
      if (refreshCalls === 2) {
        const current = useBotGroupsStore.getState().homesByGroup.g1
        useBotGroupsStore.setState({
          homesByGroup: {
            g1: {
              ...current,
              failedDeliveries: [
                { sourceMessageId: 'm-owner', targetBotSlugs: ['writer', 'reviewer'] }
              ]
            }
          }
        })
      }
    })
    useBotGroupsStore.setState({
      groups: [initialHome.group],
      homesByGroup: { g1: initialHome },
      refreshHome,
      markRead: vi.fn()
    })
    render(<GroupChatPanel groupId="g1" />)
    await waitFor(() => expect(refreshHome).toHaveBeenCalledTimes(1))
    const first = screen.getByTestId('group-retry-m-owner')
    expect(first).toHaveTextContent('Retry @writer')
    fireEvent.click(first)
    await waitFor(() => expect(retryApi).toHaveBeenCalledWith('g1', 'm-owner', ['writer']))
    await waitFor(() =>
      expect(screen.getByTestId('group-retry-m-owner')).toHaveTextContent('Retry 2 failed members')
    )
    const updated = screen.getByTestId('group-retry-m-owner')
    expect(updated).toHaveAttribute('data-failed-bots', 'writer,reviewer')
    expect(screen.getByTestId('group-failed-target-m-owner-reviewer')).toBeInTheDocument()
    await waitFor(() => expect(updated).toHaveAttribute('data-retry-status', 'idle'))
    fireEvent.click(updated)
    await waitFor(() => expect(retryApi).toHaveBeenCalledTimes(2))
    expect(retryApi).toHaveBeenNthCalledWith(2, 'g1', 'm-owner', ['writer', 'reviewer'])
    await waitFor(() => expect(refreshHome).toHaveBeenCalledTimes(3))
  })

  it('mounts group-scoped approval cards in the group main panel alongside the group timeline', () => {
    useBotGroupsStore.setState({
      groups: [HOME.group],
      homesByGroup: { g1: HOME },
      refreshHome: vi.fn(async () => undefined),
      markRead: vi.fn()
    })
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 'group-g1',
          agentId: 'agent-1',
          title: 'Writer group turn',
          cwd: '/work',
          projectId: 'p1',
          createdAt: 1,
          lastActivityAt: 2,
          messageCount: 0,
          status: 'active',
          botSlug: 'writer',
          botSessionKind: 'group',
          refId: 'group:g1'
        }
      ],
      pendingPermissions: {
        'req-main-ui': {
          requestId: 'req-main-ui',
          agentId: 'agent-1',
          sessionId: 'group-g1',
          options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
          toolCall: { toolCallId: 'tc-main-ui', title: 'main-ui-approval-tool', kind: 'execute' }
        }
      }
    })
    render(<GroupChatPanel groupId="g1" />)
    const panel = screen.getByTestId('group-chat-panel')
    const approvals = within(panel).getByTestId('group-approvals')
    expect(approvals).toHaveAttribute('data-group-id', 'g1')
    expect(within(approvals).getByTestId('group-approval-req-main-ui')).toHaveAttribute(
      'data-bot-slug',
      'writer'
    )
    expect(within(approvals).getByText('main-ui-approval-tool')).toBeInTheDocument()
    expect(within(panel).getByTestId('group-chat-messages')).toBeInTheDocument()
    expect(within(panel).getByRole('heading', { name: 'Review crew' })).toBeInTheDocument()
  })
})
