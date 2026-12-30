import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpSession } from '@/stores/acp-store'
import { useAcpStore } from '@/stores/acp-store'

const { mockList, mockDismiss, mockConsume, mockDiscard } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockDismiss: vi.fn(),
  mockConsume: vi.fn(),
  mockDiscard: vi.fn()
}))

vi.mock('./new-chat/open-new-chat', () => ({
  discardAndStartNewChat: mockDiscard
}))

vi.mock('@/lib/session-recovery-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/session-recovery-api')>()
  return {
    ...actual,
    listInterruptedSessions: mockList,
    dismissInterruptedSession: mockDismiss,
    consumeInterruptedSession: mockConsume
  }
})

import {
  RECOVERY_CONTINUE_PROMPT,
  resetSessionRecoveryStoreForTest
} from '@/hooks/use-session-recovery'
import type { InterruptedTurnRecord } from '@/lib/session-recovery-api'
import { InterruptedSessionBanner } from './InterruptedSessionBanner'

const mockOpen = vi.fn(async () => {})
const mockSend = vi.fn(async () => {})

function interrupted(overrides: Partial<InterruptedTurnRecord> = {}): InterruptedTurnRecord {
  return {
    sessionId: 's1',
    turnId: 'turn:s1:1',
    startedAtMs: 1_700_000_000_000,
    promptPreview: 'finish the task',
    isBotTask: false,
    ...overrides
  }
}

function seedSession(
  sessionId: string,
  status: 'active' | 'closed' | 'error',
  overrides: Partial<AcpSession> = {}
): void {
  const session = {
    id: sessionId,
    agentId: 'agent-1',
    status,
    cwd: '/work',
    openTurnId: null,
    activeTurn: false,
    agentWorking: false,
    ...overrides
  } as unknown as AcpSession
  useAcpStore.setState({
    sessions: { [sessionId]: session },
    openHistorySession: mockOpen as unknown as ReturnType<
      typeof useAcpStore.getState
    >['openHistorySession'],
    sendPrompt: mockSend as unknown as ReturnType<typeof useAcpStore.getState>['sendPrompt']
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockList.mockResolvedValue([])
  mockDismiss.mockResolvedValue(undefined)
  mockConsume.mockResolvedValue(undefined)
  mockDiscard.mockResolvedValue(undefined)
  resetSessionRecoveryStoreForTest()
  useAcpStore.setState({ sessions: {} })
})

describe('InterruptedSessionBanner', () => {
  it('shows the restrained recovery notice with Continue task and Dismiss actions', async () => {
    mockList.mockResolvedValue([interrupted()])
    seedSession('s1', 'closed')

    render(<InterruptedSessionBanner sessionId="s1" />)

    expect(
      await screen.findByText('This task was interrupted by a restart or power loss.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue task' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument()
    expect(screen.getByTestId('interrupted-session-banner')).toHaveAttribute('aria-live', 'polite')
  })

  it('renders nothing for another session or while the session turn is running', async () => {
    mockList.mockResolvedValue([interrupted()])
    seedSession('s1', 'active', { activeTurn: true })

    render(<InterruptedSessionBanner sessionId="s1" />)
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('interrupted-session-banner')).toBeNull()

    render(<InterruptedSessionBanner sessionId="other" />)
    await waitFor(() => expect(screen.queryByTestId('interrupted-session-banner')).toBeNull())
  })

  it('Continue task consumes the marker, loads the closed session and sends the continuation prompt', async () => {
    mockList.mockResolvedValue([interrupted()])
    seedSession('s1', 'closed')

    render(<InterruptedSessionBanner sessionId="s1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue task' }))

    await waitFor(() => expect(mockConsume).toHaveBeenCalledWith('s1', 'turn:s1:1'))
    await waitFor(() => expect(mockOpen).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith('s1', RECOVERY_CONTINUE_PROMPT))
    await waitFor(() => expect(screen.queryByTestId('interrupted-session-banner')).toBeNull())
  })

  it('Continue task sends straight into an already live session without reopening', async () => {
    mockList.mockResolvedValue([interrupted({ turnId: 'turn:s1:live' })])
    seedSession('s1', 'active')

    render(<InterruptedSessionBanner sessionId="s1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Continue task' }))

    await waitFor(() => expect(mockConsume).toHaveBeenCalledWith('s1', 'turn:s1:live'))
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith('s1', RECOVERY_CONTINUE_PROMPT))
    expect(mockOpen).not.toHaveBeenCalled()
  })

  it('Discard & new chat dismisses the interruption and discards the stuck chat', async () => {
    mockList.mockResolvedValue([interrupted()])
    seedSession('s1', 'error')

    render(<InterruptedSessionBanner sessionId="s1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Discard & new chat' }))

    await waitFor(() => expect(mockDismiss).toHaveBeenCalledWith('s1', 'turn:s1:1'))
    await waitFor(() => expect(mockDiscard).toHaveBeenCalledWith('s1'))
    await waitFor(() => expect(screen.queryByTestId('interrupted-session-banner')).toBeNull())
  })

  it('Dismiss permanently clears the notice (also after remount)', async () => {
    mockList.mockResolvedValue([interrupted()])
    seedSession('s1', 'active')

    const { unmount } = render(<InterruptedSessionBanner sessionId="s1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))

    await waitFor(() => expect(mockDismiss).toHaveBeenCalledWith('s1', 'turn:s1:1'))
    await waitFor(() => expect(screen.queryByTestId('interrupted-session-banner')).toBeNull())
    unmount()

    render(<InterruptedSessionBanner sessionId="s1" />)
    expect(screen.queryByTestId('interrupted-session-banner')).toBeNull()
    expect(mockList).toHaveBeenCalledTimes(1)
  })
})
