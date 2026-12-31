/**
 * Item 234 multi-component integration tests.
 *
 * Real stores (`quota-store`, `model-pools-store`, `acp-store`,
 * `bot-workspace-store`, draft/drill stores) and real panels/dialogs are
 * mounted; only the host transport boundaries (availability snapshot, API
 * provider list, pool/bot HTTP facades, catalog resolver, external quota
 * probe) are stubbed.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountAvailability, AccountAvailabilitySnapshot } from '@/lib/account-availability'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import type { ApiProviderView } from '@/lib/api-providers'
import type { BotView } from '@/lib/bots-api'
import type { ModelPool, ProviderCooldown } from '@/lib/model-pools-api'

const host = vi.hoisted(() => ({
  snapshot: {
    generatedAt: 1,
    accounts: [],
    currentAccounts: {}
  } as AccountAvailabilitySnapshot,
  providers: [] as ApiProviderView[],
  pools: [] as ModelPool[],
  cooldowns: [] as ProviderCooldown[],
  bots: [] as BotView[],
  saveBot: vi.fn(),
  resumePoolCooldown: vi.fn(async (accountKey: string) => ({
    ok: true as const,
    data: { accountKey, status: 'active' as const, updatedAt: 1 }
  })),
  toasts: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
  quotaFetch: vi.fn()
}))

function ok<T>(data: T) {
  return { ok: true as const, data }
}

function apiProvider(
  id: string,
  name: string,
  over: Partial<ApiProviderView> = {}
): ApiProviderView {
  return {
    id,
    name,
    kind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    models: ['model-a'],
    defaultModel: 'model-a',
    enabled: true,
    hasApiKey: true,
    effectiveAgentId: 'opencode',
    ...over
  }
}

function account(
  over: Partial<AccountAvailability> & {
    accountKey: string
    accountId: string
    provider: string
    agentId: string
  }
): AccountAvailability {
  return {
    displayName: over.accountId,
    status: 'signed_in',
    isDefault: over.accountId === 'default',
    canCreateSession: true,
    canRoute: true,
    models: [],
    ...over,
    legacyAccountKeys:
      over.legacyAccountKeys ??
      (over.provider === 'api'
        ? []
        : [`agent:acp-registry:${over.agentId}`, `agent:${over.agentId}`])
  }
}

function signedInClaude(id = 'default', name = 'Default'): AccountAvailability {
  return account({
    accountKey: `claude:${id}`,
    accountId: id,
    provider: 'claude',
    agentId: 'claude-acp',
    displayName: name
  })
}

function signedOutClaude(id = 'default', name = 'Default'): AccountAvailability {
  return account({
    accountKey: `claude:${id}`,
    accountId: id,
    provider: 'claude',
    agentId: 'claude-acp',
    displayName: name,
    status: 'signed_out',
    canCreateSession: false,
    canRoute: false,
    unavailableReason: `The claude account "${name}" is signed out.`
  })
}

function apiAccount(
  provider: ApiProviderView,
  over: Partial<AccountAvailability> = {}
): AccountAvailability {
  return account({
    accountKey: `provider:${provider.id}`,
    accountId: provider.id,
    provider: 'api',
    agentId: provider.effectiveAgentId ?? 'opencode',
    displayName: provider.name,
    models: provider.models,
    isDefault: false,
    ...over
  })
}

function snapshot(accounts: AccountAvailability[]): AccountAvailabilitySnapshot {
  return { generatedAt: Date.now(), accounts, currentAccounts: {} }
}

function storedConfig(id: string, templateId: string, name: string) {
  return {
    id,
    configId: id,
    templateId,
    name,
    command: 'npx',
    args: [],
    env: {},
    allowTerminal: false
  }
}

function entryFor(config: ReturnType<typeof storedConfig>): SupportedAcpAgentEntry {
  return {
    id: config.templateId,
    configId: config.id,
    agent: {
      id: config.templateId,
      name: config.name,
      version: '1.0.0',
      description: config.name,
      distribution: {}
    },
    config,
    status: 'ready',
    installed: true,
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

function botView(slug: string, binding: BotView['engineBinding']): BotView {
  return {
    slug,
    name: 'Dev Bot',
    avatar: 'thumbs:orca:d8e6f8',
    engineBinding: binding,
    memoryMode: 'trellis',
    includeUserMd: true,
    mcpMode: 'inherit',
    mcpServerIds: [],
    skillMode: 'inherit',
    skillNames: [],
    permissionBias: 'same-as-chat',
    enabled: true,
    extraArgs: [],
    templateId: null,
    defaultWorkingDir: null,
    soulBytes: 0,
    memoryLines: 0,
    skills: [],
    folderPath: `C:/data/bots/${slug}`
  }
}

vi.mock('@/lib/account-availability', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/account-availability')>()
  return {
    ...actual,
    getAccountAvailability: vi.fn(async () => ok(structuredClone(host.snapshot)))
  }
})

vi.mock('@/lib/api-providers', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api-providers')>()
  return {
    ...actual,
    listApiProviders: vi.fn(async () => ok(structuredClone(host.providers)))
  }
})

vi.mock('@/lib/model-pools-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    listModelPools: vi.fn(async () => ok(structuredClone(host.pools))),
    listProviderCooldowns: vi.fn(async () => ok(structuredClone(host.cooldowns))),
    createModelPool: vi.fn(async (input: ModelPool) => {
      const saved = {
        ...input,
        id: input.id ?? `pool_${host.pools.length + 1}`
      }
      host.pools = [...host.pools.filter((pool) => pool.id !== saved.id), saved]
      return ok(saved)
    }),
    updateModelPool: vi.fn(async (input: ModelPool) => {
      host.pools = host.pools.map((pool) => (pool.id === input.id ? input : pool))
      return ok(input)
    }),
    deleteModelPool: vi.fn(async (id: string) => {
      host.pools = host.pools.filter((pool) => pool.id !== id)
      return ok(true)
    }),
    pauseProviderCooldown: vi.fn(async (accountKey: string) =>
      ok({ accountKey, status: 'paused', updatedAt: 1 })
    ),
    resumeProviderCooldown: vi.fn(async (accountKey: string) =>
      ok({ accountKey, status: 'active', updatedAt: 1 })
    ),
    resumePoolCooldown: (...args: [string]) => host.resumePoolCooldown(...args)
  }
})

vi.mock('@/lib/bots-api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/bots-api')>()
  return {
    ...actual,
    listBots: vi.fn(async () => ok(structuredClone(host.bots))),
    saveBot: (...args: unknown[]) => host.saveBot(...args),
    readBotFile: vi.fn(async (_slug: string, target: string) => ({
      ok: true,
      data: { target, content: '', exists: false, bytes: 0, revision: 'r1' }
    })),
    writeBotFile: vi.fn(async (_slug: string, target: string, content: string) => ({
      ok: true,
      data: { target, content, exists: true, bytes: content.length, revision: 'r2' }
    })),
    listBotMemoryTopics: vi.fn(async () => ok([])),
    listBotSkills: vi.fn(async () => ok([])),
    readBotSkill: vi.fn(async () => ok({ name: 'skill', content: '' })),
    writeBotSkill: vi.fn(async () => ok({ name: 'skill', content: '' })),
    readBotPrivateMcp: vi.fn(async () => ok({ servers: [] })),
    saveBotPrivateMcp: vi.fn(async () => ok({ servers: [] })),
    listConnectorStatuses: vi.fn(async () => ok([])),
    readBotConnectors: vi.fn(async () =>
      ok({ github: { enabled: false, repos: [] }, google: { enabled: false, account: null } })
    ),
    saveBotConnectors: vi.fn(async (_slug: string, config: unknown) => ok(config)),
    getComposioStatus: vi.fn(async () => ok({ configured: false, accounts: [] })),
    saveComposioKey: vi.fn(async () => ok({ configured: false, accounts: [] })),
    deleteComposioKey: vi.fn(async () => ok({ configured: false, accounts: [] })),
    startComposioOAuth: vi.fn(async () => ok({ appSlug: 'x', redirectUrl: 'https://x' })),
    previewBot: vi.fn(async () => ok({ instructions: '', skills: [], sources: [], bytes: 0 })),
    deleteBot: vi.fn(async () => ok(true)),
    openBotFolder: vi.fn(async () => ok('')),
    listBotMemoryEntries: vi.fn(async () => ok([])),
    listBotMemoryChangelog: vi.fn(async () => ok([])),
    addBotMemoryEntry: vi.fn(async () => ok({ id: 'line-1' })),
    updateBotMemoryEntry: vi.fn(async () => ok({ id: 'line-1' })),
    deleteBotMemoryEntry: vi.fn(async () => ok(true)),
    openBotMemoryFile: vi.fn(async () => ok({ path: '' }))
  }
})

vi.mock('@/lib/bot-templates', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/bot-templates')>()
  return {
    ...actual,
    cachedBotTemplates: () => [],
    loadBotTemplates: vi.fn(async () => [])
  }
})

vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useResolvedSupportedAcpAgents: (configs: readonly ReturnType<typeof storedConfig>[]) =>
    configs.map(entryFor),
  useSupportedAcpAgentCatalog: (configs: readonly ReturnType<typeof storedConfig>[]) => ({
    entries: configs.map(entryFor),
    checking: false,
    recheck: () => {}
  })
}))

vi.mock('@/hooks/use-agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, reload: vi.fn() })
}))

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => host.toasts.error(...args),
    success: (...args: unknown[]) => host.toasts.success(...args),
    info: (...args: unknown[]) => host.toasts.info(...args)
  }
}))

vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => undefined) }))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    clipboardApi: { writeText: vi.fn(async () => undefined) },
    filesystemApi: {
      grantFsScope: vi.fn(async () => ({
        success: true,
        data: { granted: [], failed: [] }
      }))
    },
    persistenceApi: {
      read: vi.fn(async () => ({ success: false, code: 'KEY_NOT_FOUND' })),
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true }))
    }
  }
})

vi.mock('@/components/settings/provider/api-provider-quota', async (importActual) => {
  const actual =
    await importActual<typeof import('@/components/settings/provider/api-provider-quota')>()
  return {
    ...actual,
    fetchProviderQuotaSafe: (providerId: string) => host.quotaFetch(providerId)
  }
})

import { BotSettingsPanel } from '@/components/bots/BotSettingsPanel'
import { CreateBotDialog } from '@/components/bots/CreateBotDialog'
import { ModelPoolsSettings } from '@/components/settings/model-pools/ModelPoolsSettings'
import { resetFallbackMemoryChangelogForTests } from '@/pages/bot-settings/bot-memory-adapter'
import {
  resetBotSettingsDrillForTests,
  useBotSettingsDrillStore
} from '@/pages/bot-settings/bot-settings-drill-store'
import { useAcpStore } from '@/stores/acp-store'
import { resetBotConnectorsStoreForTests } from '@/stores/bot-connectors-store'
import { resetBotSettingsDraftsForTests } from '@/stores/bot-settings-draft-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'

const CLAUDE_CONFIG = storedConfig('acp-registry:claude-acp', 'claude-acp', 'Claude Code')
const CODEX_CONFIG = storedConfig('acp-registry:codex-acp', 'codex-acp', 'Codex')

const basePool: ModelPool = {
  id: 'pool_main',
  name: '主池',
  entries: [
    {
      id: 'slot_claude',
      accountId: 'claude:default',
      agentId: 'acp-registry:claude-acp',
      modelId: 'claude-sonnet-4',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

function signedInCodex(id: string, name: string): AccountAvailability {
  return account({
    accountKey: `codex:${id}`,
    accountId: id,
    provider: 'codex',
    agentId: 'codex-acp',
    displayName: name
  })
}

const CODEX_CATALOG = {
  models: {
    currentModelId: 'gpt-5-codex',
    availableModels: [
      { modelId: 'gpt-5-codex', name: 'GPT-5 Codex' },
      { modelId: 'gpt-5-mini', name: 'GPT-5 Mini' }
    ]
  },
  configOptions: [
    {
      id: 'thought_level',
      name: 'Effort',
      type: 'select',
      category: 'thought_level',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }
      ]
    }
  ],
  modes: null,
  updatedAt: 1
}

function setConfigs(configs = [CLAUDE_CONFIG]) {
  const agentOptionsCache: Record<string, unknown> = {
    [CLAUDE_CONFIG.id]: {
      models: {
        currentModelId: 'claude-sonnet-4',
        availableModels: [{ modelId: 'claude-sonnet-4', name: 'Claude Sonnet 4' }]
      },
      configOptions: [],
      modes: null,
      updatedAt: 1
    }
  }
  if (configs.some((config) => config.id === CODEX_CONFIG.id)) {
    agentOptionsCache[CODEX_CONFIG.id] = CODEX_CATALOG
  }
  useAcpStore.setState({
    agentConfigs: configs,
    agentOptionsCache
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  cleanup()
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn()
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => undefined
  }
  host.snapshot = snapshot([])
  host.providers = []
  host.pools = [{ ...basePool, entries: basePool.entries.map((slot) => ({ ...slot })) }]
  host.cooldowns = []
  host.resumePoolCooldown.mockClear()
  host.bots = []
  host.saveBot.mockImplementation(async (input: Record<string, unknown>) => {
    const name = String(input.name ?? 'Bot')
    const bot = botView(
      String(input.slug ?? 'new-bot'),
      input.engineBinding as BotView['engineBinding']
    )
    bot.name = name
    return ok(bot)
  })
  host.quotaFetch.mockResolvedValue({
    status: 'ok',
    kind: 'windows',
    windows: [],
    checkedAt: 1
  })
  useQuotaStore.getState().resetForTests()
  useModelPoolsStore.setState({
    pools: [
      {
        id: 'auto',
        name: '自动路由',
        entries: [],
        retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 },
        builtIn: true
      },
      ...host.pools
    ],
    cooldowns: {},
    loaded: false,
    loading: false,
    error: null
  })
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useBotSettingsDrillStore.setState({ viewByWorkspace: {} })
  resetBotSettingsDraftsForTests()
  resetBotSettingsDrillForTests()
  resetBotConnectorsStoreForTests()
  resetFallbackMemoryChangelogForTests()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'ready',
    sidePanelVisible: false,
    sidePanelVisibleByProject: {},
    lastColumnTabByProject: {},
    botSettingsPageByProject: {}
  })
  setConfigs([CLAUDE_CONFIG])
})

afterEach(() => {
  cleanup()
})

async function reloadAvailability() {
  await act(async () => {
    await useQuotaStore.getState().reloadAccountAvailability()
  })
}

function openNewSlotDialog() {
  fireEvent.click(screen.getByTestId('pool-add-slot-pool_main'))
}

async function selectOptionsOf(triggerTestId: string): Promise<string[]> {
  const trigger = screen.getByTestId(triggerTestId)
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  fireEvent.click(trigger)
  const listbox = await screen.findByRole('listbox')
  return within(listbox)
    .getAllByRole('option')
    .map((option) => option.textContent ?? '')
}

async function closeSelect() {
  const listbox = screen.queryByRole('listbox')
  if (listbox) fireEvent.keyDown(listbox, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
}

describe('Item 234 account availability integration', () => {
  it('removes the last signed-in OAuth account from routing count, new-slot choices and restores after re-login', async () => {
    host.snapshot = snapshot([signedInClaude()])
    const view = render(<ModelPoolsSettings />)
    const count = await screen.findByTestId('pool-auto-available-count')
    await waitFor(() => expect(count).toHaveTextContent('当前可用 1 个账户'))

    openNewSlotDialog()
    expect(await screen.findByTestId('slot-editor-dialog')).toBeInTheDocument()
    expect((await selectOptionsOf('slot-dialog-account')).join(' ')).toContain('Default')
    await closeSelect()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // Sign out: snapshot projection drops the account immediately.
    host.snapshot = snapshot([signedOutClaude()])
    await reloadAvailability()
    await waitFor(() => expect(count).toHaveTextContent('当前可用 0 个账户'))
    expect(screen.getByTestId('pool-slot-row-pool_main-0')).toHaveTextContent('不可用')

    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const trigger = screen.getByTestId('slot-dialog-account')
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole('option', { name: /Default/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // Reload/store reset with the same signed-out snapshot stays consistent.
    view.unmount()
    useQuotaStore.getState().resetForTests()
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 0 个账户')
    )

    // Re-login restores count, historical slot health and new-slot candidates.
    host.snapshot = snapshot([signedInClaude()])
    await reloadAvailability()
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 1 个账户')
    )
    expect(screen.getByTestId('pool-slot-row-pool_main-0')).toHaveTextContent('可用')
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    expect((await selectOptionsOf('slot-dialog-account')).join(' ')).toContain('Default')
  })

  it('exposes only the still-signed-in real account when the default account signs out', async () => {
    host.snapshot = snapshot([
      signedOutClaude('default', 'Default'),
      signedInClaude('work', 'Work')
    ])
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 1 个账户')
    )
    expect(screen.getByTestId('pool-slot-row-pool_main-0')).toHaveTextContent('不可用')

    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const options = await selectOptionsOf('slot-dialog-account')
    expect(options.join(' ')).toContain('Work')
    expect(options.join(' ')).not.toContain('Default')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Work/ }))
    fireEvent.click(screen.getByTestId('slot-dialog-save'))
    await waitFor(() =>
      expect(
        useModelPoolsStore
          .getState()
          .pools.find((pool) => pool.id === 'pool_main')
          ?.entries.some((slot) => slot.accountId === 'claude:work')
      ).toBe(true)
    )
  })

  it('marks a disabled or keyless API provider non-schedulable in pool candidates and quota probing', async () => {
    const usable = apiProvider('apip-on', 'Usable API', { models: ['qwen-max'] })
    const disabled = apiProvider('apip-off', 'Disabled API', {
      enabled: false,
      models: ['qwen-off']
    })
    const noKey = apiProvider('apip-nokey', 'No key API', {
      hasApiKey: false,
      models: ['qwen-keyless']
    })
    host.providers = [usable, disabled, noKey]
    host.snapshot = snapshot([
      apiAccount(usable),
      apiAccount(disabled, {
        status: 'disabled',
        canCreateSession: false,
        canRoute: false,
        unavailableReason: 'The API account "Disabled API" is disabled.'
      }),
      apiAccount(noKey, {
        status: 'missing_credentials',
        canCreateSession: false,
        canRoute: false,
        unavailableReason: 'The API account "No key API" has no API key.'
      })
    ])
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 1 个账户')
    )
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const options = (await selectOptionsOf('slot-dialog-account')).join(' ')
    expect(options).toContain('Usable API')
    expect(options).not.toContain('Disabled API')
    expect(options).not.toContain('No key API')
    await closeSelect()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    // Shared quota probe only queries enabled+keyed API accounts.
    await act(async () => {
      await useQuotaStore.getState().loadApiProviders()
      await useQuotaStore.getState().probeApiAccounts()
    })
    expect(host.quotaFetch).toHaveBeenCalledWith('apip-on')
    expect(host.quotaFetch).not.toHaveBeenCalledWith('apip-off')
    expect(host.quotaFetch).not.toHaveBeenCalledWith('apip-nokey')
  })

  it('does not silently save a signed-out first agent from the New bot dialog, and picks a usable agent when one exists', async () => {
    host.snapshot = snapshot([signedOutClaude()])
    setConfigs([CLAUDE_CONFIG])
    const { unmount } = render(
      <CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} initialMode="blank" />
    )
    expect(await screen.findByTestId('create-bot-binding-unavailable')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('create-bot-name'), { target: { value: 'Unsaved Bot' } })
    fireEvent.click(screen.getByTestId('create-bot-submit'))
    await waitFor(() => expect(host.toasts.error).toHaveBeenCalled())
    expect(host.saveBot).not.toHaveBeenCalled()
    unmount()

    // With a usable second config the dialog picks that one, never the first
    // signed-out config, even when the snapshot resolves after the dialog opens.
    useQuotaStore.getState().resetForTests()
    const signedInCodex = account({
      accountKey: 'codex:work',
      accountId: 'work',
      provider: 'codex',
      agentId: 'codex-acp',
      displayName: 'Work'
    })
    host.snapshot = snapshot([signedOutClaude(), signedInCodex])
    setConfigs([CLAUDE_CONFIG, CODEX_CONFIG])
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} initialMode="blank" />)
    expect(await screen.findByTestId('create-bot-name')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('create-bot-name'), { target: { value: 'Saved Bot' } })
    fireEvent.click(screen.getByTestId('create-bot-submit'))
    await waitFor(() => expect(host.saveBot).toHaveBeenCalledTimes(1))
    expect(host.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Saved Bot',
      engineBinding: {
        kind: 'acp',
        agentId: CODEX_CONFIG.id,
        accountId: 'codex:work'
      }
    })
  })

  it('shows an existing invalid Bot binding as unavailable and blocks saving it as a new valid config', async () => {
    host.snapshot = snapshot([signedOutClaude()])
    setConfigs([CLAUDE_CONFIG])
    const bot = botView('dev', {
      kind: 'acp',
      agentId: CLAUDE_CONFIG.id,
      providerId: null,
      model: 'claude-sonnet-4',
      accountId: 'claude:default'
    })
    host.bots = [bot]
    useBotWorkspaceStore.setState({ bots: [bot], loaded: true })
    useShellLayoutStore.setState({
      status: 'ready',
      sidePanelVisible: true,
      sidePanelVisibleByProject: { 'bot:dev': true },
      lastColumnTabByProject: { 'bot:dev': 'settings' },
      botSettingsPageByProject: { 'bot:dev': 'model' }
    })
    useBotSettingsDrillStore.setState({ viewByWorkspace: { 'bot:dev': 'agent' } })

    render(<BotSettingsPanel workspaceId="bot:dev" botSlug="dev" />)
    const notice = await screen.findByTestId('bot-model-binding-unavailable')
    expect(notice).toHaveTextContent(/signed out/i)

    // Return to root then General, edit the name and try to save: an invalid
    // historical binding must not be persisted as a new valid config.
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const nameInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('Dev Bot'))
    fireEvent.change(nameInput, { target: { value: 'Dev Bot Renamed' } })
    const footer = await screen.findByTestId('bot-settings-footer')
    fireEvent.click(within(footer).getByRole('button', { name: '保存更改' }))
    await waitFor(() =>
      expect(host.toasts.error).toHaveBeenCalledWith(
        expect.stringMatching(/不可用/),
        expect.anything()
      )
    )
    expect(host.saveBot).not.toHaveBeenCalled()
    // The Bot manifest/history stays intact.
    expect(useBotWorkspaceStore.getState().bots[0]?.engineBinding).toMatchObject({
      agentId: CLAUDE_CONFIG.id,
      accountId: 'claude:default'
    })
  })

  it('clears the previous modelId and blocks save when SlotEditor switches to an account with no models', async () => {
    const full = apiProvider('apip-full', 'Full API', {
      models: ['qwen-max'],
      defaultModel: 'qwen-max'
    })
    const empty = apiProvider('apip-empty', 'Empty API', {
      models: [],
      defaultModel: null
    })
    host.providers = [full, empty]
    host.snapshot = snapshot([apiAccount(full), apiAccount(empty)])
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 2 个账户')
    )
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')

    // Starts on the first usable account with its default model.
    expect(screen.getByTestId('slot-dialog-model')).toHaveTextContent('qwen-max')
    expect(screen.getByTestId('slot-dialog-save')).toBeEnabled()

    // Switch to the no-model account: the old model must clear immediately
    // and saving a stale/mismatched model must stay blocked.
    const options = await selectOptionsOf('slot-dialog-account')
    expect(options.join(' ')).toContain('Full API')
    expect(options.join(' ')).toContain('Empty API')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Empty API/ }))

    await waitFor(() => expect(screen.queryByText('qwen-max')).not.toBeInTheDocument())
    expect(screen.getByTestId('slot-dialog-model')).toBeDisabled()
    expect(screen.getByTestId('slot-dialog-save')).toBeDisabled()
  })

  it('lists every signed-in Codex account once in the routing-pool slot editor', async () => {
    host.snapshot = snapshot([
      signedInCodex('default', 'Default Codex'),
      signedInCodex('work', 'Work Codex')
    ])
    setConfigs([CODEX_CONFIG])
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 2 个账户')
    )
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const options = await selectOptionsOf('slot-dialog-account')
    expect(options).toHaveLength(2)
    expect(options.join(' ')).toContain('Default Codex')
    expect(options.join(' ')).toContain('Work Codex')
    // The generic stored agent config is not listed beside the real accounts.
    expect(options.some((option) => option.trim() === 'Codex')).toBe(false)
  })

  it('maps a Codex account to the canonical registry config id even before its config is stored', async () => {
    host.snapshot = snapshot([signedInCodex('work', 'Work Codex')])
    setConfigs([])
    useAcpStore.setState({ agentOptionsCache: { [CODEX_CONFIG.id]: CODEX_CATALOG } } as never)
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 1 个账户')
    )
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const options = await selectOptionsOf('slot-dialog-account')
    expect(options.join(' ')).toContain('Work Codex')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Work Codex/ }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByTestId('slot-dialog-model')).toHaveTextContent('GPT-5 Codex')
    fireEvent.click(screen.getByTestId('slot-dialog-save'))
    await waitFor(() => {
      const saved = useModelPoolsStore
        .getState()
        .pools.find((pool) => pool.id === 'pool_main')
        ?.entries.find((slot) => slot.accountId === 'codex:work')
      expect(saved).toMatchObject({
        accountId: 'codex:work',
        agentId: CODEX_CONFIG.id,
        modelId: 'gpt-5-codex'
      })
    })
  })

  it('saves a Codex account slot with canonical key/agent/model/thinking and keeps it after reload', async () => {
    host.snapshot = snapshot([
      signedInCodex('default', 'Default Codex'),
      signedInCodex('work', 'Work Codex')
    ])
    setConfigs([CODEX_CONFIG])
    const view = render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-auto-available-count')).toHaveTextContent('当前可用 2 个账户')
    )
    openNewSlotDialog()
    await screen.findByTestId('slot-editor-dialog')
    const accountOptions = await selectOptionsOf('slot-dialog-account')
    expect(accountOptions.join(' ')).toContain('Work Codex')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Work Codex/ }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    const modelOptions = await selectOptionsOf('slot-dialog-model')
    expect(modelOptions.join(' ')).toContain('GPT-5 Mini')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /GPT-5 Mini/ }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    const thinkingOptions = await selectOptionsOf('slot-dialog-thinking')
    expect(thinkingOptions).toContain('high')
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: 'high' }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    fireEvent.click(screen.getByTestId('slot-dialog-save'))

    await waitFor(() => {
      const saved = useModelPoolsStore
        .getState()
        .pools.find((pool) => pool.id === 'pool_main')
        ?.entries.find((slot) => slot.accountId === 'codex:work')
      expect(saved).toMatchObject({
        accountId: 'codex:work',
        agentId: CODEX_CONFIG.id,
        modelId: 'gpt-5-mini',
        thinkingLevel: 'high'
      })
    })
    view.unmount()

    // Reopen settings from the persisted pool with a cold availability store.
    useQuotaStore.getState().resetForTests()
    render(<ModelPoolsSettings />)
    const row = await screen.findByTestId('pool-slot-row-pool_main-1')
    await waitFor(() => expect(row).toHaveTextContent('Work Codex'))
    expect(row).toHaveTextContent('GPT-5 Mini')
    expect(row).not.toHaveTextContent('codex:work')
  })

  it('renders legacy Codex aliases with the real account name and resumes the canonical cooldown row', async () => {
    host.snapshot = snapshot([signedInCodex('work', 'Work Codex')])
    host.pools = [
      {
        ...basePool,
        entries: [
          {
            id: 'slot_legacy_codex',
            accountId: 'agent:acp-registry:codex-acp',
            agentId: CODEX_CONFIG.id,
            modelId: 'gpt-5-codex',
            enabled: true,
            requireConfirm: false
          }
        ]
      }
    ]
    host.cooldowns = [
      {
        accountKey: 'codex:work',
        status: 'cooldown',
        reason: '429',
        untilTs: Date.now() + 60_000,
        updatedAt: Date.now()
      }
    ]
    setConfigs([CODEX_CONFIG])
    render(<ModelPoolsSettings />)
    const row = await screen.findByTestId('pool-slot-row-pool_main-0')
    await waitFor(() => expect(row).toHaveTextContent('Work Codex'))
    expect(row).toHaveTextContent('GPT-5 Codex')
    expect(row).not.toHaveTextContent('agent:acp-registry:codex-acp')
    expect(screen.getByTestId('cooldown-row-codex:work')).toHaveTextContent('Work Codex')

    fireEvent.click(screen.getByTestId('pool-slot-resume-pool_main-0'))
    await waitFor(() => expect(host.resumePoolCooldown).toHaveBeenCalledWith('codex:work'))
  })

  it('keeps a saved slot visible and non-crashing after its Codex account is removed', async () => {
    host.snapshot = snapshot([signedInCodex('work', 'Work Codex')])
    host.pools = [
      {
        ...basePool,
        entries: [
          {
            id: 'slot_removed_codex',
            accountId: 'codex:work',
            agentId: CODEX_CONFIG.id,
            modelId: 'gpt-5-codex',
            enabled: true,
            requireConfirm: false
          }
        ]
      }
    ]
    setConfigs([CODEX_CONFIG])
    render(<ModelPoolsSettings />)
    await waitFor(() =>
      expect(screen.getByTestId('pool-slot-row-pool_main-0')).toHaveTextContent('Work Codex')
    )

    host.snapshot = snapshot([])
    await reloadAvailability()
    await waitFor(() =>
      expect(screen.getByTestId('pool-slot-row-pool_main-0')).toHaveTextContent('不可用')
    )
    expect(screen.getByTestId('pool-slot-row-pool_main-0')).toBeInTheDocument()

    fireEvent.pointerDown(screen.getByRole('button', { name: '槽位 1 操作' }), {
      button: 0,
      ctrlKey: false
    })
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑槽位' }))
    await screen.findByTestId('slot-editor-dialog')
    expect(screen.getByTestId('slot-dialog-account-unavailable')).toBeInTheDocument()
    expect(screen.getByTestId('slot-dialog-save')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(host.pools[0]?.entries[0]).toMatchObject({
      accountId: 'codex:work',
      modelId: 'gpt-5-codex'
    })
  })
})
