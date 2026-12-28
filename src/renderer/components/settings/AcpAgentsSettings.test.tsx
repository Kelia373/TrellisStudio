import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockRegistryCatalog,
  mockListCatalog,
  mockInstallAcpAgent,
  mockClipboardWriteText,
  mockOpenUrl
} = vi.hoisted(() => ({
  mockRegistryCatalog: {
    usingRemoteRegistry: true,
    remoteAvailable: false,
    advisorySummary: null,
    checking: false,
    lastCheckedAt: null as string | null,
    checkForUpdates: vi.fn(),
    applyRemoteRegistry: vi.fn(),
    useBundledRegistry: vi.fn(),
    activeRegistry: [] as unknown[],
    remoteRegistry: [] as unknown[]
  },
  mockListCatalog: vi.fn(),
  mockInstallAcpAgent: vi.fn(),
  mockClipboardWriteText: vi.fn(),
  mockOpenUrl: vi.fn()
}))
const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

vi.mock('@/lib/acp-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp-api')>()
  return {
    ...actual,
    acpApi: { ...actual.acpApi, installAcpAgent: mockInstallAcpAgent }
  }
})
vi.mock('@/lib/agents/agent-setup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/agents/agent-setup')>()
  return { ...actual, installSupportedAgent: vi.fn(actual.installSupportedAgent) }
})
vi.mock('@/hooks/use-acp-registry-catalog', () => ({
  useAcpRegistryCatalog: () => mockRegistryCatalog
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    acpCatalogApi: { ...actual.acpCatalogApi, listCatalog: mockListCatalog },
    clipboardApi: { ...actual.clipboardApi, writeText: mockClipboardWriteText },
    openerApi: { ...actual.openerApi, openUrlWithSystemBrowser: mockOpenUrl }
  }
})
vi.mock('@/components/agents/CustomAcpAgentDialog', () => ({
  CustomAcpAgentDialog: ({ open, editingAgent }: { open: boolean; editingAgent?: unknown }) =>
    open ? (
      <div data-testid="custom-agent-dialog" data-editing={editingAgent ? 'true' : 'false'} />
    ) : null,
  exportAgentConfig: vi.fn(() => '{}')
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => true,
  cleanupTauriListener: vi.fn()
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async () => null),
    loadSessionPayloadTail: vi.fn(async () => null)
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return { ...actual, loadMcpServers: vi.fn(async () => []), saveMcpServers: vi.fn(async () => {}) }
})

import { AcpAgentsSettings } from '@/components/settings/AcpAgentsSettings'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { RegistryAgent } from '@/lib/agents/acp-registry'
import { installSupportedAgent } from '@/lib/agents/agent-setup'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'

function npxRegistryAgent(version: string): RegistryAgent {
  return {
    id: 'factory-droid',
    name: 'Factory Droid',
    version,
    description: 'Factory Droid - AI coding agent powered by Factory AI',
    distribution: { npx: { package: `droid@${version}`, args: ['exec', '--output-format', 'acp'] } }
  }
}

function persistedDroidConfig(version: string): StoredAgentConfig {
  return {
    id: 'acp-registry:factory-droid',
    templateId: 'factory-droid',
    configId: 'acp-registry:factory-droid',
    name: 'Factory Droid',
    command: 'npx',
    args: ['-y', `droid@${version}`, 'exec', '--output-format', 'acp'],
    env: {},
    allowTerminal: false
  }
}

function seedCatalog(): void {
  mockListCatalog.mockResolvedValue({
    success: true,
    data: {
      host: { os: 'macos', arch: 'aarch64', runtimes: { npx: true } },
      agents: [
        {
          id: 'factory-droid',
          name: 'Factory Droid',
          version: '0.219.0',
          description: 'Factory Droid - AI coding agent powered by Factory AI',
          source: 'bundled',
          distribution: {
            npx: { package: 'droid@0.219.0', args: ['exec', '--output-format', 'acp'] }
          },
          runtimeRequirements: ['npx'],
          status: 'ready',
          platformTargets: [],
          installed: null
        }
      ]
    }
  })
}

