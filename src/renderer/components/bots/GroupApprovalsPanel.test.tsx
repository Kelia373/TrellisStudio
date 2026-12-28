import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  subscribeSession,
  respondPermission,
  logFrontendError,
  loadSessionIndex,
  runHistoryWipeMigration,
  watchSubscribe
} = vi.hoisted(() => ({
  subscribeSession: vi.fn(async (_sessionId: string) => {}),
  respondPermission: vi.fn(async (_agentId: string, _requestId: string, _optionId?: string) => {}),
  logFrontendError: vi.fn(async () => {}),
  loadSessionIndex: vi.fn(async () => [] as unknown[]),
  runHistoryWipeMigration: vi.fn(async () => {}),
  watchSubscribe: vi.fn((_name: string, _handlers: unknown) => vi.fn())
}))

vi.mock('@/lib/acp-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/acp-api')>()
  return {
    ...actual,
    acpApi: {
      ...actual.acpApi,
      respondPermission
    }
  }
})

vi.mock('@/lib/acp-transport', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/acp-transport')>()
  return {
    ...actual,
    getAcpTransport: () =>
      ({
        subscribeSession,
        watches: { subscribe: watchSubscribe }
      }) as never
  }
})

vi.mock('@/lib/acp-history-persistence', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex,
    runHistoryWipeMigration
  }
})

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => true,
  cleanupTauriListener: vi.fn()
}))

vi.mock('@/lib/log-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/log-api')>()
  return { ...actual, logFrontendError }
})

vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => false }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }))

import { WS_ERROR_CODES } from '@shared/types/web-protocol.types'
import { useAcpHistory } from '@/hooks/use-acp-history'
import type { PermissionRequestEvent } from '@/lib/acp-api'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { AcpTransportError } from '@/lib/acp-transport'
import { useAcpStore } from '@/stores/acp-store'
import { syncPendingPrompts } from '@/stores/acp-store/pending-permission-sync'
import { FRESH } from '../../stores/acp-store/testkit'
import { GroupApprovalsPanel } from './GroupApprovalsPanel'

function indexEntry(overrides: Partial<SessionIndexEntry> & { id: string }): SessionIndexEntry {
  return {
    agentId: 'agent-1',
    title: 'Group session',
    cwd: '/work',
    projectId: 'p1',
    createdAt: 1,
    lastActivityAt: 2,
    messageCount: 0,
    status: 'active',
    ...overrides
  }
}

const G1_SESSION = indexEntry({
  id: 'group-g1',
  botSlug: 'writer',
  botSessionKind: 'group',
  refId: 'group:g1'
})
const G1_SECOND_SESSION = indexEntry({
  id: 'group-g1-reviewer',
  agentId: 'agent-2',
  botSlug: 'reviewer',
  botSessionKind: 'group',
  refId: 'group:g1'
})
const G2_SESSION = indexEntry({
  id: 'group-g2',
  agentId: 'agent-g2',
  botSlug: 'writer',
  botSessionKind: 'group',
  refId: 'group:g2'
})
const CHAT_SESSION = indexEntry({
  id: 'bot-chat',
  botSlug: 'writer',
  botSessionKind: 'chat'
})
const TASK_WITH_SAME_REF = indexEntry({
  id: 'task-same-ref',
  botSlug: 'writer',
  botSessionKind: 'task',
  refId: 'group:g1'
})
const CLOSED_GROUP_SESSION = indexEntry({
  id: 'closed-group-g1',
  botSlug: 'writer',
  botSessionKind: 'group',
  refId: 'group:g1',
  status: 'closed'
})
const ARCHIVED_GROUP_SESSION = indexEntry({
  id: 'archived-group-g1',
  botSlug: 'writer',
  botSessionKind: 'group',
  refId: 'group:g1',
  archivedAt: 5
})

