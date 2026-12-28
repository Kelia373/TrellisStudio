import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { RegistryAgent } from '@/lib/agents/acp-registry'
import { registryConfigId } from '@/lib/agents/registry-config-id'
import {
  buildSupportedAcpAgents,
  COMMAND_CODE_AGENT_ID,
  findEntryForSavedId,
  getInstalledCompatibleAgents,
  installedBinaryConfig,
  isCustomAgentEntry,
  isLegacyCommandCodeConfig,
  isSupportedAcpConfigId,
  legacyCommandCodeConfigs,
  manualBinaryConfig,
  migrateRetiredCodexConfig,
  needsPersistedConfigUpdate,
  resolveSupportedAcpAgents,
  type SupportedAcpAgentEntry,
  visibleAgentEntries
} from '@/lib/agents/supported-acp-agents'

// CAP-6 / Story 8: `resolveSupportedAcpAgents` calls `acpCatalogApi.listCatalog()`
// (the host-resolved catalog). Mock the facade so the wrapper is unit-tested in
// isolation. The mock is hoisted + file-scoped; the existing
// `buildSupportedAcpAgents` tests don't touch `acpCatalogApi`, so they're
// unaffected.
const { listCatalogMock } = vi.hoisted(() => ({ listCatalogMock: vi.fn() }))
vi.mock('@/lib/api', () => ({ acpCatalogApi: { listCatalog: listCatalogMock } }))

beforeEach(() => {
  listCatalogMock.mockReset()
})

function agent(id: string, distribution: RegistryAgent['distribution'], name = id): RegistryAgent {
  return { id, name, version: '1.0.0', description: `${name} desc`, distribution }
}

function persisted(id: string, name = id): StoredAgentConfig {
  return {
    id: registryConfigId(id),
    templateId: id,
    name,
    command: 'custom',
    args: ['--persisted'],
    env: { FROM_DISK: '1' },
    allowTerminal: false
  }
}

describe('buildSupportedAcpAgents OpenCode alias', () => {
  const binary = {
    binary: {
      'linux-x86_64': {
        cmd: './opencode',
        archive: 'https://example.com/opencode.tar.gz',
        args: ['acp']
      }
    }
  } satisfies RegistryAgent['distribution']

  it.each([
    'OpenCode V2',
    'OpenCode (legacy ID)'
  ])('lists one OpenCode when the registry also has %s', (legacyName) => {
    const entries = buildSupportedAcpAgents([], 'linux-x86_64', [
      agent('gemini', { npx: { package: 'gemini@1.0.0' } }, 'Gemini'),
      agent('opencode', binary, 'OpenCode'),
      agent('opencode-v2', binary, legacyName)
    ])
    const opencode = entries.filter(
      (entry) =>
        entry.id === 'opencode' || entry.id === 'opencode-v2' || entry.agent.name === legacyName
    )
    expect(opencode.map((entry) => entry.id)).toEqual(['opencode'])
    expect(entries.some((entry) => entry.id === 'gemini')).toBe(true)
  })

  it('reuses a saved opencode-v2 config for OpenCode and does not rewrite it', () => {
    const saved = persisted('opencode-v2', 'OpenCode V2')
    saved.command = '/legacy/opencode'
    saved.args = ['acp']
    const entries = buildSupportedAcpAgents([saved], 'linux-x86_64', [
      agent('opencode', binary, 'OpenCode')
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'opencode',
      agent: { name: 'OpenCode' },
      config: { id: 'acp-registry:opencode-v2', command: '/legacy/opencode', args: ['acp'] }
    })
    expect(entries[0]?.config?.name).toBe('OpenCode')
    expect(saved.name).toBe('OpenCode V2')
    expect(saved.id).toBe('acp-registry:opencode-v2')
  })
})