describe('AcpAgentsSettings per-agent update', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAcpStore.setState({ agentConfigs: [] })
    seedCatalog()
  })

  it('shows a version-drift badge and an Update button that rewrites the persisted pin', async () => {
    useAcpStore.setState({ agentConfigs: [persistedDroidConfig('0.218.1')] })
    mockRegistryCatalog.usingRemoteRegistry = true
    mockRegistryCatalog.activeRegistry = [npxRegistryAgent('0.219.0')]

    render(<AcpAgentsSettings />)

    // The resolved entry carries the registry version (0.219.0); the persisted
    // config still pins 0.218.1 → the row must surface the drift.
    await screen.findByText('0.218.1 → 0.219.0')

    fireEvent.click(screen.getByRole('button', { name: /update to 0\.219\.0/i }))

    await waitFor(() => {
      const updated = useAcpStore
        .getState()
        .agentConfigs.find((c) => c.id === 'acp-registry:factory-droid')
      expect(updated?.args).toEqual(['-y', 'droid@0.219.0', 'exec', '--output-format', 'acp'])
    })
  })

  it('updates in one click from bundled — the registry opt-in is absorbed into the click', async () => {
    useAcpStore.setState({ agentConfigs: [persistedDroidConfig('0.218.1')] })
    mockRegistryCatalog.usingRemoteRegistry = false
    mockRegistryCatalog.remoteRegistry = [npxRegistryAgent('0.219.0')]

    render(<AcpAgentsSettings />)

    // Agent language only: drift badge plus a direct per-agent action. No
    // registry concepts, no dead end.
    await screen.findByText('0.218.1 → 0.219.0')
    expect(screen.queryByText(/apply registry/i)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /update to 0\.219\.0/i }))
    await waitFor(() => {
      // The click opt-ins into the newer registry on the user's behalf, then
      // rewrites the pin — one action, explicit user consent preserved.
      expect(mockRegistryCatalog.applyRemoteRegistry).toHaveBeenCalledTimes(1)
      const updated = useAcpStore
        .getState()
        .agentConfigs.find((c) => c.id === 'acp-registry:factory-droid')
      expect(updated?.args).toEqual(['-y', 'droid@0.219.0', 'exec', '--output-format', 'acp'])
    })
  })

  it('shows a Latest chip for checked agents whose spawn version has no drift', async () => {
    useAcpStore.setState({ agentConfigs: [persistedDroidConfig('0.219.0')] })
    mockRegistryCatalog.usingRemoteRegistry = true
    mockRegistryCatalog.activeRegistry = [npxRegistryAgent('0.219.0')]

    render(<AcpAgentsSettings />)

    await screen.findByText('Latest')
  })
})

