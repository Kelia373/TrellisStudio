/**
 * Item #259 front-end multi-component integration:
 * - custom API accounts bound to OpenCode (MiniMaxBot, 百炼Plan) are listed and
 *   searchable while Command Code and OpenCode coexist, whichever agent the
 *   chat currently runs;
 * - the OpenCode tab never falls back to its raw cached built-in catalog when
 *   the user enabled API account models;
 * - a failed agent switch keeps the API account model list intact.
 *
 * Real stores and real selector components are mounted; only host IPC/network
 * boundaries are scripted.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const opencodeConfig = {
    id: 'acp-registry:opencode',
    configId: 'acp-registry:opencode',
    templateId: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    env: {},
    allowTerminal: false
  }
  const commandCodeConfig = {
    id: 'acp-registry:command-code-acp',
    configId: 'acp-registry:command-code-acp',
    templateId: 'command-code-acp',
    name: 'Command Code',
    command: 'cmdc',
    args: ['acp'],
    env: {},
    allowTerminal: false
  }
  return {
    opencodeConfig,
    commandCodeConfig,
    providers: [] as Array<Record<string, unknown>>,
    availability: {
      generatedAt: 1,
      accounts: [] as Array<Record<string, unknown>>,
      currentAccounts: {}
    },
    rejectNewSession: false,
    newSessionModel: 'minimaxbot/MiniMax-M2',
    calls: [] as string[],
    persistenceRead: vi.fn(async () => ({ success: false, data: null })),
    log: vi.fn(async () => undefined),
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
    catalog: {
      host: {
        os: 'windows',
        arch: 'x86_64',
        runtimes: {
          npx: true,
          uvx: true,
          node: true,
          bun: true,
          python3: true,
          npm: true,
          nodeMajor: 22
        }
      },
      agents: [
        {
          id: 'opencode',
          name: 'OpenCode',
          version: '1.0.0',
          description: 'OpenCode ACP',
          source: 'bundled',
          distribution: {},
          status: 'ready',
          platformTargets: [],
          installed: { command: 'opencode', args: ['acp'] }
        },
        {
          id: 'command-code-acp',
          name: 'Command Code',
          version: '1.0.0',
          description: 'Command Code ACP',
          source: 'bundled',
          distribution: {},
          status: 'ready',
          platformTargets: [],
          installed: { command: 'cmdc', args: ['acp'] }
        }
      ]
    }
  }
})

function hostInvoke(command: string): unknown {
  h.calls.push(command)
  switch (command) {
    case 'account_availability_snapshot':
      return h.availability
    case 'api_providers_list':
      return h.providers
    case 'acp_spawn_agent':
      return {
        agentId: 'spawned-live',
        capabilities: { loadSession: false, sessionCapabilities: {}, promptCapabilities: {} },
        authMethods: []
      }
    case 'acp_new_session': {
      if (h.rejectNewSession) throw new Error('agent opencode is not configured')
      const openCodeModels = h.newSessionModel.startsWith('command-code/')
        ? [{ value: 'command-code/auto', name: 'Command Auto', description: null }]
        : [
            { value: 'minimaxbot/MiniMax-M2', name: 'MiniMax-M2', description: 'MiniMaxBot' },
            { value: 'bailian/qwen-max', name: 'qwen-max', description: '百炼Plan' }
          ]
      return {
        sessionId: 'sess-new',
        agentId: 'spawned-live',
        modes: null,
        models: null,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: h.newSessionModel,
            options: openCodeModels
          }
        ]
      }
    }
    case 'acp_promote_session':
    case 'acp_record_agent_switch':
    case 'acp_set_config_option':
    case 'acp_set_model':
    case 'acp_set_mode':
    case 'acp_set_session_full_access':
    case 'acp_close_session':
    case 'acp_kill_agent':
    case 'acp_dispose_ephemeral_session':
      return null
    default:
      return null
  }
}

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => hostInvoke(command))
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@/lib/tauri-runtime', async (actual) => ({
  ...(await actual<typeof import('@/lib/tauri-runtime')>()),
  isTauriContext: () => true
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: h.log }))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('@/lib/api-providers', async (actual) => ({
  ...(await actual<typeof import('@/lib/api-providers')>()),
  listApiProviders: async () => ({ ok: true, data: h.providers })
}))
vi.mock('@/lib/api', async (actual) => {
  const real = await actual<typeof import('@/lib/api')>()
  return {
    ...real,
    acpCatalogApi: {
      ...real.acpCatalogApi,
      listCatalog: vi.fn(async () => ({ success: true, data: h.catalog }))
    },
    persistenceApi: {
      read: h.persistenceRead,
      write: vi.fn(async () => ({ success: true, data: undefined })),
      writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
      flushPendingWrites: vi.fn(async () => ({ success: true, data: undefined })),
      delete: vi.fn(async () => ({ success: true, data: undefined }))
    },
    filesystemApi: {
      ...real.filesystemApi,
      grantFsScope: vi.fn(async () => ({ success: true, data: { granted: [], failed: [] } }))
    },
    clipboardApi: { writeText: vi.fn(async () => undefined) }
  }
})

import { AgentModelSelector } from '@/components/chat/agent-model-selector/AgentModelSelector'
import { resetPersistedCatalogsForTests } from '@/components/chat/agent-model-selector/use-model-catalog'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ApiProviderView } from '@/lib/api-providers'
import { mockAcpSession, mockSessionIndexEntry } from '@/lib/test-utils/acp'
import { useAcpStore } from '@/stores/acp-store'
import { useQuotaStore } from '@/stores/quota-store'

const OPENCODE_BUILTIN_MODEL = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'opencode/big-pickle',
  options: [
    { value: 'opencode/big-pickle', name: 'Big Pickle' },
    { value: 'opencode/gpt-5', name: 'GPT-5' }
  ]
} as const

const COMMAND_CODE_MODEL = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'command-code/auto',
  options: [{ value: 'command-code/auto', name: 'Command Auto' }]
} as const

const MINIMAX_BOT: ApiProviderView = {
  id: 'minimaxbot',
  name: 'MiniMaxBot',
  kind: 'openai-compatible',
  baseUrl: 'https://api.minimax.example/v1',
  models: ['MiniMax-M2'],
  defaultModel: 'MiniMax-M2',
  enabled: true,
  hasApiKey: true,
  agentId: 'opencode',
  effectiveAgentId: 'opencode',
  compatibleAgentIds: ['opencode']
}

const BAILIAN_PLAN: ApiProviderView = {
  id: 'bailian',
  name: '百炼Plan',
  kind: 'openai-compatible',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  models: ['qwen-max', 'qwen-plus'],
  defaultModel: 'qwen-max',
  enabled: true,
  hasApiKey: true,
  agentId: 'opencode',
  effectiveAgentId: 'opencode',
  compatibleAgentIds: ['opencode']
}

function seedAccounts(): void {
  h.providers = [MINIMAX_BOT, BAILIAN_PLAN] as never
  h.availability = {
    generatedAt: 1,
    currentAccounts: {},
    accounts: [
      {
        accountKey: 'provider:minimaxbot',
        accountId: 'minimaxbot',
        provider: 'api',
        agentId: 'opencode',
        displayName: 'MiniMaxBot',
        status: 'signed_in',
        isDefault: false,
        canCreateSession: true,
        canRoute: true,
        models: ['MiniMax-M2'],
        legacyAccountKeys: []
      },
      {
        accountKey: 'provider:bailian',
        accountId: 'bailian',
        provider: 'api',
        agentId: 'opencode',
        displayName: '百炼Plan',
        status: 'signed_in',
        isDefault: false,
        canCreateSession: true,
        canRoute: true,
        models: ['qwen-max', 'qwen-plus'],
        legacyAccountKeys: []
      },
      {
        accountKey: 'commandcode:work',
        accountId: 'work',
        provider: 'commandcode',
        agentId: 'command-code-acp',
        displayName: 'Command Code',
        status: 'signed_in',
        isDefault: true,
        canCreateSession: true,
        canRoute: true,
        models: [],
        legacyAccountKeys: []
      }
    ]
  }
}

function seedStores(current: 'command-code' | 'opencode'): void {
  const openCodeCache = {
    models: null,
    configOptions: [OPENCODE_BUILTIN_MODEL],
    modes: null,
    updatedAt: 1
  }
  const commandCodeCache = {
    models: null,
    configOptions: [COMMAND_CODE_MODEL],
    modes: null,
    updatedAt: 1
  }
  const currentConfig = current === 'opencode' ? h.opencodeConfig : h.commandCodeConfig
  const currentModel = current === 'opencode' ? OPENCODE_BUILTIN_MODEL : COMMAND_CODE_MODEL
  useAcpStore.setState({
    agentConfigs: [h.opencodeConfig, h.commandCodeConfig] as never,
    agentOptionsCache: {
      [h.opencodeConfig.id]: openCodeCache,
      [h.commandCodeConfig.id]: commandCodeCache
    } as never,
    agents: {},
    agentStatus: {},
    configToLiveAgent: {},
    preparedSessions: {},
    preparingChatKeys: {},
    prepareChatErrors: {},
    sessionIndex: [
      mockSessionIndexEntry({
        id: 's-current',
        title: 'Current chat',
        agentConfigId: currentConfig.id,
        projectId: 'p1',
        cwd: '/work',
        status: 'active',
        lastActivityAt: 10
      })
    ],
    sessions: {
      's-current': mockAcpSession({
        id: 's-current',
        agentId: 'live-current',
        launchConfigId: currentConfig.id,
        projectId: 'p1',
        cwd: '/work',
        configOptions: [currentModel] as never
      })
    } as never,
    messages: {
      's-current': [{ id: 'm1', role: 'user', blocks: [{ type: 'text', text: 'hi' }] }]
    } as never,
    promptQueues: {},
    pendingPermissions: {},
    pendingQuestions: {},
    pendingElicitations: {},
    launchingSessionIds: {},
    pendingSignIn: {},
    switching: undefined
  } as never)
}

const renderWithProviders = (ui: React.ReactElement): ReturnType<typeof render> =>
  render(<TooltipProvider>{ui}</TooltipProvider>)

function renderSelector(
  options: { current?: 'command-code' | 'opencode'; onSetModel?: (modelId: string) => void } = {}
): { onSetModel: ReturnType<typeof vi.fn> } {
  const current = options.current ?? 'command-code'
  const onSetModel = vi.fn(options.onSetModel ?? (() => {}))
  renderWithProviders(
    <AgentModelSelector
      sessionId="s-current"
      disabled={false}
      busy={false}
      modelOption={(current === 'opencode' ? OPENCODE_BUILTIN_MODEL : COMMAND_CODE_MODEL) as never}
      modelSource="config"
      thoughtLevel={null}
      fastMode={null}
      agentTemplateId={current === 'opencode' ? 'opencode' : 'command-code-acp'}
      agentIcon={null}
      genericOptions={[]}
      onSetConfig={vi.fn()}
      onSetModel={onSetModel}
    />
  )
  return { onSetModel }
}

async function openSelector(): Promise<HTMLElement> {
  await waitFor(() => expect(useQuotaStore.getState().availability.loaded).toBe(true))
  await waitFor(() => expect(useQuotaStore.getState().api.providers.length).toBeGreaterThan(0))
  const trigger = await screen.findByTestId('agent-model-selector-trigger')
  await act(async () => {})
  fireEvent.click(trigger)
  const panel = await screen.findByTestId('agent-model-selector-panel')
  await waitFor(() => expect(within(panel).getAllByRole('tab').length).toBeGreaterThanOrEqual(2))
  return panel
}

function rowNames(panel: HTMLElement): string[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-selector-row]'))
    .map((row) => row.getAttribute('aria-label') ?? row.textContent?.trim() ?? '')
    .filter(Boolean)
}

function searchField(panel: HTMLElement): HTMLElement {
  return within(panel).getByLabelText('Search models and agents')
}

async function searchFor(panel: HTMLElement, query: string): Promise<void> {
  fireEvent.change(searchField(panel), { target: { value: query } })
  await act(async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  h.calls = []
  h.rejectNewSession = false
  h.newSessionModel = 'minimaxbot/MiniMax-M2'
  h.persistenceRead.mockResolvedValue({ success: false, data: null })
  seedAccounts()
  useQuotaStore.getState().resetForTests()
  resetPersistedCatalogsForTests()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe('Item #259 OpenCode registry install: API account models in the selector', () => {
  it('searches and lists MiniMaxBot and 百炼Plan models from the OpenCode tab while the chat runs Command Code', async () => {
    seedStores('command-code')
    renderSelector({ current: 'command-code' })
    const panel = await openSelector()

    // Search finds both custom API accounts' models, attributed to OpenCode,
    // not the raw OpenCode built-in catalog cached on the agent.
    await searchFor(panel, 'qwen')
    const qwenMax = await within(panel).findByRole('button', { name: /qwen-max/ })
    expect(qwenMax).toHaveAccessibleName(/OpenCode/)
    expect(await within(panel).findByRole('button', { name: /qwen-plus/ })).toBeInTheDocument()
    expect(within(panel).queryByText(/Big Pickle|GPT-5/)).toBeNull()
    fireEvent.focus(qwenMax)
    expect((await screen.findByRole('tooltip')).parentElement?.textContent).toContain('百炼Plan')
    fireEvent.blur(qwenMax)

    await searchFor(panel, 'MiniMax')
    const miniMax = await within(panel).findByRole('button', { name: /MiniMax-M2/ })
    expect(miniMax).toHaveAccessibleName(/OpenCode/)
    expect(within(panel).queryByText(/Big Pickle|GPT-5/)).toBeNull()

    // The row tooltip names the owning API account.
    fireEvent.focus(miniMax)
    const tip = await screen.findByRole('tooltip')
    expect(tip.parentElement?.textContent).toContain('MiniMaxBot')
    fireEvent.blur(miniMax)

    // Picking the account model arms the switch on OpenCode's registry config
    // id (never the bare `opencode` body id) with the prefixed model, and the
    // staged switch completes on the scripted host boundary.
    fireEvent.click(miniMax)
    await waitFor(() =>
      expect(useAcpStore.getState().sessions['s-current']?.switching?.toConfigId).toBe(
        h.opencodeConfig.id
      )
    )
    await waitFor(() =>
      expect(useAcpStore.getState().sessions['s-current']?.switching?.pendingOptions?.modelId).toBe(
        'minimaxbot/MiniMax-M2'
      )
    )
    let switchedTo: string | null = null
    await act(async () => {
      switchedTo = await useAcpStore
        .getState()
        .switchAgent('s-current', h.opencodeConfig.id, { pendingText: '' })
    })
    expect(switchedTo).toBe('sess-new')
    expect(useAcpStore.getState().sessions['sess-new']).toBeTruthy()
    expect(useAcpStore.getState().sessions['s-current']?.lastError ?? null).toBeNull()
    expect(useAcpStore.getState().sessions['s-current']?.switching ?? null).toBeNull()

    // Opening the OpenCode tab lists only the enabled provider models with
    // their owning account name, never the unchecked built-in cache.
    await searchFor(panel, '')
    fireEvent.click(within(panel).getByRole('tab', { name: 'OpenCode' }))
    await waitFor(() => {
      const names = rowNames(panel)
      expect(names.some((name) => /MiniMax-M2/.test(name))).toBe(true)
      expect(names.some((name) => /qwen-max/.test(name))).toBe(true)
      expect(names.some((name) => /qwen-plus/.test(name))).toBe(true)
    })
    expect(rowNames(panel).some((name) => /Big Pickle|GPT-5/.test(name))).toBe(false)

    const qwenRow = within(panel).getByRole('button', { name: /qwen-max/ })
    fireEvent.focus(qwenRow)
    const qwenTip = await screen.findByRole('tooltip')
    expect(qwenTip.parentElement?.textContent).toContain('百炼Plan')
  })

  it('keeps API account models when OpenCode is the current agent, and searches both accounts', async () => {
    seedStores('opencode')
    renderSelector({ current: 'opencode' })
    const panel = await openSelector()

    await waitFor(() => {
      const names = rowNames(panel)
      expect(names.some((name) => /MiniMax-M2/.test(name))).toBe(true)
      expect(names.some((name) => /qwen-max/.test(name))).toBe(true)
    })
    expect(rowNames(panel).some((name) => /Big Pickle|GPT-5/.test(name))).toBe(false)
    expect(within(panel).queryByText(/Big Pickle|GPT-5/)).toBeNull()

    await searchFor(panel, 'qwen')
    expect(await within(panel).findByRole('button', { name: /qwen-max/ })).toBeInTheDocument()
    await searchFor(panel, 'minimax')
    expect(await within(panel).findByRole('button', { name: /MiniMax-M2/ })).toBeInTheDocument()
  })

  it('keeps the API account model list after a failed agent switch', async () => {
    seedStores('opencode')
    renderSelector({ current: 'opencode' })
    const panel = await openSelector()
    await waitFor(() => expect(rowNames(panel).some((name) => /MiniMax-M2/.test(name))).toBe(true))

    // Arm a switch to Command Code from its model row, then fail the session
    // creation at the host boundary; the rollback must not drop API models.
    h.newSessionModel = 'command-code/auto'
    await searchFor(panel, 'Command Auto')
    const commandRow = await within(panel).findByRole('button', { name: /Command Auto/ })
    fireEvent.click(commandRow)
    await waitFor(() =>
      expect(useAcpStore.getState().sessions['s-current']?.switching?.toConfigId).toBe(
        h.commandCodeConfig.id
      )
    )
    fireEvent.change(searchField(panel), { target: { value: '' } })

    h.rejectNewSession = true
    await act(async () => {
      await useAcpStore.getState().switchAgent('s-current', h.commandCodeConfig.id, {
        pendingText: 'next'
      })
    })
    await waitFor(() =>
      expect(useAcpStore.getState().sessions['s-current']?.lastError).toContain(
        'Could not switch agent:'
      )
    )
    expect(useAcpStore.getState().sessions['s-current']?.switching ?? null).toBeNull()

    // Reopen the selector on the surviving chat: both API accounts remain.
    await searchFor(panel, 'MiniMax')
    expect(await within(panel).findByRole('button', { name: /MiniMax-M2/ })).toBeInTheDocument()
    await searchFor(panel, 'qwen')
    expect(await within(panel).findByRole('button', { name: /qwen-max/ })).toBeInTheDocument()
    expect(await within(panel).findByRole('button', { name: /qwen-plus/ })).toBeInTheDocument()
  })
})