describe('buildSupportedAcpAgents', () => {
  it('returns every registry agent sorted by display name', () => {
    const registry = [
      agent('zebra-id', { npx: { package: 'zebra' } }, 'Zebra'),
      agent('alpha-id', { npx: { package: 'alpha' } }, 'Alpha'),
      agent('middle-id', { npx: { package: 'middle' } }, 'Middle')
    ]

    const entries = buildSupportedAcpAgents([], 'windows-x86_64', registry)

    expect(entries.map((entry) => entry.id)).toEqual(['alpha-id', 'middle-id', 'zebra-id'])
    expect(entries.every((entry) => entry.status === 'install-required')).toBe(true)
    expect(entries.every((entry) => entry.installed === false)).toBe(true)
    expect(entries.every((entry) => entry.config === null)).toBe(true)
  })

  it('never treats an npx/uvx registry entry as installed just because its runtime exists', () => {
    const entries = buildSupportedAcpAgents(
      [],
      'windows-x86_64',
      [
        agent('auggie', { npx: { package: 'auggie@1.0.0' } }),
        agent('fast-agent', { uvx: { package: 'fast-agent-acp' } })
      ],
      { npx: true, uvx: true }
    )

    for (const entry of entries) {
      expect(entry.installed).toBe(false)
      expect(entry.status).toBe('install-required')
      expect(entry.config).toBeNull()
    }
  })

  it('marks only persisted, PATH-binary, or custom entries as installed', () => {
    const saved = persisted('claude-acp', 'Claude Override')
    const entries = buildSupportedAcpAgents(
      [saved, persisted('custom-local', 'Custom Local')],
      'windows-x86_64',
      [
        agent('auggie', { npx: { package: 'auggie@1.0.0' } }),
        agent('claude-acp', { npx: { package: 'claude-default' } }),
        agent('local-bin', {
          binary: {
            'windows-x86_64': {
              cmd: './local-bin.exe',
              args: ['acp']
            }
          }
        })
      ],
      { npx: true, uvx: true }
    )

    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    expect(byId.get('auggie')).toMatchObject({ installed: false, status: 'install-required' })
    expect(byId.get('claude-acp')).toMatchObject({ installed: true, status: 'ready' })
    // Binary without an archive is manual-install until a real install lands.
    expect(byId.get('local-bin')).toMatchObject({ installed: false, status: 'manual-install' })
  })

  it('uses persisted configs before registry-derived defaults', () => {
    const saved = persisted('claude-acp', 'Claude Override')
    const entries = buildSupportedAcpAgents([saved], 'windows-x86_64', [
      agent('claude-acp', { npx: { package: 'claude-default' } })
    ])

    expect(entries).toHaveLength(1)
    expect(entries[0]?.status).toBe('ready')
    expect(entries[0]?.config).toBe(saved)
  })

  it('marks installable binary agents as install-required without a config', () => {
    const entries = buildSupportedAcpAgents([], 'windows-x86_64', [
      agent('opencode', {
        binary: {
          'windows-x86_64': {
            cmd: './opencode.exe',
            archive: 'https://example.com/opencode.zip',
            args: ['acp'],
            env: { OPENCODE: '1' }
          }
        }
      })
    ])

    expect(entries[0]).toMatchObject({
      id: 'opencode',
      configId: 'acp-registry:opencode',
      config: null,
      status: 'install-required',
      install: {
        archiveUrl: 'https://example.com/opencode.zip',
        cmd: './opencode.exe',
        args: ['acp'],
        env: { OPENCODE: '1' }
      }
    })
  })

  it('marks npx agents as needs-runtime when npx is missing', () => {
    const entries = buildSupportedAcpAgents(
      [],
      'windows-x86_64',
      [agent('claude-acp', { npx: { package: 'claude-default' } })],
      { npx: false, uvx: true }
    )

    expect(entries[0]).toMatchObject({
      id: 'claude-acp',
      status: 'needs-runtime',
      runtimeLauncher: 'npx',
      config: null
    })
  })

  it('marks uvx agents as needs-runtime when uvx is missing', () => {
    const entries = buildSupportedAcpAgents(
      [],
      'windows-x86_64',
      [agent('fast-agent', { uvx: { package: 'fast-agent-acp' } })],
      { npx: true, uvx: false }
    )

    expect(entries[0]).toMatchObject({
      id: 'fast-agent',
      status: 'needs-runtime',
      runtimeLauncher: 'uvx'
    })
  })

  it('does not promote an npx agent to ready while the runtime probe is pending', () => {
    const entries = buildSupportedAcpAgents(
      [],
      'windows-x86_64',
      [agent('claude-acp', { npx: { package: 'claude-default' } })],
      null
    )

    expect(entries[0]).toMatchObject({
      status: 'install-required',
      installed: false,
      config: null
    })
  })

  it('marks binary agents without archives as manual-install', () => {
    const entries = buildSupportedAcpAgents([], 'windows-x86_64', [
      agent('legacy', {
        binary: {
          'windows-x86_64': {
            cmd: './legacy.exe',
            args: ['acp']
          }
        }
      })
    ])

    expect(entries[0]).toMatchObject({
      id: 'legacy',
      status: 'manual-install',
      manualInstall: {
        cmd: './legacy.exe',
        args: ['acp'],
        env: {}
      }
    })
  })
})

describe('findEntryForSavedId', () => {
  it('keeps an exact custom id ahead of a registry agent with the same bare id', () => {
    const registry = {
      id: 'gemini',
      configId: 'acp-registry:gemini',
      config: { id: 'acp-registry:gemini' }
    }
    const custom = { id: 'gemini', configId: 'gemini', config: { id: 'gemini' } }
    expect(findEntryForSavedId([registry, custom], 'gemini')).toBe(custom)
  })

  it('resolves a legacy OpenCode id when the entry uses the canonical config', () => {
    const opencode = {
      id: 'opencode',
      configId: 'acp-registry:opencode',
      config: { id: 'acp-registry:opencode' }
    }
    expect(findEntryForSavedId([opencode], 'acp-registry:opencode-v2')).toBe(opencode)
  })

  it('runs a custom agent whose configId is opencode instead of registry OpenCode', () => {
    const registry = {
      id: 'opencode',
      configId: 'acp-registry:opencode',
      config: { id: 'acp-registry:opencode' }
    }
    const custom = {
      id: 'custom-opencode',
      configId: 'opencode',
      config: { id: 'custom-opencode' }
    }
    expect(findEntryForSavedId([registry, custom], 'opencode')).toBe(custom)
  })

  it('does not open a custom opencode id for a legacy registry chat', () => {
    const custom = { id: 'opencode', configId: 'opencode', config: { id: 'opencode' } }
    const registry = {
      id: 'opencode',
      configId: 'acp-registry:opencode',
      config: { id: 'acp-registry:opencode' }
    }
    expect(findEntryForSavedId([custom, registry], 'acp-registry:opencode-v2')).toBe(registry)
  })
})

describe('isSupportedAcpConfigId', () => {
  it('accepts bundled registry ids with or without the acp-registry prefix', () => {
    expect(isSupportedAcpConfigId('acp-registry:claude-acp')).toBe(true)
    expect(isSupportedAcpConfigId('claude-acp')).toBe(true)
    expect(isSupportedAcpConfigId('acp-registry:opencode-v2')).toBe(true)
    expect(isSupportedAcpConfigId('acp-registry:not-in-registry')).toBe(false)
  })
})