// Literal JSON shape emitted by desktop `acp_history_list` after #125:
// required camelCase fields plus optional bot layering only when present;
// absent optional keys stay absent (never `undefined`/`null`).
const HOST_IPC_GROUP_ACTIVE = {
  id: 'host-group-g1',
  agentId: 'agent-1',
  agentConfigId: 'claude',
  title: 'Host group session',
  cwd: '/work',
  projectId: 'p1',
  createdAt: 1,
  lastActivityAt: 2,
  messageCount: 0,
  status: 'active',
  discovered: false,
  modelId: 'claude-opus',
  modelName: 'Claude Opus',
  botSlug: 'writer',
  botHome: false,
  botSessionKind: 'group',
  refId: 'group:g1'
} satisfies SessionIndexEntry

const HOST_IPC_GROUP_ARCHIVED = {
  id: 'host-group-g1-archived',
  agentId: 'agent-1',
  title: 'Host archived group session',
  cwd: '/work',
  projectId: 'p1',
  createdAt: 1,
  lastActivityAt: 3,
  messageCount: 0,
  status: 'closed',
  discovered: false,
  botSlug: 'writer',
  botHome: false,
  botSessionKind: 'group',
  refId: 'group:g1',
  archivedAt: 5
} satisfies SessionIndexEntry

const HOST_IPC_GROUP_CROSS = {
  id: 'host-group-g2',
  agentId: 'agent-g2',
  title: 'Host other group session',
  cwd: '/work',
  projectId: 'p1',
  createdAt: 1,
  lastActivityAt: 4,
  messageCount: 0,
  status: 'active',
  discovered: false,
  botSlug: 'writer',
  botHome: false,
  botSessionKind: 'group',
  refId: 'group:g2'
} satisfies SessionIndexEntry

const HOST_IPC_ORDINARY = {
  id: 'host-ordinary-chat',
  agentId: 'agent-chat',
  title: 'Host ordinary chat',
  cwd: '/work',
  projectId: 'p1',
  createdAt: 1,
  lastActivityAt: 1,
  messageCount: 0,
  status: 'active',
  discovered: false
} satisfies SessionIndexEntry

function permissionEvent(
  requestId: string,
  sessionId: string,
  toolTitle: string,
  agentId = 'agent-1'
): PermissionRequestEvent {
  return {
    agentId,
    sessionId,
    requestId,
    toolCall: { toolCallId: `tc-${requestId}`, title: toolTitle, kind: 'execute' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
    ]
  }
}

function emitPermission(
  requestId: string,
  sessionId: string,
  toolTitle: string,
  agentId = 'agent-1'
): void {
  act(() => {
    useAcpStore
      .getState()
      ._onPermissionRequest(permissionEvent(requestId, sessionId, toolTitle, agentId))
  })
}

function HistoryApprovalsHarness(): React.JSX.Element {
  useAcpHistory()
  return <GroupApprovalsPanel groupId="g1" />
}

beforeEach(() => {
  useAcpStore.setState(FRESH)
  subscribeSession.mockReset().mockResolvedValue(undefined)
  respondPermission.mockReset().mockResolvedValue(undefined)
  logFrontendError.mockReset().mockResolvedValue(undefined)
  loadSessionIndex.mockReset().mockResolvedValue([])
  runHistoryWipeMigration.mockReset().mockResolvedValue(undefined)
  watchSubscribe.mockReset().mockImplementation(() => vi.fn())
})

afterEach(() => {
  cleanup()
})

