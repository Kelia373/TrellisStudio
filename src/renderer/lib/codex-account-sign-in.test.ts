import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import {
  codexLaunchConfig,
  ensureCodexAdapterInstalled,
  isCodexAdapterSetupError,
  signInCodexAccount
} from './codex-account-sign-in'

const { api, authenticateAgent, killAgent, listCatalog, installAcpAgent, saveAgentConfig } =
  vi.hoisted(() => ({
    api: { startLogin: vi.fn() },
    authenticateAgent: vi.fn(),
    killAgent: vi.fn(),
    listCatalog: vi.fn(),
    installAcpAgent: vi.fn(),
    saveAgentConfig: vi.fn()
  }))

vi.mock('@/lib/codex-accounts-api', () => ({ codexAccountsApi: api }))
vi.mock('@/lib/api', () => ({ acpCatalogApi: { listCatalog } }))
vi.mock('@/lib/acp-api', () => ({ acpApi: { installAcpAgent } }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

const CODEX_NPM_DISTRIBUTION = {
  npx: { package: '@agentclientprotocol/codex-acp@1.12.0' }
}

function catalogResponse(
  status: 'ready' | 'install-required' | 'needs-runtime' | 'manual-install' | 'unavailable',
  options: {
    nodeMajor?: number
    codexCli?: boolean
    installed?: { command: string; args: string[] }
    unavailableReason?: string
  } = {}
) {
  return {
    success: true,
    data: {
      host: {
        os: 'windows',
        arch: 'x86_64',
        runtimes: {
          npx: true,
          uvx: false,
          node: true,
          bun: false,
          python3: true,
          npm: true,
          nodeMajor: options.nodeMajor ?? 22,
          codexCli: options.codexCli ?? true,
          ...(options.unavailableReason ? { unavailableReason: options.unavailableReason } : {})
        }
      },
      agents: [
        {
          id: 'codex-acp',
          name: 'Codex',
          version: '1.12.0',
          description: 'Codex ACP',
          source: 'bundled',
          distribution: CODEX_NPM_DISTRIBUTION,
          runtimeRequirements: ['node', 'npm'],
          status,
          platformTargets: [],
          ...(options.installed ? { installed: options.installed } : {})
        }
      ]
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listCatalog.mockResolvedValue({ success: false })
  authenticateAgent.mockResolvedValue(true)
  killAgent.mockResolvedValue(undefined)
  saveAgentConfig.mockResolvedValue(undefined)
  api.startLogin.mockResolvedValue({
    agentId: 'agent-sign-in',
    capabilities: {},
    authMethods: [
      { id: 'chat-gpt', name: 'ChatGPT' },
      { id: 'chat-gpt-device-code', name: 'Device code' }
    ]
  })
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [
      {
        id: 'acp-registry:codex-acp',
        name: 'Codex',
        command: 'npx',
        args: ['-y', '@agentclientprotocol/codex-acp'],
        env: { OPENAI_API_KEY: 'sk-test' }
      }
    ],
    authenticateAgent,
    killAgent,
    saveAgentConfig
  } as never)
})

describe('signInCodexAccount', () => {
  it('spawns with the Codex config, authenticates ChatGPT, then stops the agent', async () => {
    await signInCodexAccount('ab12', 'chat-gpt')
    expect(api.startLogin).toHaveBeenCalledWith(
      'ab12',
      expect.objectContaining({
        configId: 'acp-registry:codex-acp',
        command: 'npx'
      })
    )
    expect(authenticateAgent).toHaveBeenCalledWith('agent-sign-in', 'chat-gpt')
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })

  it('refuses an API-key method and does not spawn', async () => {
    await expect(signInCodexAccount('ab12', 'api-key')).rejects.toThrow(/ChatGPT only/)
    expect(api.startLogin).not.toHaveBeenCalled()
  })

  it('stops the agent when authenticate fails', async () => {
    authenticateAgent.mockRejectedValue(new Error('cancelled'))
    await expect(signInCodexAccount('ab12', 'chat-gpt-device-code')).rejects.toThrow('cancelled')
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })

  it('classifies adapter preparation failures and keeps raw paths and stacks out of the error', async () => {
    api.startLogin.mockRejectedValue(
      new Error(
        'agent initialize failed: Incoming transport closed: {"reason":"incoming_transport_closed"}\n' +
          'agent stderr:\n' +
          'npm error code ENOENT\n' +
          'npm error path C:\\Users\\PrivateName\\AppData\\Local\\npm-cache\\_npx\\2226a678236ff29a\\package.json\n' +
          'npm error enoent Could not read package.json\n' +
          '    at Module._compile (C:\\Users\\PrivateName\\npm\\index.js:1:1)'
      )
    )
    const error = await signInCodexAccount('ab12', 'chat-gpt').catch((err: unknown) => err)
    expect(error).toMatchObject({ stage: 'prepare' })
    expect((error as Error).message).toMatch(/Could not prepare the Codex agent/)
    expect((error as Error).message).toMatch(/npx cache entry/)
    expect((error as Error).message).not.toMatch(
      /PrivateName|2226a678236ff29a|agent stderr|at Module/
    )
    expect(api.startLogin).toHaveBeenCalledTimes(1)
    expect(authenticateAgent).not.toHaveBeenCalled()
    expect(killAgent).not.toHaveBeenCalled()
  })

  it('classifies unknown preparation failures without leaking a path stack', async () => {
    api.startLogin.mockRejectedValue(
      new Error(
        'spawn failed while preparing adapter\n    at start (C:\\Users\\PrivateName\\codex\\main.ts:42:9)\n' +
          'debug log at /home/private/.npm/_logs/debug-0.log'
      )
    )
    const error = await signInCodexAccount('ab12', 'chat-gpt').catch((err: unknown) => err)
    expect(error).toMatchObject({ stage: 'prepare' })
    expect((error as Error).message).toMatch(/Could not prepare the Codex agent/)
    expect((error as Error).message).not.toMatch(
      /PrivateName|\/home\/private|main\.ts|debug-0\.log|\bat\s/
    )
  })

  it('distinguishes sign-in failures from adapter preparation failures', async () => {
    authenticateAgent.mockRejectedValue(
      new Error('login failed at C:\\Users\\PrivateName\\codex\\auth.ts:12:3')
    )
    const error = await signInCodexAccount('ab12', 'chat-gpt').catch((err: unknown) => err)
    expect(error).toMatchObject({ stage: 'sign-in' })
    expect((error as Error).message).toMatch(/Could not sign in to Codex/)
    expect((error as Error).message).not.toMatch(/PrivateName|auth\.ts/)
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })
})

describe('codexLaunchConfig catalog fallback', () => {
  it('uses the host catalog config when no config is saved and codex-acp is ready', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(
      catalogResponse('ready', {
        installed: { command: 'C:\\tools\\codex-acp.exe', args: ['acp'] }
      })
    )
    await signInCodexAccount('ab12', 'chat-gpt')
    expect(api.startLogin).toHaveBeenCalledWith(
      'ab12',
      expect.objectContaining({
        configId: 'acp-registry:codex-acp',
        command: 'C:\\tools\\codex-acp.exe',
        args: ['acp']
      })
    )
    expect(installAcpAgent).not.toHaveBeenCalled()
  })

  it('reports install-required as a recoverable setup error with its catalog entry', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(catalogResponse('install-required'))
    const error = await codexLaunchConfig().catch((err: unknown) => err)
    expect(isCodexAdapterSetupError(error)).toBe(true)
    expect(error).toMatchObject({ code: 'install-required' })
    expect((error as { entry: { id: string } }).entry.id).toBe('codex-acp')
    expect(api.startLogin).not.toHaveBeenCalled()
  })

  it('installs a missing codex-acp adapter through the host install API, then signs in', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(catalogResponse('install-required'))
    installAcpAgent.mockResolvedValue({
      command: 'C:\\cache\\agents\\codex-acp\\codex-acp.cmd',
      args: []
    })
    const stages: string[] = []
    await signInCodexAccount('ab12', 'chat-gpt-device-code', {
      onStage: (stage) => stages.push(stage)
    })
    expect(stages).toEqual(['installing-adapter', 'signing-in'])
    expect(installAcpAgent).toHaveBeenCalledWith('codex-acp')
    expect(saveAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'acp-registry:codex-acp',
        command: 'C:\\cache\\agents\\codex-acp\\codex-acp.cmd'
      })
    )
    expect(api.startLogin).toHaveBeenCalledWith(
      'ab12',
      expect.objectContaining({
        configId: 'acp-registry:codex-acp',
        command: 'C:\\cache\\agents\\codex-acp\\codex-acp.cmd'
      })
    )
    expect(authenticateAgent).toHaveBeenCalledWith('agent-sign-in', 'chat-gpt-device-code')
    expect(killAgent).toHaveBeenCalledWith('agent-sign-in')
  })

  it('ensures the adapter separately and reuses an already-ready catalog config', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(
      catalogResponse('ready', { installed: { command: 'C:\\tools\\codex-acp.exe', args: [] } })
    )
    const config = await ensureCodexAdapterInstalled()
    expect(config).toMatchObject({
      configId: 'acp-registry:codex-acp',
      command: 'C:\\tools\\codex-acp.exe'
    })
    expect(installAcpAgent).not.toHaveBeenCalled()
  })

  it('fails with a clear message when installing the missing adapter fails', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(catalogResponse('install-required'))
    installAcpAgent.mockRejectedValue(new Error('DOWNLOAD_FAILED'))
    const error = await signInCodexAccount('ab12', 'chat-gpt').catch((err: unknown) => err)
    expect(error).toMatchObject({ code: 'CODEX_ADAPTER_INSTALL_FAILED' })
    expect((error as Error).message).toMatch(/Could not install the Codex ACP adapter/)
    expect((error as Error).message).toMatch(/DOWNLOAD_FAILED/)
    expect(saveAgentConfig).not.toHaveBeenCalled()
    expect(api.startLogin).not.toHaveBeenCalled()
    expect(authenticateAgent).not.toHaveBeenCalled()
  })

  it('explains a missing Node.js runtime instead of claiming Codex is not installed', async () => {
    useAcpStore.setState({ agentConfigs: [] } as never)
    listCatalog.mockResolvedValue(
      catalogResponse('needs-runtime', {
        nodeMajor: 20,
        unavailableReason:
          'Codex ACP requires Node.js 22 or newer. Install or upgrade Node.js, then restart Trellis.'
      })
    )
    const error = await signInCodexAccount('ab12', 'chat-gpt').catch((err: unknown) => err)
    expect(error).toMatchObject({ code: 'needs-runtime' })
    expect((error as Error).message).toMatch(/Node\.js/)
    expect((error as Error).message).not.toMatch(/Codex agent is not set up/)
    expect(api.startLogin).not.toHaveBeenCalled()
  })
})
