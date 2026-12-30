import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { useQuotaStore } from '@/stores/quota-store'
import {
  hasProviderAgentConfig,
  providerForAgentConfigId,
  syncProviderAgentConfig,
  syncSignedInProviderAgentsFromCatalog
} from './provider-agent-sync'

const { listCatalog, saveAgentConfig, availability, state, listApiProviders, accounts } =
  vi.hoisted(() => {
    const state: { agentConfigs: StoredAgentConfig[] } = { agentConfigs: [] }
    return {
      state,
      saveAgentConfig: vi.fn(async (config: StoredAgentConfig) => {
        state.agentConfigs = [...state.agentConfigs.filter((item) => item.id !== config.id), config]
      }),
      listCatalog: vi.fn(),
      listApiProviders: vi.fn(),
      availability: { snapshot: null as unknown },
      accounts: {
        antigravity: vi.fn(),
        claude: vi.fn(),
        codex: vi.fn(),
        commandcode: vi.fn()
      }
    }
  })

vi.mock('@/lib/api', () => ({ acpCatalogApi: { listCatalog } }))
vi.mock('@/lib/account-availability', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/account-availability')>()
  return {
    ...actual,
    getAccountAvailability: async () => ({ ok: true, data: availability.snapshot })
  }
})
vi.mock('@/lib/api-providers', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')),
  listApiProviders
}))
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: { getState: () => ({ ...state, saveAgentConfig }) }
}))
vi.mock('@/lib/antigravity-accounts-api', () => ({
  antigravityAccountsApi: { list: accounts.antigravity }
}))
vi.mock('@/lib/claude-accounts-api', () => ({ claudeAccountsApi: { list: accounts.claude } }))
vi.mock('@/lib/codex-accounts-api', () => ({ codexAccountsApi: { list: accounts.codex } }))
vi.mock('@/lib/commandcode-accounts-api', () => ({
  commandCodeAccountsApi: { list: accounts.commandcode }
}))

function catalogResponse(status: string) {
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
          nodeMajor: 22
        }
      },
      agents: [
        {
          id: 'antigravity-acp',
          name: 'Antigravity',
          version: '1.0.0',
          description: 'Antigravity ACP',
          source: 'bundled',
          distribution: {},
          status,
          platformTargets: [],
          ...(status === 'ready'
            ? { installed: { command: 'C:\\tools\\agy\\agy_acp_server.exe', args: [] } }
            : {})
        }
      ]
    }
  }
}

