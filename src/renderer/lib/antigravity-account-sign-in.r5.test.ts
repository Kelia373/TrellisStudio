import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import {
  ANTIGRAVITY_SIGN_IN_TIMEOUT_MS,
  signInAntigravityAccount
} from './antigravity-account-sign-in'

const { api, authenticateAgent, killAgent } = vi.hoisted(() => ({
  api: { startLogin: vi.fn() },
  authenticateAgent: vi.fn(),
  killAgent: vi.fn()
}))

vi.mock('@/lib/antigravity-accounts-api', () => ({ antigravityAccountsApi: api }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

import { subscribeAntigravityAccountList } from '@/lib/antigravity-account-list'

beforeEach(() => {
  vi.clearAllMocks()
  authenticateAgent.mockResolvedValue(true)
  killAgent.mockResolvedValue(undefined)
  api.startLogin.mockResolvedValue({
    agentId: 'agent-sign-in',
    capabilities: {},
    authMethods: [
      { id: 'oauth-personal', name: 'Log in with Google' },
      { id: 'oauth-business', name: 'Log in with Gemini Enterprise' }
    ]
  })
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [
      {
        id: 'acp-registry:antigravity-acp',
        name: 'Antigravity',
        command: 'agy_acp_server',
        args: [],
        env: {}
      }
    ],
    authenticateAgent,
    killAgent
  } as never)
})

describe('antigravity account sign-in status sync', () => {
  it('announces the exact provider account only after the callback succeeds', async () => {
    const events: Array<{ reason?: string; accountId?: string }> = []
    const unsubscribe = subscribeAntigravityAccountList((change) => {
      events.push(change as { reason?: string; accountId?: string })
    })
    try {
      await signInAntigravityAccount('work', 'oauth-personal')
      expect(events).toContainEqual({ reason: 'sign-in', accountId: 'work' })

      events.length = 0
      authenticateAgent.mockRejectedValueOnce(new Error('The sign-in timed out.'))
      await expect(signInAntigravityAccount('work', 'oauth-personal')).rejects.toThrow(
        'The sign-in timed out.'
      )
      expect(events).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it('does not announce a cancelled or late superseded attempt as the new account login', async () => {
    vi.useFakeTimers()
    const events: Array<{ reason?: string; accountId?: string }> = []
    const unsubscribe = subscribeAntigravityAccountList((change) => {
      events.push(change as { reason?: string; accountId?: string })
    })
    try {
      authenticateAgent.mockImplementationOnce(() => new Promise(() => {}))
      const timedOut = signInAntigravityAccount('work', 'oauth-personal').catch(
        (error: unknown) => error
      )
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_SIGN_IN_TIMEOUT_MS)
      await timedOut
      expect(events).toEqual([])

      api.startLogin.mockResolvedValueOnce({
        agentId: 'agent-retry',
        capabilities: {},
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
      })
      authenticateAgent.mockResolvedValueOnce(true)
      await signInAntigravityAccount('work', 'oauth-personal')
      expect(events).toEqual([{ reason: 'sign-in', accountId: 'work' }])
    } finally {
      unsubscribe()
      vi.useRealTimers()
    }
  })
})