describe('GroupApprovalsPanel', () => {
  it('subscribes this group only and shows real permission events only for its group sessions', async () => {
    useAcpStore.setState({
      sessionIndex: [
        G1_SESSION,
        G1_SECOND_SESSION,
        G2_SESSION,
        CHAT_SESSION,
        TASK_WITH_SAME_REF,
        CLOSED_GROUP_SESSION,
        ARCHIVED_GROUP_SESSION
      ]
    })
    render(<GroupApprovalsPanel groupId="g1" />)

    expect(subscribeSession).toHaveBeenCalledWith('group-g1')
    expect(subscribeSession).toHaveBeenCalledWith('group-g1-reviewer')
    expect(subscribeSession).not.toHaveBeenCalledWith('group-g2')
    expect(subscribeSession).not.toHaveBeenCalledWith('bot-chat')
    expect(subscribeSession).not.toHaveBeenCalledWith('task-same-ref')
    expect(subscribeSession).not.toHaveBeenCalledWith('closed-group-g1')
    expect(subscribeSession).not.toHaveBeenCalledWith('archived-group-g1')

    emitPermission('req-g1', 'group-g1', 'g1-only-tool')
    emitPermission('req-g2', 'group-g2', 'g2-other-tool', 'agent-g2')
    emitPermission('req-chat', 'bot-chat', 'chat-tool')
    emitPermission('req-task', 'task-same-ref', 'task-tool')

    expect(screen.getByText('g1-only-tool')).toBeInTheDocument()
    expect(screen.getByTestId('group-approvals')).toHaveAttribute('data-group-id', 'g1')
    expect(screen.getAllByTestId('permission-prompt')).toHaveLength(1)
    expect(screen.queryByText('g2-other-tool')).toBeNull()
    expect(screen.queryByText('chat-tool')).toBeNull()
    expect(screen.queryByText('task-tool')).toBeNull()

    await waitFor(() => expect(subscribeSession).toHaveBeenCalledTimes(2))
    // Both this group's active sessions are subscribed even before a request arrives.
    expect(new Set(subscribeSession.mock.calls.map(([id]) => id))).toEqual(
      new Set(['group-g1', 'group-g1-reviewer'])
    )
  })

  it('shows a request restored before mount and stacks all blocked sessions of this group', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION, G1_SECOND_SESSION] })
    emitPermission('req-before-mount', 'group-g1', 'before-mount-tool')
    render(<GroupApprovalsPanel groupId="g1" />)

    expect(screen.getByText('before-mount-tool')).toBeInTheDocument()
    emitPermission('req-second-member', 'group-g1-reviewer', 'reviewer-tool', 'agent-2')

    expect(screen.getByText('reviewer-tool')).toBeInTheDocument()
    expect(screen.getAllByTestId('permission-prompt')).toHaveLength(2)
    expect(screen.getByTestId('group-approval-req-before-mount')).toHaveAttribute(
      'data-bot-slug',
      'writer'
    )
    expect(screen.getByTestId('group-approval-req-second-member')).toHaveAttribute(
      'data-bot-slug',
      'reviewer'
    )
  })

  it('answers allow then reject once each with the exact request and clears each card', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION] })
    render(<GroupApprovalsPanel groupId="g1" />)

    emitPermission('req-allow', 'group-g1', 'allow-tool')
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith('agent-1', 'req-allow', 'allow-once')
    )
    expect(respondPermission).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText('allow-tool')).toBeNull())

    emitPermission('req-reject', 'group-g1', 'reject-tool')
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith('agent-1', 'req-reject', 'reject-once')
    )
    expect(respondPermission).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByTestId('permission-prompt')).toBeNull())
  })

  it('answers a double click at most once while the first response is in flight', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION] })
    render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-double', 'group-g1', 'double-tool')

    let finish: () => void = () => {}
    respondPermission.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve))
    )
    const allow = screen.getByRole('button', { name: 'Allow once' })
    act(() => {
      allow.click()
      allow.click()
    })

    expect(respondPermission).toHaveBeenCalledTimes(1)
    expect(respondPermission).toHaveBeenCalledWith('agent-1', 'req-double', 'allow-once')
    await act(async () => {
      finish()
    })
    await waitFor(() => expect(screen.queryByTestId('permission-prompt')).toBeNull())
  })

  it('hides another group on switch and a stale click from the old group cannot answer it', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION, G2_SESSION] })
    const view = render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-g1-switch', 'group-g1', 'g1-before-switch')
    emitPermission('req-g2-switch', 'group-g2', 'g2-after-switch', 'agent-g2')

    expect(screen.getByText('g1-before-switch')).toBeInTheDocument()
    expect(screen.queryByText('g2-after-switch')).toBeNull()
    const oldAllow = screen.getByRole('button', { name: 'Allow once' })

    subscribeSession.mockClear()
    view.rerender(<GroupApprovalsPanel groupId="g2" />)

    expect(screen.queryByText('g1-before-switch')).toBeNull()
    expect(screen.getByText('g2-after-switch')).toBeInTheDocument()
    expect(screen.getByTestId('group-approvals')).toHaveAttribute('data-group-id', 'g2')

    act(() => oldAllow.click())
    expect(respondPermission).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith('agent-g2', 'req-g2-switch', 'allow-once')
    )
    expect(respondPermission).toHaveBeenCalledTimes(1)
  })

  it('drops an expired request when the turn ends and a stale click cannot answer it', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION] })
    render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-expired', 'group-g1', 'expired-tool')
    const oldAllow = screen.getByRole('button', { name: 'Allow once' })

    act(() => {
      useAcpStore.getState()._onPromptComplete({
        agentId: 'agent-1',
        sessionId: 'group-g1',
        stopReason: 'cancelled'
      })
    })

    await waitFor(() => expect(screen.queryByText('expired-tool')).toBeNull())
    act(() => oldAllow.click())
    expect(respondPermission).not.toHaveBeenCalled()
  })

  it('labels each card with the verified member and session, and answers only the clicked card', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION, G1_SECOND_SESSION] })
    render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-writer-shared', 'group-g1', 'shared-build-tool')
    emitPermission('req-reviewer-shared', 'group-g1-reviewer', 'shared-build-tool', 'agent-2')

    const writerCard = screen.getByTestId('group-approval-req-writer-shared')
    const reviewerCard = screen.getByTestId('group-approval-req-reviewer-shared')
    expect(writerCard).toHaveAttribute('data-bot-slug', 'writer')
    expect(reviewerCard).toHaveAttribute('data-bot-slug', 'reviewer')
    expect(writerCard).toHaveAccessibleName('Approval for @writer in session group-g1')
    expect(reviewerCard).toHaveAccessibleName('Approval for @reviewer in session group-g1-reviewer')
    expect(
      within(writerCard).getByTestId('group-approval-owner-req-writer-shared')
    ).toHaveTextContent('@writer')
    expect(
      within(writerCard).getByTestId('group-approval-session-req-writer-shared')
    ).toHaveTextContent('Session group-g1')
    expect(
      within(reviewerCard).getByTestId('group-approval-owner-req-reviewer-shared')
    ).toHaveTextContent('@reviewer')
    expect(
      within(reviewerCard).getByTestId('group-approval-session-req-reviewer-shared')
    ).toHaveTextContent('Session group-g1-reviewer')

    fireEvent.click(within(reviewerCard).getByRole('button', { name: 'Allow once' }))

    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith('agent-2', 'req-reviewer-shared', 'allow-once')
    )
    expect(respondPermission).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(screen.queryByTestId('group-approval-req-reviewer-shared')).toBeNull()
    )
    expect(screen.getByTestId('group-approval-req-writer-shared')).toBeInTheDocument()
  })

  it('does not guess a member when the session index has no verified identity', () => {
    const unidentified = indexEntry({
      id: 'group-g1-unknown',
      botSessionKind: 'group',
      refId: 'group:g1'
    })
    useAcpStore.setState({ sessionIndex: [G1_SESSION, unidentified] })
    render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-unknown', 'group-g1-unknown', 'unknown-owner-tool')

    const card = screen.getByTestId('group-approval-req-unknown')
    expect(card).toHaveAccessibleName('Approval for Unknown member in session group-g1-unknown')
    const ownerLabel = within(card).getByTestId('group-approval-owner-req-unknown')
    expect(ownerLabel).toHaveTextContent('Unknown member')
    expect(ownerLabel).not.toHaveTextContent('@')
    expect(card).not.toHaveTextContent('@writer')
    expect(within(card).getByTestId('group-approval-session-req-unknown')).toHaveTextContent(
      'Session group-g1-unknown'
    )
    expect(card).toHaveAttribute('data-bot-slug', '')
  })

  it('goes from an empty index through host creation, index refresh and failed-subscribe recovery without remounting or duplicate subscribe', async () => {
    render(<HistoryApprovalsHarness />)

    await waitFor(() => expect(loadSessionIndex).toHaveBeenCalledTimes(1))
    expect(subscribeSession).not.toHaveBeenCalled()
    expect(screen.queryByTestId('group-approvals')).toBeNull()

    const handlers = watchSubscribe.mock.calls.find(([name]) => name === 'chat_history')?.[1] as
      | { onDelta?: () => void }
      | undefined
    expect(handlers?.onDelta).toBeTypeOf('function')

    let attempts = 0
    subscribeSession.mockImplementation(async (sessionId: string) => {
      attempts += 1
      if (attempts === 1) throw new Error('temporary subscribe failure')
      syncPendingPrompts(useAcpStore.getState, useAcpStore.setState, sessionId, {
        permissions: [permissionEvent('req-host-first', sessionId, 'host-first-approval')],
        questions: null,
        elicitations: null,
        mcpInstalls: null
      })
    })

    loadSessionIndex.mockResolvedValueOnce([G1_SESSION])
    await act(async () => {
      handlers?.onDelta?.()
    })
    await waitFor(() =>
      expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === 'group-g1')).toBe(
        true
      )
    )
    await waitFor(() => expect(subscribeSession).toHaveBeenCalledWith('group-g1'))
    expect(subscribeSession).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('host-first-approval')).toBeNull()
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'GroupApprovalsPanel.subscribe' })
    )

    await waitFor(() => expect(subscribeSession).toHaveBeenCalledTimes(2), { timeout: 2000 })
    await waitFor(() => expect(screen.getByText('host-first-approval')).toBeInTheDocument())
    expect(useAcpStore.getState().pendingPermissions['req-host-first']).toMatchObject({
      requestId: 'req-host-first',
      sessionId: 'group-g1',
      agentId: 'agent-1'
    })

    loadSessionIndex.mockResolvedValueOnce([
      { ...G1_SESSION, title: 'Writer after first turn', lastActivityAt: 10 }
    ])
    await act(async () => {
      handlers?.onDelta?.()
    })
    await waitFor(() =>
      expect(
        useAcpStore.getState().sessionIndex.find((entry) => entry.id === 'group-g1')?.title
      ).toBe('Writer after first turn')
    )
    expect(subscribeSession).toHaveBeenCalledTimes(2)

    const card = screen.getByTestId('group-approval-req-host-first')
    fireEvent.click(within(card).getByRole('button', { name: 'Allow once' }))
    await waitFor(() =>
      expect(respondPermission).toHaveBeenCalledWith('agent-1', 'req-host-first', 'allow-once')
    )
    expect(respondPermission).toHaveBeenCalledTimes(1)
  })

  it('subscribes only the active group session from desktop host-shaped entries and follows later desktop index refreshes', async () => {
    loadSessionIndex.mockResolvedValueOnce([
      HOST_IPC_GROUP_ACTIVE,
      HOST_IPC_GROUP_ARCHIVED,
      HOST_IPC_GROUP_CROSS,
      HOST_IPC_ORDINARY
    ])
    render(<HistoryApprovalsHarness />)

    await waitFor(() => expect(loadSessionIndex).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(subscribeSession).toHaveBeenCalledWith(HOST_IPC_GROUP_ACTIVE.id))
    expect(subscribeSession).toHaveBeenCalledTimes(1)
    expect(subscribeSession).not.toHaveBeenCalledWith(HOST_IPC_GROUP_ARCHIVED.id)
    expect(subscribeSession).not.toHaveBeenCalledWith(HOST_IPC_GROUP_CROSS.id)
    expect(subscribeSession).not.toHaveBeenCalledWith(HOST_IPC_ORDINARY.id)

    const index = useAcpStore.getState().sessionIndex
    expect(index.find((entry) => entry.id === HOST_IPC_GROUP_ACTIVE.id)).toMatchObject({
      botSlug: 'writer',
      botSessionKind: 'group',
      refId: 'group:g1'
    })
    expect('archivedAt' in HOST_IPC_GROUP_ACTIVE).toBe(false)
    expect(index.find((entry) => entry.id === HOST_IPC_GROUP_ACTIVE.id)?.archivedAt).toBeUndefined()
    expect(index.find((entry) => entry.id === HOST_IPC_GROUP_ARCHIVED.id)?.archivedAt).toBe(5)
    const ordinary = index.find((entry) => entry.id === HOST_IPC_ORDINARY.id)
    expect(ordinary?.botSlug).toBeUndefined()
    expect(ordinary?.botHome).toBeUndefined()
    expect(ordinary?.botSessionKind).toBeUndefined()
    expect(ordinary?.refId).toBeUndefined()
    expect(ordinary?.archivedAt).toBeUndefined()

    emitPermission('req-host-active', HOST_IPC_GROUP_ACTIVE.id, 'host-active-tool')
    emitPermission('req-host-archived', HOST_IPC_GROUP_ARCHIVED.id, 'host-archived-tool')
    emitPermission('req-host-cross', HOST_IPC_GROUP_CROSS.id, 'host-cross-tool')
    emitPermission('req-host-ordinary', HOST_IPC_ORDINARY.id, 'host-ordinary-tool')
    expect(screen.getByText('host-active-tool')).toBeInTheDocument()
    expect(screen.queryByText('host-archived-tool')).toBeNull()
    expect(screen.queryByText('host-cross-tool')).toBeNull()
    expect(screen.queryByText('host-ordinary-tool')).toBeNull()

    const handlers = watchSubscribe.mock.calls.find(([name]) => name === 'chat_history')?.[1] as
      | { onDelta?: () => void }
      | undefined
    expect(handlers?.onDelta).toBeTypeOf('function')

    loadSessionIndex.mockResolvedValueOnce([
      { ...HOST_IPC_GROUP_ACTIVE, title: 'Host group session refreshed', lastActivityAt: 10 },
      HOST_IPC_GROUP_ARCHIVED,
      HOST_IPC_GROUP_CROSS,
      HOST_IPC_ORDINARY
    ])
    await act(async () => {
      handlers?.onDelta?.()
    })
    await waitFor(() =>
      expect(
        useAcpStore.getState().sessionIndex.find((entry) => entry.id === HOST_IPC_GROUP_ACTIVE.id)
          ?.title
      ).toBe('Host group session refreshed')
    )
    expect(subscribeSession).toHaveBeenCalledTimes(1)
    expect(screen.getByText('host-active-tool')).toBeInTheDocument()

    loadSessionIndex.mockResolvedValueOnce([
      { ...HOST_IPC_GROUP_ACTIVE, status: 'closed', archivedAt: 11, lastActivityAt: 12 },
      HOST_IPC_GROUP_ARCHIVED,
      HOST_IPC_GROUP_CROSS,
      HOST_IPC_ORDINARY
    ])
    await act(async () => {
      handlers?.onDelta?.()
    })
    await waitFor(() => expect(screen.queryByText('host-active-tool')).toBeNull())
    expect(subscribeSession).toHaveBeenCalledTimes(1)
  })

  it('does not restore a card when the host reports the request is stale', async () => {
    useAcpStore.setState({ sessionIndex: [G1_SESSION] })
    render(<GroupApprovalsPanel groupId="g1" />)
    emitPermission('req-stale', 'group-g1', 'stale-tool')
    respondPermission.mockRejectedValueOnce(
      new AcpTransportError(WS_ERROR_CODES.STALE, 'no outstanding permission for this requestId')
    )

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))

    await waitFor(() => expect(respondPermission).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('permission-prompt')).toBeNull())
    expect(useAcpStore.getState().pendingPermissions['req-stale']).toBeUndefined()
  })
})