function antigravityEntry(): SupportedAcpAgentEntry {
  return {
    id: 'antigravity-acp',
    configId: 'acp-registry:antigravity-acp',
    agent: {
      id: 'antigravity-acp',
      name: 'Antigravity',
      version: '1.0.0',
      description: 'Antigravity ACP',
      distribution: {}
    },
    config: {
      id: 'acp-registry:antigravity-acp',
      configId: 'acp-registry:antigravity-acp',
      templateId: 'antigravity-acp',
      name: 'Antigravity',
      command: 'C:\\tools\\agy\\agy_acp_server.exe',
      args: [],
      env: {},
      allowTerminal: false
    },
    status: 'ready',
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

function openCodeEntry(): SupportedAcpAgentEntry {
  return {
    id: 'opencode',
    configId: 'acp-registry:opencode',
    agent: {
      id: 'opencode',
      name: 'OpenCode',
      version: '2.0.0',
      description: 'OpenCode',
      distribution: {}
    },
    config: {
      id: 'acp-registry:opencode',
      configId: 'acp-registry:opencode',
      templateId: 'opencode',
      name: 'OpenCode',
      command: 'C:\\tools\\opencode.exe',
      args: [],
      env: {},
      allowTerminal: false
    },
    status: 'ready',
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

function availabilitySnapshot(signedIn: boolean) {
  return {
    generatedAt: 1,
    currentAccounts: { antigravity: 'default' },
    accounts: [
      {
        accountKey: 'antigravity:default',
        accountId: 'default',
        provider: 'antigravity',
        agentId: 'antigravity-acp',
        displayName: 'Work',
        status: signedIn ? 'signed_in' : 'signed_out',
        isDefault: true,
        canCreateSession: signedIn,
        canRoute: signedIn,
        models: [],
        legacyAccountKeys: ['agent:acp-registry:antigravity-acp'],
        ...(signedIn ? {} : { unavailableReason: 'signed out' })
      }
    ]
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useQuotaStore.getState().resetForTests()
  state.agentConfigs = []
  listCatalog.mockResolvedValue(catalogResponse('ready'))
  listApiProviders.mockResolvedValue({ ok: true, data: [] })
  availability.snapshot = availabilitySnapshot(true)
  accounts.antigravity.mockResolvedValue({ accounts: [] })
  accounts.claude.mockResolvedValue({ accounts: [] })
  accounts.codex.mockResolvedValue({ accounts: [] })
  accounts.commandcode.mockResolvedValue({ accounts: [] })
})

describe('provider agent config sync', () => {
  it('maps provider agent config ids and recognises existing providers', () => {
    expect(providerForAgentConfigId('acp-registry:codex-acp')).toBe('codex')
    expect(providerForAgentConfigId('acp-registry:claude-acp')).toBe('claude')
    expect(providerForAgentConfigId('acp-registry:antigravity-acp')).toBe('antigravity')
    expect(providerForAgentConfigId('acp-registry:command-code-acp')).toBe('commandcode')
    expect(providerForAgentConfigId('custom-1234')).toBeNull()
    expect(
      hasProviderAgentConfig(
        [
          {
            id: 'custom-1234',
            configId: 'acp-registry:codex-acp',
            name: 'Mine',
            command: 'x',
            args: [],
            env: {}
          }
        ],
        'codex'
      )
    ).toBe(true)
  })

  it('saves a ready catalog config once and stays idempotent', async () => {
    await expect(syncProviderAgentConfig('antigravity', { refresh: true })).resolves.toBe(true)
    expect(saveAgentConfig).toHaveBeenCalledTimes(1)
    expect(saveAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'acp-registry:antigravity-acp',
        command: 'C:\\tools\\agy\\agy_acp_server.exe'
      })
    )
    expect(state.agentConfigs.map((config) => config.id)).toEqual(['acp-registry:antigravity-acp'])

    await expect(syncProviderAgentConfig('antigravity')).resolves.toBe(false)
    expect(saveAgentConfig).toHaveBeenCalledTimes(1)
  })

  it('does not overwrite a custom config for the same provider', async () => {
    state.agentConfigs = [
      {
        id: 'custom-1234',
        configId: 'acp-registry:antigravity-acp',
        name: 'My Antigravity',
        command: 'my-agy',
        args: [],
        env: {}
      }
    ]
    await expect(syncProviderAgentConfig('antigravity', { refresh: true })).resolves.toBe(false)
    expect(saveAgentConfig).not.toHaveBeenCalled()
    expect(state.agentConfigs[0]?.command).toBe('my-agy')
  })

  it('does not save when the catalog entry is not ready', async () => {
    listCatalog.mockResolvedValue(catalogResponse('install-required'))
    await expect(syncProviderAgentConfig('antigravity', { refresh: true })).resolves.toBe(false)
    expect(saveAgentConfig).not.toHaveBeenCalled()
  })

  it('syncs an already signed-in provider when the selector loads', async () => {
    await syncSignedInProviderAgentsFromCatalog([antigravityEntry()], state.agentConfigs)
    expect(saveAgentConfig).toHaveBeenCalledTimes(1)
    expect(state.agentConfigs).toHaveLength(1)
  })

  it('leaves a signed-out provider alone when the selector loads', async () => {
    availability.snapshot = availabilitySnapshot(false)
    await syncSignedInProviderAgentsFromCatalog([antigravityEntry()], state.agentConfigs)
    expect(saveAgentConfig).not.toHaveBeenCalled()
  })

  it('registers the effective agent body bound to a saved API provider', async () => {
    listApiProviders.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'apip-minimax',
          name: 'MiniMaxPlan',
          kind: 'openai-compatible',
          baseUrl: 'https://api.minimax.cn/v1',
          models: ['MiniMax-M2'],
          enabled: true,
          hasApiKey: true,
          agentId: 'opencode',
          effectiveAgentId: 'opencode'
        }
      ]
    })
    await syncSignedInProviderAgentsFromCatalog([openCodeEntry()], state.agentConfigs)
    expect(saveAgentConfig).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'acp-registry:opencode', templateId: 'opencode' })
    )
    expect(state.agentConfigs.map((config) => config.id)).toContain('acp-registry:opencode')
  })
})