describe('Command Code as a built-in agent', () => {
  function customCommandCode(command = 'cmdc', args = ['acp']): StoredAgentConfig {
    return {
      id: 'custom-9f8e7d6c',
      configId: 'custom-9f8e7d6c',
      name: 'command code',
      command,
      args,
      env: {},
      allowTerminal: false
    }
  }

  it('recognizes a pasted Command Code CLI and its shims', () => {
    expect(isLegacyCommandCodeConfig(customCommandCode('cmdc'))).toBe(true)
    expect(isLegacyCommandCodeConfig(customCommandCode('cmd.exe'))).toBe(true)
    expect(isLegacyCommandCodeConfig(customCommandCode('C:\\tools\\cmdc.cmd'))).toBe(true)
    expect(isLegacyCommandCodeConfig(customCommandCode('command-code'))).toBe(true)
    // Another CLI that happens to take `acp`, and Command Code without it.
    expect(isLegacyCommandCodeConfig(customCommandCode('other-agent'))).toBe(false)
    expect(isLegacyCommandCodeConfig(customCommandCode('cmdc', ['run']))).toBe(false)
    // A registry config is never folded into the built-in row.
    expect(isLegacyCommandCodeConfig({ ...customCommandCode(), id: 'acp-registry:x' })).toBe(false)
  })

  it('hides the saved custom config once the built-in row exists', () => {
    const builtin: SupportedAcpAgentEntry = {
      id: COMMAND_CODE_AGENT_ID,
      configId: registryConfigId(COMMAND_CODE_AGENT_ID),
      agent: agent(COMMAND_CODE_AGENT_ID, { npx: { package: 'command-code' } }, 'Command Code'),
      config: null,
      status: 'ready',
      install: null,
      manualInstall: null,
      runtimeLauncher: 'npx',
      unavailableReason: null,
      source: 'native'
    }
    const legacy: SupportedAcpAgentEntry = {
      ...builtin,
      id: 'custom-9f8e7d6c',
      configId: 'custom-9f8e7d6c',
      config: customCommandCode(),
      source: 'custom'
    }
    const other: SupportedAcpAgentEntry = {
      ...legacy,
      id: 'custom-mine',
      configId: 'custom-mine',
      config: { ...customCommandCode('my-agent'), id: 'custom-mine' }
    }
    expect(visibleAgentEntries([builtin, legacy]).map((e) => e.id)).toEqual([COMMAND_CODE_AGENT_ID])
    // Without the built-in row (an old host) the custom config stays usable.
    expect(visibleAgentEntries([legacy]).map((e) => e.id)).toEqual(['custom-9f8e7d6c'])
    // A custom agent unrelated to Command Code is never dropped.
    expect(visibleAgentEntries([builtin, other]).map((e) => e.id)).toEqual([
      COMMAND_CODE_AGENT_ID,
      'custom-mine'
    ])
  })

  it('reports the saved configs to drop at load', () => {
    const commandCode = customCommandCode()
    const other: StoredAgentConfig = { ...commandCode, id: 'custom-other', command: 'other' }
    expect(legacyCommandCodeConfigs([commandCode, other]).map((c) => c.id)).toEqual([
      'custom-9f8e7d6c'
    ])
  })
})

describe('isCustomAgentEntry', () => {
  // Distinguish a custom (pasted) agent row from a catalog/registry row so the
  // "Copy JSON" action only appears on custom agents (spec: "per saved custom
  // agent row"). The check keys off the config's id, NOT the entry's id —
  // catalog entries use `entry.id = agent.id` (no `acp-registry:` prefix).
  function entryWith(config: StoredAgentConfig | null): SupportedAcpAgentEntry {
    return {
      id: 'any',
      configId: config?.configId ?? 'any',
      agent: agent('any', {}),
      config,
      status: 'ready',
      install: null,
      manualInstall: null,
      runtimeLauncher: null,
      unavailableReason: null
    }
  }
  it('returns TRUE for a custom agent (config.id = custom-<uuid8>)', () => {
    const custom: StoredAgentConfig = {
      id: 'custom-abc12345',
      configId: 'custom-abc12345',
      name: 'H',
      command: 'node',
      args: [],
      env: {},
      allowTerminal: false
    }
    expect(isCustomAgentEntry(entryWith(custom))).toBe(true)
  })
  it('returns FALSE for a catalog override (config.id = acp-registry:<id>)', () => {
    const override: StoredAgentConfig = {
      id: 'acp-registry:gemini',
      configId: 'acp-registry:gemini',
      name: 'Gemini Override',
      command: 'gemini',
      args: [],
      env: {},
      allowTerminal: false
    }
    expect(isCustomAgentEntry(entryWith(override))).toBe(false)
  })
  it('returns FALSE for a catalog agent with a derived/hostInstalled config', () => {
    // A host-installed catalog agent carries a config whose id IS
    // `acp-registry:<id>` (from `toStoredConfig`), so it's NOT a custom agent.
    const derived = installedBinaryConfig(agent('gemini', { binary: {} }, 'Gemini'), {
      command: '/abs/gemini',
      args: ['acp']
    })
    expect(isCustomAgentEntry(entryWith(derived))).toBe(false)
  })
  it('returns FALSE when no config is present (unavailable catalog agent)', () => {
    expect(isCustomAgentEntry(entryWith(null))).toBe(false)
  })
})

describe('manualBinaryConfig', () => {
  it('persists a user-provided binary path with registry args and env', () => {
    const config = manualBinaryConfig(
      agent('legacy', { binary: {} }, 'Legacy Agent'),
      'C:/tools/legacy.exe',
      { cmd: './legacy.exe', args: ['acp'], env: { LEGACY: '1' } }
    )

    expect(config).toEqual({
      id: 'acp-registry:legacy',
      templateId: 'legacy',
      configId: 'acp-registry:legacy',
      name: 'Legacy Agent',
      command: 'C:/tools/legacy.exe',
      args: ['acp'],
      env: { LEGACY: '1' },
      allowTerminal: false
    })
  })
})