describe('AcpAgentsSettings Check for updates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAcpStore.setState({ agentConfigs: [] })
    seedCatalog()
  })

  it('sends a manual check', async () => {
    mockRegistryCatalog.checkForUpdates.mockResolvedValue(null)
    render(<AcpAgentsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))

    await waitFor(() => expect(mockRegistryCatalog.checkForUpdates).toHaveBeenCalledWith('manual'))
  })

  it('warns that the registry was unreachable instead of saying everything is up to date', async () => {
    mockRegistryCatalog.checkForUpdates.mockResolvedValue({
      updatedCount: 0,
      newAgentIds: [],
      fetchedAt: '2026-10-15T12:00:00+00:00',
      source: 'cache',
      registryUnreachable: true
    })
    render(<AcpAgentsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    const [title, options] = toast.warning.mock.calls[0] as [string, { description: string }]
    expect(title).toBe("Couldn't reach the agent registry.")
    expect(options.description).toMatch(/^Cached results from Oct 15, 2026, .+ show no updates\.$/)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('counts the updates the cached results show when the registry was unreachable', async () => {
    mockRegistryCatalog.checkForUpdates.mockResolvedValue({
      updatedCount: 2,
      newAgentIds: [],
      fetchedAt: '2026-10-15T12:00:00+00:00',
      source: 'cache',
      registryUnreachable: true
    })
    render(<AcpAgentsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    const [, options] = toast.warning.mock.calls[0] as [string, { description: string }]
    expect(options.description).toMatch(
      /^Cached results from Oct 15, 2026, .+ show 2 agent updates\.$/
    )
  })

  it('still says all agents are up to date after a reachable check', async () => {
    mockRegistryCatalog.checkForUpdates.mockResolvedValue({
      updatedCount: 0,
      newAgentIds: [],
      fetchedAt: '2026-10-16T09:30:00+00:00',
      source: 'network',
      registryUnreachable: false
    })
    render(<AcpAgentsSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('All agents are up to date.'))
    expect(toast.warning).not.toHaveBeenCalled()
  })
})

describe('AcpAgentsSettings installed / not-installed groups', () => {
  function seedInstalledAndUninstalled(): void {
    mockListCatalog.mockResolvedValue({
      success: true,
      data: {
        host: { os: 'macos', arch: 'aarch64', runtimes: { npx: true } },
        agents: [
          {
            id: 'command-code-acp',
            name: 'Command Code',
            version: '1.96.0',
            description: "Command Code's coding agent",
            source: 'native',
            distribution: { npx: { package: 'command-code', args: ['acp'] } },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [],
            installed: { command: 'cmdc', args: ['acp'], version: '1.96.0' }
          },
          {
            id: 'factory-droid',
            name: 'Factory Droid',
            version: '0.219.0',
            description: 'Factory Droid - AI coding agent powered by Factory AI',
            source: 'registry',
            distribution: { npx: { package: 'droid@0.219.0' } },
            runtimeRequirements: ['npx'],
            status: 'ready',
            platformTargets: [],
            installed: null
          }
        ]
      }
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    useAcpStore.setState({ agentConfigs: [] })
    seedInstalledAndUninstalled()
  })

  it('groups rows by Installed (top) and Not installed (bottom) without Built-in or Registry labels', async () => {
    render(<AcpAgentsSettings />)

    await screen.findByText('Command Code')

    const installedGroup = screen.getByTestId('agents-group-installed')
    const uninstalledGroup = screen.getByTestId('agents-group-not-installed')

    expect(
      installedGroup.compareDocumentPosition(uninstalledGroup) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(within(installedGroup).getByText('Command Code')).toBeInTheDocument()
    expect(within(installedGroup).getByText('Available')).toBeInTheDocument()
    expect(within(installedGroup).queryByText('Factory Droid')).toBeNull()

    // Uninstalled npx package must sit in Not installed and never display a fake Available green dot.
    expect(within(uninstalledGroup).getByText('Factory Droid')).toBeInTheDocument()
    expect(within(uninstalledGroup).queryByText('Available')).toBeNull()
    expect(within(uninstalledGroup).getAllByText('Not installed').length).toBeGreaterThanOrEqual(1)

    // Internal source tags and headings are completely removed.
    expect(screen.queryByTestId('agent-source-command-code-acp')).toBeNull()
    expect(screen.queryByTestId('agent-source-factory-droid')).toBeNull()
    expect(screen.queryByText('Built-in')).toBeNull()
    expect(screen.queryByText('Registry')).toBeNull()
  })

  it('shows a quiet empty hint under Installed when no agent is installed yet', async () => {
    mockListCatalog.mockResolvedValueOnce({
      success: true,
      data: {
        host: { os: 'macos', arch: 'aarch64', runtimes: { npx: true } },
        agents: [
          {
            id: 'factory-droid',
            name: 'Factory Droid',
            version: '0.219.0',
            description: 'Factory Droid - AI coding agent powered by Factory AI',
            source: 'registry',
            distribution: { npx: { package: 'droid@0.219.0' } },
            runtimeRequirements: ['npx'],
            status: 'ready',
            platformTargets: [],
            installed: null
          }
        ]
      }
    })

    render(<AcpAgentsSettings />)

    const installedGroup = await screen.findByTestId('agents-group-installed')
    expect(
      within(installedGroup).getByText(
        'No agents installed yet. Install one below or add a custom agent.'
      )
    ).toBeInTheDocument()
    expect(
      within(screen.getByTestId('agents-group-not-installed')).getByText('Factory Droid')
    ).toBeInTheDocument()
  })
})

describe('AcpAgentsSettings custom agent removal (#1503)', () => {
  const customConfig: StoredAgentConfig = {
    id: 'custom-my-agent',
    templateId: 'custom',
    configId: 'custom-my-agent',
    name: 'My Custom Agent',
    command: '/usr/local/bin/my-agent',
    args: ['acp'],
    env: {},
    allowTerminal: false
  }

  beforeEach(() => {
    vi.clearAllMocks()
    useAcpStore.setState({ agentConfigs: [customConfig] })
    seedCatalog()
  })

  it('removes a custom agent only after confirmation', async () => {
    render(<AcpAgentsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(useAcpStore.getState().agentConfigs.map((c) => c.id)).toEqual(['custom-my-agent'])

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))

    await waitFor(() => {
      expect(useAcpStore.getState().agentConfigs).toEqual([])
    })
    expect(toast.success).toHaveBeenCalledWith('My Custom Agent removed')
  })

  it('opens the edit dialog from a custom row with its saved values', async () => {
    render(<AcpAgentsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    const dialog = await screen.findByTestId('custom-agent-dialog')
    expect(dialog).toHaveAttribute('data-editing', 'true')
  })

  it('keeps the custom agent when the removal is cancelled', async () => {
    render(<AcpAgentsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })
    expect(useAcpStore.getState().agentConfigs.map((c) => c.id)).toEqual(['custom-my-agent'])
  })

  it('offers no Remove or Clear saved path on bundled registry rows', async () => {
    useAcpStore.setState({
      agentConfigs: [{ ...persistedDroidConfig('0.219.0') }]
    })

    render(<AcpAgentsSettings />)

    await screen.findByText('Factory Droid')
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Clear saved path' })).toBeNull()
  })
})

describe('AcpAgentsSettings in-place agent install', () => {
  const geminiInstalled = {
    command: '/home/u/.troupe/agents/gemini-cli/gemini',
    args: ['--acp']
  }

  function geminiCatalogAgent(): Record<string, unknown> {
    return {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      version: '1.0.0',
      description: 'Gemini coding agent',
      source: 'bundled',
      distribution: {
        binary: {
          'darwin-aarch64': {
            cmd: './gemini',
            archive: 'https://example.test/gemini.tgz',
            args: ['--acp'],
            env: { GEMINI_MODE: 'acp' }
          }
        }
      },
      runtimeRequirements: [],
      status: 'install-required',
      platformTargets: [],
      installed: null
    }
  }

  function seedSingleAgentCatalog(
    agent: Record<string, unknown>,
    runtimes: Record<string, boolean> = { npx: true, uvx: true }
  ): void {
    mockListCatalog.mockResolvedValue({
      success: true,
      data: {
        host: { os: 'macos', arch: 'aarch64', runtimes },
        agents: [agent]
      }
    })
  }

  function deferred<T>(): {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
  } {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockListCatalog.mockReset()
    mockInstallAcpAgent.mockReset()
    mockClipboardWriteText.mockReset()
    mockOpenUrl.mockReset()
    mockClipboardWriteText.mockResolvedValue({ success: true, data: undefined })
    mockOpenUrl.mockResolvedValue({ success: true, data: undefined })
    useAcpStore.setState({ agentConfigs: [] })
  })

  it('shows Install for an installable agent, blocks duplicate clicks while installing, then shows success and ready', async () => {
    const gate = deferred<typeof geminiInstalled>()
    mockInstallAcpAgent.mockReturnValueOnce(gate.promise)
    seedSingleAgentCatalog(geminiCatalogAgent())

    render(<AcpAgentsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    const busyButton = await screen.findByRole('button', { name: /installing…/i })
    expect(busyButton).toBeDisabled()
    expect(busyButton.querySelector('.tm-comet')).not.toBeNull()
    expect(vi.mocked(installSupportedAgent)).toHaveBeenCalledTimes(1)
    expect(mockInstallAcpAgent).toHaveBeenCalledTimes(1)
    expect(mockInstallAcpAgent).toHaveBeenCalledWith('gemini-cli')

    fireEvent.click(busyButton)
    expect(vi.mocked(installSupportedAgent)).toHaveBeenCalledTimes(1)
    expect(mockInstallAcpAgent).toHaveBeenCalledTimes(1)

    gate.resolve(geminiInstalled)

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Gemini CLI installed'))
    await waitFor(() => expect(mockListCatalog).toHaveBeenCalledWith(true))
    expect(await screen.findByText('Available')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
    expect(useAcpStore.getState().agentConfigs.map((c) => c.id)).toEqual([
      'acp-registry:gemini-cli'
    ])
  })

  it('shows a clear error and restores the Install button for a retry after a failed install', async () => {
    mockInstallAcpAgent.mockRejectedValueOnce(new Error('checksum mismatch'))
    seedSingleAgentCatalog(geminiCatalogAgent())

    render(<AcpAgentsSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Install' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to install Gemini CLI', {
        description: 'checksum mismatch'
      })
    )
    expect(toast.success).not.toHaveBeenCalled()
    const retryButton = screen.getByRole('button', { name: 'Install' })
    expect(retryButton).toBeEnabled()
    expect(useAcpStore.getState().agentConfigs).toEqual([])

    mockInstallAcpAgent.mockResolvedValueOnce(geminiInstalled)
    fireEvent.click(retryButton)

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Gemini CLI installed'))
    expect(await screen.findByText('Available')).toBeInTheDocument()
  })

  it('expands manual-install guidance with a copyable command', async () => {
    seedSingleAgentCatalog({
      id: 'cursor-agent',
      name: 'Cursor Agent',
      version: '1.0.0',
      description: 'Cursor CLI agent',
      source: 'bundled',
      distribution: {
        binary: {
          'darwin-aarch64': { cmd: './cursor-agent', args: ['acp'] }
        }
      },
      runtimeRequirements: [],
      status: 'manual-install',
      platformTargets: [],
      installed: null
    })

    render(<AcpAgentsSettings />)

    const guideButton = await screen.findByRole('button', { name: /how to install/i })
    expect(guideButton).toHaveAttribute('aria-expanded', 'false')
    expect(
      screen.queryByText('Run this command in a terminal, then come back to this page.')
    ).toBeNull()

    fireEvent.click(guideButton)

    expect(guideButton).toHaveAttribute('aria-expanded', 'true')
    expect(
      screen.getByText('Run this command in a terminal, then come back to this page.')
    ).toBeInTheDocument()
    expect(screen.getByText('./cursor-agent acp')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /copy command/i }))

    await waitFor(() => expect(mockClipboardWriteText).toHaveBeenCalledWith('./cursor-agent acp'))
    expect(toast.success).toHaveBeenCalledWith('Command copied', { description: undefined })
  })

  it('offers a runtime help action for a needs-runtime agent', async () => {
    seedSingleAgentCatalog(
      {
        id: 'runtime-agent',
        name: 'Runtime Agent',
        version: '1.0.0',
        description: 'Needs Node.js first',
        source: 'bundled',
        distribution: { npx: { package: 'runtime-agent@1.0.0', args: ['acp'] } },
        runtimeRequirements: ['npx'],
        status: 'needs-runtime',
        platformTargets: [],
        installed: null
      },
      { npx: false, uvx: false }
    )

    render(<AcpAgentsSettings />)

    const runtimeButton = await screen.findByRole('button', { name: 'Install Node.js' })
    expect(
      screen.getByText('Install Node.js so npx is available on your PATH.')
    ).toBeInTheDocument()

    fireEvent.click(runtimeButton)

    await waitFor(() => expect(mockOpenUrl).toHaveBeenCalledWith('https://nodejs.org/en/download'))
  })
})

describe('AcpAgentsSettings Wave 2 path disclosure and zh-CN localization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    mockRegistryCatalog.lastCheckedAt = null
    mockRegistryCatalog.remoteAvailable = false
    mockRegistryCatalog.advisorySummary = null
    useAcpStore.setState({
      agentConfigs: [
        {
          id: 'acp-registry:command-code-acp',
          templateId: 'command-code-acp',
          configId: 'acp-registry:command-code-acp',
          name: 'Command Code',
          command: 'C:\\Users\\demo\\cmdc.exe',
          args: ['acp'],
          env: {},
          allowTerminal: false
        }
      ]
    })
    mockListCatalog.mockResolvedValue({
      success: true,
      data: {
        host: { os: 'windows', arch: 'x86_64', runtimes: { npx: true } },
        agents: [
          {
            id: 'command-code-acp',
            name: 'Command Code',
            version: '1.96.0',
            description: "Command Code's coding agent",
            source: 'native',
            distribution: { npx: { package: 'command-code', args: ['acp'] } },
            runtimeRequirements: [],
            status: 'ready',
            platformTargets: [],
            installed: { command: 'C:\\Users\\demo\\cmdc.exe', args: ['acp'], version: '1.96.0' }
          }
        ]
      }
    })
  })

  afterEach(() => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
  })

  it('keeps binary path editor collapsed by default and reveals it on demand', async () => {
    render(<AcpAgentsSettings />)

    const toggle = await screen.findByTestId('agent-path-toggle-command-code-acp')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('agent-path-editor-command-code-acp')).toBeNull()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('agent-path-editor-command-code-acp')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Browse' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save path' })).toBeInTheDocument()
  })

  it('localizes update summary, dates, and row controls in zh-CN', async () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, language: 'zh-CN' },
      isLoaded: true
    })
    mockRegistryCatalog.remoteAvailable = true
    mockRegistryCatalog.lastCheckedAt = '2026-12-23T15:00:00Z'
    mockRegistryCatalog.advisorySummary = { updatedCount: 3 } as never

    render(<AcpAgentsSettings />)

    expect(await screen.findByText(/3 项智能体更新可用 · 检查于/)).toBeInTheDocument()
    expect(screen.queryByText(/agent updates available/i)).toBeNull()
    expect(screen.getByTestId('agent-path-toggle-command-code-acp')).toHaveTextContent('路径')
    fireEvent.click(screen.getByTestId('agent-path-toggle-command-code-acp'))
    expect(screen.getByRole('button', { name: '浏览' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存路径' })).toBeInTheDocument()
  })
})
