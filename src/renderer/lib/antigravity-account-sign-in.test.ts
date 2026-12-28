import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import {
  ANTIGRAVITY_SIGN_IN_TIMEOUT_MS,
  cancelAntigravitySignIn,
  isAntigravitySignInCancelled,
  signInAntigravityAccount
} from './antigravity-account-sign-in'

const { api, authenticateAgent, killAgent, listCatalog } = vi.hoisted(() => ({
  api: { startLogin: vi.fn() },
  authenticateAgent: vi.fn(),
  killAgent: vi.fn(),
  listCatalog: vi.fn()
}))

vi.mock('@/lib/antigravity-accounts-api', () => ({ antigravityAccountsApi: api }))
vi.mock('@/lib/api', () => ({ acpCatalogApi: { listCatalog } }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  listCatalog.mockResolvedValue({ success: false })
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
        env: { GEMINI_API_KEY: 'test-key' }
      }
    ],
    authenticateAgent,
    killAgent
  } as never)
})

describe('signInAntigravityAccount', () => {
  it('spawns with the Antigravity config, authenticates with Google, then stops the agent', async () => {
    await signInAntigravityAccount('ab12', 'oauth-personal')
    expect(api.startLogin).toHaveBeenCalledWith(
      'ab12',
      expect.objectContaining({
        configId: 'acp-registry:antigravity-acp',
        command: 'agy_acp_server'
      })
    )
    expect(authenticateAgent).toHaveBeenCalledWith('agent-sign-in', 'oauth-personal')
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })

  it('reports the started agent before authenticate runs', async () => {
    const order: string[] = []
    authenticateAgent.mockImplementation(async () => {
      order.push('authenticate')
      return true
    })
    await signInAntigravityAccount('ab12', 'oauth-personal', () => order.push('started'))
    expect(order).toEqual(['started', 'authenticate'])
  })

  it('refuses the API-key and Agent Platform methods and does not spawn', async () => {
    await expect(signInAntigravityAccount('ab12', 'gemini-api-key')).rejects.toThrow(/Google only/)
    await expect(signInAntigravityAccount('ab12', 'agent-platform')).rejects.toThrow(/Google only/)
    expect(api.startLogin).not.toHaveBeenCalled()
  })

  it('refuses when the Antigravity agent is not set up', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    await expect(signInAntigravityAccount('ab12', 'oauth-personal')).rejects.toThrow(/not set up/)
    expect(api.startLogin).not.toHaveBeenCalled()
  })

  it('uses the host-installed catalog config when none is saved on this device', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'windows',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: false }
        },
        agents: [
          {
            id: 'antigravity-acp',
            name: 'Google Antigravity',
            version: '1.1.1',
            description: 'Google AI coding agent',
            source: 'bundled',
            distribution: {
              binary: {
                'windows-x86_64': {
                  cmd: './agy_acp_server.exe',
                  archive:
                    'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server_1.1.1-windows-x86_64.zip'
                }
              }
            },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [{ os: 'windows', arch: 'x86_64' }],
            installed: { command: 'C:\\tools\\agy_acp_server.exe', args: [] }
          }
        ]
      }
    })
    await signInAntigravityAccount('ab12', 'oauth-personal')
    expect(api.startLogin).toHaveBeenCalledWith(
      'ab12',
      expect.objectContaining({
        configId: 'acp-registry:antigravity-acp',
        command: 'C:\\tools\\agy_acp_server.exe'
      })
    )
  })

  it('stops the agent when authenticate fails', async () => {
    authenticateAgent.mockRejectedValue(new Error('cancelled'))
    await expect(signInAntigravityAccount('ab12', 'oauth-business')).rejects.toThrow('cancelled')
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })

  it('cancels before the agent id arrives and kills the late agent without authenticating', async () => {
    let resolveStart: (value: unknown) => void = () => undefined
    api.startLogin.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve
        })
    )
    const pending = signInAntigravityAccount('ab12', 'oauth-personal').catch(
      (error: unknown) => error
    )
    await cancelAntigravitySignIn('ab12')
    const error = await pending
    expect(isAntigravitySignInCancelled(error)).toBe(true)
    resolveStart({
      agentId: 'agent-late',
      capabilities: {},
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(authenticateAgent).not.toHaveBeenCalled()
    expect(killAgent).toHaveBeenCalledWith('agent-late')
  })

  it('cancels a running authentication, stops only this sign-in agent, and can retry', async () => {
    authenticateAgent.mockImplementationOnce(() => new Promise(() => {}))
    const pending = signInAntigravityAccount('ab12', 'oauth-personal').catch(
      (error: unknown) => error
    )
    await vi.waitFor(() =>
      expect(authenticateAgent).toHaveBeenCalledWith('agent-sign-in', 'oauth-personal')
    )
    await cancelAntigravitySignIn('ab12')
    const error = await pending
    expect(isAntigravitySignInCancelled(error)).toBe(true)
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')

    api.startLogin.mockResolvedValueOnce({
      agentId: 'agent-retry',
      capabilities: {},
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
    })
    authenticateAgent.mockResolvedValueOnce(true)
    await signInAntigravityAccount('ab12', 'oauth-personal')
    expect(authenticateAgent).toHaveBeenCalledWith('agent-retry', 'oauth-personal')
    expect(killAgent).toHaveBeenCalledWith('agent-retry')
  })

  it('times out a stalled sign-in, kills this agent, and allows retry', async () => {
    vi.useFakeTimers()
    try {
      authenticateAgent.mockImplementationOnce(() => new Promise(() => {}))
      const pending = signInAntigravityAccount('ab12', 'oauth-personal').catch(
        (error: unknown) => error
      )
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(ANTIGRAVITY_SIGN_IN_TIMEOUT_MS)
      const error = await pending
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('The sign-in timed out.')
      expect(killAgent).toHaveBeenCalledWith('agent-sign-in')

      api.startLogin.mockResolvedValueOnce({
        agentId: 'agent-retry',
        capabilities: {},
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
      })
      authenticateAgent.mockResolvedValueOnce(true)
      await signInAntigravityAccount('ab12', 'oauth-personal')
      expect(authenticateAgent).toHaveBeenLastCalledWith('agent-retry', 'oauth-personal')
      expect(killAgent).toHaveBeenCalledWith('agent-retry')
    } finally {
      vi.useRealTimers()
    }
  })
})