describe('installedBinaryConfig', () => {
  it('converts installer output into a persisted registry config', () => {
    const config = installedBinaryConfig(
      agent('opencode', { binary: {} }, 'OpenCode'),
      { command: 'C:/termul/opencode.exe', args: ['acp'] },
      { env: { OPENCODE: '1' } }
    )

    expect(config).toEqual({
      id: 'acp-registry:opencode',
      templateId: 'opencode',
      configId: 'acp-registry:opencode',
      name: 'OpenCode',
      command: 'C:/termul/opencode.exe',
      args: ['acp'],
      env: { OPENCODE: '1' },
      allowTerminal: false
    })
  })
})

describe('migrateRetiredCodexConfig', () => {
  const base = {
    id: 'acp-registry:codex-acp',
    name: 'Codex',
    command: 'npx',
    env: { OPENAI_API_KEY: 'sk-test' },
    allowTerminal: false
  } satisfies StoredAgentConfig

  it('rewrites the retired Zed package and keeps env', () => {
    const next = migrateRetiredCodexConfig({
      ...base,
      args: ['-y', '@zed-industries/codex-acp']
    })
    expect(next?.args[1]).toBe('@agentclientprotocol/codex-acp@1.12.0')
    expect(next?.env).toEqual({ OPENAI_API_KEY: 'sk-test' })
    expect(next?.allowTerminal).toBe(false)
  })

  it('rewrites an unpinned official package', () => {
    const next = migrateRetiredCodexConfig({
      ...base,
      args: ['-y', '@agentclientprotocol/codex-acp']
    })
    expect(next?.args[1]).toBe('@agentclientprotocol/codex-acp@1.12.0')
  })

  it('leaves a catalog pin unchanged', () => {
    expect(
      migrateRetiredCodexConfig({
        ...base,
        args: ['-y', '@agentclientprotocol/codex-acp@1.12.0']
      })
    ).toBeNull()
  })
})

describe('needsPersistedConfigUpdate', () => {
  it('replaces a legacy registry launcher with the host-installed command', () => {
    expect(
      needsPersistedConfigUpdate(
        {
          command: 'npx',
          args: ['-y', '@agentclientprotocol/claude-agent-acp'],
          env: { ANTHROPIC_API_KEY: '$ANTHROPIC_API_KEY' }
        },
        {
          command: 'node',
          args: ['/termul/cache/claude-agent-acp/dist/index.js'],
          env: {}
        }
      )
    ).toBe(true)
  })

  it('does not rewrite an unchanged saved config', () => {
    expect(
      needsPersistedConfigUpdate(
        { command: 'node', args: ['agent.js'], env: { TERM: 'xterm' } },
        { command: 'node', args: ['agent.js'], env: { TERM: 'xterm' } }
      )
    ).toBe(false)
  })
})

// CAP-6 / Story 8: the host-resolved catalog wrapper. `resolveSupportedAcpAgents`
// calls `acpCatalogApi.listCatalog()` and maps `CatalogAgent` →
// `SupportedAcpAgentEntry`, consuming the host's `host.os`/`host.arch` (NOT the
// renderer's `currentPlatformArch()` / `@tauri-apps/plugin-os`).
describe('resolveSupportedAcpAgents OpenCode alias', () => {
  it('opens a saved opencode-v2 config as OpenCode', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            version: '2.3.2',
            description: 'The open source coding agent',
            source: 'registry',
            distribution: {
              binary: {
                'linux-x86_64': {
                  cmd: './opencode',
                  archive:
                    'https://github.com/anomalyco/opencode/releases/download/v2.3.2/opencode-linux-x64.tar.gz',
                  args: ['acp']
                }
              }
            },
            runtimeRequirements: [],
            status: 'install-required',
            platformTargets: [{ os: 'linux', arch: 'x86_64' }],
            installed: {
              command: '/legacy/opencode',
              args: ['acp'],
              version: '2.3.2'
            }
          },
          {
            id: 'gemini',
            name: 'Gemini',
            version: '1.0.0',
            description: 'Gemini',
            source: 'bundled',
            distribution: { npx: { package: 'gemini@1.0.0' } },
            runtimeRequirements: ['npx'],
            status: 'ready',
            platformTargets: []
          }
        ]
      }
    })
    const saved = persisted('opencode-v2', 'OpenCode (legacy ID)')
    saved.command = '/legacy/opencode'
    const entries = await resolveSupportedAcpAgents([saved])
    const opencode = entries.filter(
      (entry) => entry.id === 'opencode' || entry.id === 'opencode-v2'
    )
    expect(opencode).toHaveLength(1)
    expect(opencode[0]).toMatchObject({
      id: 'opencode',
      agent: { name: 'OpenCode' },
      status: 'ready',
      config: { id: 'acp-registry:opencode-v2', command: '/legacy/opencode' },
      installedVersion: '2.3.2'
    })
    expect(entries.some((entry) => entry.id === 'gemini')).toBe(true)
    expect(saved.name).toBe('OpenCode (legacy ID)')
  })

  it('does not list a custom config twice when its configId is opencode-v2', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'opencode',
            name: 'OpenCode',
            version: '2.3.2',
            description: 'The open source coding agent',
            source: 'bundled',
            distribution: {
              binary: {
                'linux-x86_64': {
                  cmd: './opencode',
                  archive:
                    'https://github.com/anomalyco/opencode/releases/download/v2.3.2/opencode-linux-x64.tar.gz',
                  args: ['acp']
                }
              }
            },
            runtimeRequirements: [],
            status: 'install-required',
            platformTargets: [{ os: 'linux', arch: 'x86_64' }]
          }
        ]
      }
    })
    const custom = {
      id: 'custom-opencode',
      configId: 'acp-registry:opencode-v2',
      name: 'My OpenCode',
      command: '/legacy/opencode',
      args: ['acp'],
      env: {},
      allowTerminal: false
    }
    const entries = await resolveSupportedAcpAgents([custom])
    expect(entries.filter((entry) => entry.config?.command === '/legacy/opencode')).toHaveLength(1)
    expect(entries.filter((entry) => entry.id === 'custom-opencode')).toHaveLength(0)
  })
})

describe('resolveSupportedAcpAgents', () => {
  it('maps a host-resolved catalog agent to a supported entry', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'test',
            name: 'Test',
            version: '1.0.0',
            description: 'test agent',
            source: 'bundled',
            distribution: { npx: { package: 'test@1.0.0' } },
            runtimeRequirements: ['npx'],
            status: 'ready',
            platformTargets: []
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(listCatalogMock).toHaveBeenCalledTimes(1)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: 'test',
      configId: 'acp-registry:test',
      status: 'install-required',
      installed: false,
      config: null
    })
  })

  it('gives a PATH-ready bundled binary (Oh My Pi, #1501) a launchable config without a persisted one', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: false, uvx: false, node: false, bun: false, python3: false }
        },
        agents: [
          {
            id: 'oh-my-pi',
            name: 'Oh My Pi',
            version: '18.12.6',
            description: 'Oh My Pi (omp)',
            source: 'bundled',
            distribution: {
              binary: { 'linux-x86_64': { cmd: 'omp', args: ['acp'] } }
            },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [{ os: 'linux', arch: 'x86_64' }]
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]).toMatchObject({ id: 'oh-my-pi', status: 'ready', installed: true })
    expect(entries[0].config).toMatchObject({ command: 'omp', args: ['acp'] })
  })

  it('prefers a persisted config and marks it ready', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude',
            version: '1.0.0',
            description: 'd',
            source: 'bundled',
            distribution: { npx: { package: 'claude' } },
            runtimeRequirements: ['npx'],
            status: 'needs-runtime',
            platformTargets: []
          }
        ]
      }
    })
    const saved = persisted('claude-acp', 'Claude Override')

    const entries = await resolveSupportedAcpAgents([saved])

    expect(entries[0]?.config).toBe(saved)
    // Persisted configs are always 'ready'/'installed' regardless of the host's status.
    expect(entries[0]).toMatchObject({ status: 'ready', installed: true })
  })

  it('migrates the old registry Claude launcher to the managed pinned install flow', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Agent',
            version: '0.78.0',
            description: 'Claude ACP',
            source: 'bundled',
            distribution: {
              npx: { package: '@agentclientprotocol/claude-agent-acp@0.78.0' }
            },
            runtimeRequirements: ['node', 'npm', 'claude'],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })
    const legacy = {
      ...persisted('claude-acp'),
      command: 'npx',
      args: ['-y', '@agentclientprotocol/claude-agent-acp@0.52.0']
    }

    const entries = await resolveSupportedAcpAgents([legacy])

    expect(entries[0]?.status).toBe('install-required')
    expect(entries[0]?.config).toBeNull()
    expect(entries[0]?.install).toEqual({
      kind: 'managed-npm',
      package: '@agentclientprotocol/claude-agent-acp@0.78.0'
    })
  })

  it('migrates an old npx Codex launcher to managed install and does not treat npx as installed', async () => {
    listCatalogMock.mockResolvedValueOnce({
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
            id: 'codex-acp',
            name: 'Codex',
            version: '1.12.0',
            description: 'Codex ACP',
            source: 'bundled',
            distribution: {
              npx: { package: '@agentclientprotocol/codex-acp@1.12.0' }
            },
            runtimeRequirements: ['node', 'npm'],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })
    const legacy = {
      ...persisted('codex-acp'),
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp']
    }
    const entries = await resolveSupportedAcpAgents([legacy])
    expect(entries[0]?.status).toBe('install-required')
    expect(entries[0]?.config).toBeNull()
    expect(entries[0]?.install).toEqual({
      kind: 'managed-npm',
      package: '@agentclientprotocol/codex-acp@1.12.0'
    })
  })

  it('uses a local compatible codex-acp adapter from the host catalog', async () => {
    listCatalogMock.mockResolvedValueOnce({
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
            id: 'codex-acp',
            name: 'Codex',
            version: '1.12.0',
            description: 'Codex ACP',
            source: 'bundled',
            distribution: {
              npx: { package: '@agentclientprotocol/codex-acp@1.12.0' }
            },
            runtimeRequirements: ['node', 'npm'],
            status: 'ready',
            platformTargets: [],
            installed: {
              command: 'C:\\Users\\fixture\\AppData\\Local\\Programs\\codex-acp\\codex-acp.cmd',
              args: [],
              version: '1.12.0'
            }
          }
        ]
      }
    })
    const entries = await resolveSupportedAcpAgents([])
    expect(entries[0]).toMatchObject({
      id: 'codex-acp',
      status: 'ready',
      installed: true,
      config: {
        id: 'acp-registry:codex-acp',
        command: 'C:\\Users\\fixture\\AppData\\Local\\Programs\\codex-acp\\codex-acp.cmd',
        args: []
      }
    })
  })

  it.each([
    ['needs-runtime', { nodeMajor: 20, npm: true, claudeCli: true }],
    ['manual-install', { nodeMajor: 22, npm: true, claudeCli: false }]
  ] as const)('does not derive an unpinned Claude npx config when host status is %s', async (status, runtimes) => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: {
            npx: true,
            uvx: false,
            node: true,
            bun: false,
            python3: true,
            ...runtimes
          }
        },
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Agent',
            version: '0.78.0',
            description: 'Claude ACP',
            source: 'bundled',
            distribution: {
              npx: { package: '@agentclientprotocol/claude-agent-acp@0.78.0' }
            },
            runtimeRequirements: ['node', 'npm', 'claude'],
            status,
            platformTargets: []
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]?.status).toBe(status)
    expect(entries[0]?.config).toBeNull()
    expect(entries[0]?.install).toBeNull()
  })

  it('sets install info only when the host reports install-required', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'opencode',
            name: 'Opencode',
            version: '1.0.0',
            description: 'd',
            source: 'bundled',
            distribution: {
              binary: {
                'linux-x86_64': {
                  cmd: './opencode',
                  archive: 'https://example.com/opencode.zip',
                  sha256: 'a'.repeat(64),
                  args: ['acp'],
                  env: { OPENCODE: '1' }
                }
              }
            },
            runtimeRequirements: [],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]?.status).toBe('install-required')
    expect(entries[0]?.install).toMatchObject({
      kind: 'archive',
      archiveUrl: 'https://example.com/opencode.zip',
      cmd: './opencode',
      args: ['acp'],
      env: { OPENCODE: '1' }
    })
    expect(entries[0]?.manualInstall).toBeNull()
  })

  it('sets manualInstall (not install) when the host reports manual-install for a no-archive binary', async () => {
    // The host reports `manual-install` only for a binary target WITHOUT an
    // HTTPS archive (a no-sha256 archive is `install-required` now — the
    // trusted Zed catalog makes the install available without verification).
    // The renderer gates on the host's status so the install info reflects the
    // host's resolution: `manualInstall` carries cmd/args/env (no download).
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'no-archive',
            name: 'NoArchive',
            version: '1.0.0',
            description: 'd',
            source: 'bundled',
            distribution: {
              binary: {
                'linux-x86_64': {
                  cmd: './no-archive',
                  // NOTE: no `archive` — the host reports `manual-install`.
                  args: ['acp'],
                  env: { NO_ARCHIVE: '1' }
                }
              }
            },
            runtimeRequirements: [],
            status: 'manual-install',
            platformTargets: []
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]?.status).toBe('manual-install')
    // `install` must be null (the host offers no download).
    expect(entries[0]?.install).toBeNull()
    // `manualInstall` carries the cmd/args/env (no archiveUrl — manual install
    // does not download).
    expect(entries[0]?.manualInstall).toMatchObject({
      cmd: './no-archive',
      args: ['acp'],
      env: { NO_ARCHIVE: '1' }
    })
  })

  it('builds a spawn config from host `installed` when a host-installed agent is ready (no renderer persistence)', async () => {
    // The host overlays installed state: a host-installed binary agent is
    // reported `ready` with an `installed` block carrying the host-resolved
    // absolute `command`/`args`. The web client (no renderer persistence)
    // must build a spawn config from that `installed` block — without it, the
    // web could not reuse a host install.
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: {
          os: 'linux',
          arch: 'x86_64',
          runtimes: { npx: true, uvx: false, node: true, bun: false, python3: true }
        },
        agents: [
          {
            id: 'host-installed',
            name: 'HostInstalled',
            version: '1.0.0',
            description: 'd',
            source: 'bundled',
            distribution: {
              binary: {
                'linux-x86_64': {
                  cmd: './host-installed',
                  archive: 'https://example.com/host-installed.zip',
                  args: ['acp'],
                  env: { HOST: '1' }
                }
              }
            },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [],
            installed: {
              command: '/abs/acp-registry-binaries/host-installed/host-installed',
              args: ['acp']
            }
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]?.status).toBe('ready')
    expect(entries[0]?.installed).toBe(true)
    // The config is built from the host's installed command/args (NOT the
    // distribution cmd), so the web can spawn the host-installed binary.
    expect(entries[0]?.config).toMatchObject({
      command: '/abs/acp-registry-binaries/host-installed/host-installed',
      args: ['acp'],
      env: { HOST: '1' }
    })
    expect(entries[0]?.install).toBeNull()
    expect(entries[0]?.manualInstall).toBeNull()
  })

  it('degrades to an empty list when the catalog is unavailable', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: false,
      error: 'store unavailable',
      code: 'ACP_CATALOG_UNAVAILABLE'
    })

    const entries = await resolveSupportedAcpAgents([])
    expect(entries).toEqual([])
  })

  it('surfaces a persisted custom agent alongside catalog agents (CAP-5)', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'gemini',
            name: 'Gemini',
            version: '1.0.0',
            description: 'd',
            source: 'bundled',
            distribution: { npx: { package: 'gemini' } },
            runtimeRequirements: ['npx'],
            status: 'needs-runtime',
            platformTargets: []
          }
        ]
      }
    })
    const custom: StoredAgentConfig = {
      id: 'custom-abc',
      configId: 'custom-abc',
      name: 'Internal Helper',
      command: 'node',
      args: ['/path/to/agent.js'],
      env: { API_KEY: '$INTERNAL_API_KEY' },
      allowTerminal: false
    }

    const entries = await resolveSupportedAcpAgents([custom])

    const customEntry = entries.find((e) => e.id === 'custom-abc')
    expect(customEntry).toBeDefined()
    expect(customEntry?.configId).toBe('custom-abc')
    expect(customEntry?.status).toBe('ready')
    expect(customEntry?.installed).toBe(true)
    expect(customEntry?.config).toBe(custom)
    // Catalog agent still present.
    expect(entries.some((e) => e.id === 'gemini')).toBe(true)
  })

  it('persisted custom agent wins on configId collision with a registry agent (CAP-5)', async () => {
    // A persisted custom agent whose `configId` == a registry agent's configId
    // (`acp-registry:<id>`) must win over the catalog version (status 'ready',
    // the user's command/args/env). Persisted-wins is the inverse of the
    // terminal-native "built-ins win".
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'gemini',
            name: 'Gemini',
            version: '1.0.0',
            description: 'catalog version',
            source: 'bundled',
            distribution: { npx: { package: 'gemini' } },
            runtimeRequirements: ['npx'],
            status: 'needs-runtime',
            platformTargets: []
          }
        ]
      }
    })
    const overriding: StoredAgentConfig = {
      // custom agent (id NOT acp-registry:) but configId collides with the
      // registry agent's configId on purpose.
      id: 'custom-override',
      configId: registryConfigId('gemini'),
      name: 'Internal Helper',
      command: 'node',
      args: ['/path/to/internal.js'],
      env: { API_KEY: '$API_KEY' },
      allowTerminal: false
    }

    const entries = await resolveSupportedAcpAgents([overriding])

    // Exactly one entry for the colliding configId — the persisted custom one
    // wins (status 'ready', the user's command/args/env). The catalog loop
    // consumes the custom config via its configId-keyed lookup, so the entry
    // carries the catalog agent's id ('gemini') but the custom config. The
    // custom agent is NOT double-appended as a separate row (seenConfigIds
    // blocks it).
    const matching = entries.filter((e) => e.configId === registryConfigId('gemini'))
    expect(matching).toHaveLength(1)
    expect(matching[0]?.status).toBe('ready')
    expect(matching[0]?.config).toBe(overriding)
    // The custom config is surfaced (Copy JSON keys off config.id, NOT
    // entry.id, so it still identifies as a custom agent row).
    expect(matching[0]?.config?.id).toBe('custom-override')
    // No separate 'custom-override' entry — it merged into the gemini slot.
    expect(entries.filter((e) => e.id === 'custom-override')).toHaveLength(0)
  })

  it('surfaces persisted custom agents when the catalog fetch fails (degrade-mode)', async () => {
    listCatalogMock.mockResolvedValueOnce({
      success: false,
      error: 'store unavailable',
      code: 'ACP_CATALOG_UNAVAILABLE'
    })
    const custom: StoredAgentConfig = {
      id: 'custom-down',
      configId: 'custom-down',
      name: 'Offline Helper',
      command: 'node',
      args: [],
      env: {},
      allowTerminal: false
    }

    const entries = await resolveSupportedAcpAgents([custom])
    expect(entries).toHaveLength(1)
    expect(entries[0]?.id).toBe('custom-down')
    expect(entries[0]?.configId).toBe('custom-down')
    expect(entries[0]?.status).toBe('ready')
    expect(entries[0]?.installed).toBe(true)
    expect(entries[0]?.config).toBe(custom)
  })

  it('custom record wins over a registry override on configId collision regardless of input order', async () => {
    // CodeRabbit: precedence must be deterministic, not input-order-dependent.
    // A registry-backed override (id starts with `acp-registry:`) listed BEFORE
    // a custom agent sharing the same configId must NOT shadow the custom one.
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'gemini',
            name: 'Gemini',
            version: '1.0.0',
            description: 'catalog',
            source: 'bundled',
            distribution: { npx: { package: 'gemini' } },
            runtimeRequirements: ['npx'],
            status: 'needs-runtime',
            platformTargets: []
          }
        ]
      }
    })
    const registryOverride: StoredAgentConfig = {
      id: registryConfigId('gemini'),
      configId: registryConfigId('gemini'),
      name: 'Gemini Override',
      command: 'gemini-bin',
      args: [],
      env: {},
      allowTerminal: false
    }
    const custom: StoredAgentConfig = {
      id: 'custom-wins',
      configId: registryConfigId('gemini'),
      name: 'Internal Helper',
      command: 'node',
      args: ['/agent.js'],
      env: {},
      allowTerminal: false
    }

    // Registry override FIRST, custom SECOND — custom must still win.
    const entriesSecond = await resolveSupportedAcpAgents([registryOverride, custom])
    const matchSecond = entriesSecond.find((e) => e.configId === registryConfigId('gemini'))
    expect(matchSecond?.config).toBe(custom)

    // Custom FIRST, registry override SECOND — custom still wins.
    listCatalogMock.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'linux', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'gemini',
            name: 'Gemini',
            version: '1.0.0',
            description: 'catalog',
            source: 'bundled',
            distribution: { npx: { package: 'gemini' } },
            runtimeRequirements: ['npx'],
            status: 'needs-runtime',
            platformTargets: []
          }
        ]
      }
    })
    const entriesFirst = await resolveSupportedAcpAgents([custom, registryOverride])
    const matchFirst = entriesFirst.find((e) => e.configId === registryConfigId('gemini'))
    expect(matchFirst?.config).toBe(custom)
  })
})

describe('resolveSupportedAcpAgents installedVersion', () => {
  it('carries the host-installed manifest version into the entry for update detection', async () => {
    listCatalogMock.mockResolvedValue({
      success: true,
      data: {
        host: { os: 'macos', arch: 'aarch64', runtimes: {} },
        agents: [
          {
            id: 'someagent',
            name: 'Some Agent',
            version: '1.1.0',
            description: 'catalog',
            source: 'bundled',
            distribution: {
              binary: {
                'darwin-aarch64': { cmd: './someagent', archive: 'https://example.com/s.zip' }
              }
            },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [],
            installed: {
              command: '/abs/someagent/0.9.5/someagent',
              args: ['acp'],
              version: '0.9.5'
            }
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])

    expect(entries[0]?.installedVersion).toBe('0.9.5')
  })

  it('keeps the host Claude CLI probe separate from the ACP adapter install status', async () => {
    listCatalogMock.mockResolvedValueOnce({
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
            nodeMajor: 22,
            claudeCli: true
          }
        },
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Code',
            version: '1.0.0',
            description: 'Claude Agent ACP',
            source: 'bundled',
            distribution: { npx: { package: '@agentclientprotocol/claude-agent-acp@1.0.0' } },
            runtimeRequirements: ['node', 'npm', 'claude'],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })
    const entries = await resolveSupportedAcpAgents([])
    expect(entries[0]).toMatchObject({ status: 'install-required', cliInstalled: true })

    listCatalogMock.mockResolvedValueOnce({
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
            nodeMajor: 22,
            claudeCli: false
          }
        },
        agents: [
          {
            id: 'claude-acp',
            name: 'Claude Code',
            version: '1.0.0',
            description: 'Claude Agent ACP',
            source: 'bundled',
            distribution: { npx: { package: '@agentclientprotocol/claude-agent-acp@1.0.0' } },
            runtimeRequirements: ['node', 'npm', 'claude'],
            status: 'manual-install',
            platformTargets: []
          }
        ]
      }
    })
    const missing = await resolveSupportedAcpAgents([])
    expect(missing[0]).toMatchObject({ status: 'manual-install', cliInstalled: false })
  })

  it('keeps the host Codex CLI probe separate from the codex-acp adapter status', async () => {
    listCatalogMock.mockResolvedValueOnce({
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
            nodeMajor: 22,
            codexCli: true
          }
        },
        agents: [
          {
            id: 'codex-acp',
            name: 'Codex',
            version: '1.12.0',
            description: 'Codex ACP',
            source: 'bundled',
            distribution: { npx: { package: '@agentclientprotocol/codex-acp@1.12.0' } },
            runtimeRequirements: ['node', 'npm'],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })
    const installed = await resolveSupportedAcpAgents([])
    expect(installed[0]).toMatchObject({ status: 'install-required', cliInstalled: true })

    listCatalogMock.mockResolvedValueOnce({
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
            nodeMajor: 22,
            codexCli: false
          }
        },
        agents: [
          {
            id: 'codex-acp',
            name: 'Codex',
            version: '1.12.0',
            description: 'Codex ACP',
            source: 'bundled',
            distribution: { npx: { package: '@agentclientprotocol/codex-acp@1.12.0' } },
            runtimeRequirements: ['node', 'npm'],
            status: 'install-required',
            platformTargets: []
          }
        ]
      }
    })
    const missing = await resolveSupportedAcpAgents([])
    expect(missing[0]).toMatchObject({ status: 'install-required', cliInstalled: false })
  })

  it('uses an external Antigravity CLI command and its real acp version from the catalog', async () => {
    listCatalogMock.mockResolvedValue({
      success: true,
      data: {
        host: { os: 'windows', arch: 'x86_64', runtimes: {} },
        agents: [
          {
            id: 'antigravity-acp',
            name: 'Google Antigravity',
            version: '1.1.1',
            description: 'catalog',
            source: 'bundled',
            distribution: {
              binary: {
                'windows-x86_64': {
                  cmd: './agy_acp_server.exe',
                  archive: 'https://example.com/agy-acp-server.zip'
                }
              }
            },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [],
            installed: {
              command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe',
              args: ['acp'],
              version: '1.5.31'
            }
          }
        ]
      }
    })

    const entries = await resolveSupportedAcpAgents([])
    const entry = entries.find((candidate) => candidate.id === 'antigravity-acp')

    expect(entry?.status).toBe('ready')
    expect(entry?.installedVersion).toBe('1.5.31')
    expect(entry?.config).toMatchObject({
      id: 'acp-registry:antigravity-acp',
      command: 'C:\\Users\\fixture\\AppData\\Local\\agy\\bin\\agy.exe',
      args: ['acp']
    })
  })
})

describe('getInstalledCompatibleAgents', () => {
  function entry(
    id: string,
    overrides: Partial<SupportedAcpAgentEntry> = {}
  ): SupportedAcpAgentEntry {
    return {
      id,
      configId: registryConfigId(id),
      agent: agent(id, { npx: { package: id } }, id),
      config: null,
      status: 'ready',
      installed: true,
      install: null,
      manualInstall: null,
      runtimeLauncher: null,
      unavailableReason: null,
      source: 'bundled',
      ...overrides
    }
  }

  it('returns only really installed agents that support the requested API protocol', () => {
    const entries = [
      entry('opencode'),
      entry('codex-acp'),
      entry('pi-acp'),
      entry('claude-acp'),
      // Not installed even though the catalog lists it.
      entry('auggie', { status: 'install-required', installed: false }),
      // Installed but not compatible with the protocol.
      entry('gemini')
    ]

    expect(getInstalledCompatibleAgents(entries, 'openai-compatible').map((e) => e.id)).toEqual([
      'opencode',
      'codex-acp',
      'pi-acp'
    ])
    expect(getInstalledCompatibleAgents(entries, 'anthropic').map((e) => e.id)).toEqual([
      'opencode',
      'pi-acp',
      'claude-acp'
    ])
  })

  it('treats installed:false or non-ready entries as unavailable even if they share a compatible id', () => {
    const entries = [
      entry('codex-acp', { installed: false, status: 'install-required' }),
      entry('codex-acp', { installed: true, status: 'needs-runtime' })
    ]
    expect(getInstalledCompatibleAgents(entries, 'openai-compatible')).toEqual([])
  })
})
