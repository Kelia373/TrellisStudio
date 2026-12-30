/**
 * Item #240 front-end multi-component integration:
 * - Bot settings / Bot main session / project session share one selector
 *   skeleton and the same catalog, thinking, search, empty and Esc behavior;
 * - a Bot session on a derived OpenCode config highlights OpenCode and lists
 *   only the API-provider models the user enabled;
 * - project sidebar, Bot sidebar and Bot Chats panel project identical live
 *   status badges from one shared signal pipeline.
 *
 * Real stores and real components are mounted; only host IPC/network facades
 * are scripted as external boundaries.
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
  const claudeConfig = {
    id: 'acp-registry:claude-acp',
    configId: 'acp-registry:claude-acp',
    templateId: 'claude-acp',
    name: 'Claude Agent',
    command: 'claude',
    args: ['acp'],
    env: {},
    allowTerminal: false
  }
  return {
    opencodeConfig,
    claudeConfig,
    providers: [] as Array<Record<string, unknown>>,
    availability: {
      generatedAt: 1,
      accounts: [] as Array<Record<string, unknown>>,
      currentAccounts: {}
    },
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
          id: 'claude-acp',
          name: 'Claude Agent',
          version: '1.0.0',
          description: 'Claude ACP',
          source: 'bundled',
          distribution: {},
          status: 'ready',
          platformTargets: [],
          installed: { command: 'claude', args: ['acp'] }
        }
      ]
    }
  }
})

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === 'account_availability_snapshot') return h.availability
    if (command === 'api_providers_list') return h.providers
    return undefined
  })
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

import { BotChatsPanel } from '@/components/bots/BotChatsPanel'
import { BotModelPicker } from '@/components/bots/BotModelPicker'
import { AgentModelSelector } from '@/components/chat/agent-model-selector/AgentModelSelector'
import { RailProjectChats } from '@/components/shell/rail/RailProjectChats'
import { BotTreeItem } from '@/components/sidebar/bots/BotTreeItem'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ApiProviderView } from '@/lib/api-providers'
import type { BotView } from '@/lib/bots-api'
import { mockAcpSession, mockSessionIndexEntry } from '@/lib/test-utils/acp'
import { resetChatActivity, seedChatActivity } from '@/lib/test-utils/chat-activity'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useChatActivityStore } from '@/stores/chat-activity-store'
import { useQuotaStore } from '@/stores/quota-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import type { Project } from '@/types/project'

const OPENCODE_MODEL = {
  id: 'model',
  name: 'Model',
  category: 'model',
  type: 'select',
  currentValue: 'bailian/qwen-max',
  options: [
    { value: 'bailian/qwen-max', name: 'Qwen Max', description: 'Bailian' },
    { value: 'bailian/qwen-plus', name: 'Qwen Plus', description: 'Bailian' },
    { value: 'minimax/MiniMax-M2', name: 'MiniMax M2', description: 'MiniMax' }
  ]
} as const

const THOUGHT_OPTION = {
  id: 'thought_level',
  name: 'Effort',
  category: 'thought_level',
  type: 'select',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' }
  ]
} as const

function provider(): ApiProviderView {
  return {
    id: 'bailian',
    name: 'Bailian',
    kind: 'openai-compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-max'],
    defaultModel: 'qwen-max',
    enabled: true,
    hasApiKey: true,
    agentId: 'opencode',
    effectiveAgentId: 'opencode',
    compatibleAgentIds: ['opencode']
  }
}

function seedAccounts(): void {
  h.providers = [provider()]
  h.availability = {
    generatedAt: 1,
    currentAccounts: {},
    accounts: [
      {
        accountKey: 'provider:bailian',
        accountId: 'bailian',
        provider: 'api',
        agentId: 'opencode',
        displayName: 'Bailian',
        status: 'signed_in',
        isDefault: false,
        canCreateSession: true,
        canRoute: true,
        models: ['qwen-max'],
        legacyAccountKeys: []
      },
      {
        accountKey: 'claude:default',
        accountId: 'default',
        provider: 'claude',
        agentId: 'claude-acp',
        displayName: 'Claude',
        status: 'signed_in',
        isDefault: true,
        canCreateSession: true,
        canRoute: true,
        models: [],
        legacyAccountKeys: ['agent:acp-registry:claude-acp']
      }
    ]
  }
}

function seedSelectorStores(): void {
  const cache = {
    models: null,
    configOptions: [OPENCODE_MODEL, THOUGHT_OPTION],
    modes: null,
    updatedAt: 1
  }
  useAcpStore.setState({
    agentConfigs: [h.opencodeConfig, h.claudeConfig] as never,
    agentOptionsCache: { [h.opencodeConfig.id]: cache } as never,
    agents: {},
    agentStatus: {},
    configToLiveAgent: {},
    sessionIndex: [
      mockSessionIndexEntry({
        id: 'bot-main',
        title: 'Bot main',
        agentConfigId: h.opencodeConfig.id,
        botSlug: 'dev',
        projectId: '',
        cwd: '/bot',
        status: 'active',
        lastActivityAt: 10
      }),
      mockSessionIndexEntry({
        id: 'proj-chat',
        title: 'Project chat',
        agentConfigId: h.opencodeConfig.id,
        projectId: 'p1',
        cwd: '/work',
        status: 'active',
        lastActivityAt: 9
      }),
      mockSessionIndexEntry({
        id: 'bot-derived',
        title: 'Derived OpenCode chat',
        agentConfigId: `${h.opencodeConfig.id}::bot:dev`,
        botSlug: 'dev',
        projectId: '',
        cwd: '/bot',
        status: 'active',
        lastActivityAt: 8
      })
    ],
    sessions: {
      'bot-main': mockAcpSession({
        id: 'bot-main',
        agentId: 'live-bot',
        launchConfigId: h.opencodeConfig.id,
        botSlug: 'dev',
        projectId: '',
        cwd: '/bot',
        configOptions: [OPENCODE_MODEL, THOUGHT_OPTION] as never
      }),
      'proj-chat': mockAcpSession({
        id: 'proj-chat',
        agentId: 'live-proj',
        launchConfigId: h.opencodeConfig.id,
        projectId: 'p1',
        cwd: '/work',
        configOptions: [OPENCODE_MODEL, THOUGHT_OPTION] as never
      }),
      'bot-derived': mockAcpSession({
        id: 'bot-derived',
        agentId: 'live-derived',
        launchConfigId: `${h.opencodeConfig.id}::bot:dev`,
        botSlug: 'dev',
        projectId: '',
        cwd: '/bot',
        configOptions: [OPENCODE_MODEL, THOUGHT_OPTION] as never
      })
    } as never,
    messages: {
      'bot-main': [{ id: 'm1', role: 'user', blocks: [{ type: 'text', text: 'hi' }] }],
      'proj-chat': [{ id: 'm1', role: 'user', blocks: [{ type: 'text', text: 'hi' }] }],
      'bot-derived': [{ id: 'm1', role: 'user', blocks: [{ type: 'text', text: 'hi' }] }]
    } as never,
    promptQueues: {},
    pendingPermissions: {},
    pendingQuestions: {},
    launchingSessionIds: {},
    pendingSignIn: {},
    preparedSessions: {},
    preparingChatKeys: {},
    prepareChatErrors: {}
  } as never)
}

const renderWithProviders = (ui: React.ReactElement): ReturnType<typeof render> =>
  render(<TooltipProvider>{ui}</TooltipProvider>)

beforeEach(() => {
  vi.clearAllMocks()
  h.persistenceRead.mockResolvedValue({ success: false, data: null })
  seedAccounts()
  useQuotaStore.getState().resetForTests()
  seedSelectorStores()
  resetChatActivity()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({ status: 'ready' })
  useWorkspaceStore.setState({
    activeProjectId: 'p1',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1'
  } as never)
})

afterEach(() => {
  cleanup()
})

async function openSelector(): Promise<HTMLElement> {
  await waitFor(() => expect(useQuotaStore.getState().availability.loaded).toBe(true))
  await screen.findByTestId('agent-model-selector-trigger')
  await act(async () => {})
  fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
  const panel = await screen.findByTestId('agent-model-selector-panel')
  await waitFor(() => expect(within(panel).getAllByRole('tab').length).toBeGreaterThanOrEqual(2))
  return panel
}

function modelRowNames(panel: HTMLElement): string[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[data-selector-row]'))
    .map((row) => row.getAttribute('aria-label') ?? row.textContent?.trim() ?? '')
    .filter(Boolean)
}

describe('Item #240 unified selector across Bot settings, Bot main session and project chat', () => {
  it('renders identical agents, models, thinking, empty/search and Esc behavior with no Speed/collaboration/context clutter', async () => {
    const outputs: Array<Record<string, unknown>> = []
    const entries: Array<() => React.ReactElement> = [
      () => (
        <BotModelPicker
          value={{
            kind: 'acp',
            agentId: h.opencodeConfig.id,
            providerId: null,
            model: 'bailian/qwen-max'
          }}
          keepInactiveSelection={false}
          onChange={() => {}}
        />
      ),
      () => (
        <AgentModelSelector
          sessionId="bot-main"
          disabled={false}
          busy={false}
          modelOption={OPENCODE_MODEL as never}
          modelSource="config"
          thoughtLevel={THOUGHT_OPTION as never}
          fastMode={null}
          agentTemplateId="opencode"
          agentIcon={null}
          genericOptions={[]}
          onSetConfig={vi.fn()}
          onSetModel={vi.fn()}
        />
      ),
      () => (
        <AgentModelSelector
          sessionId="proj-chat"
          disabled={false}
          busy={false}
          modelOption={OPENCODE_MODEL as never}
          modelSource="config"
          thoughtLevel={THOUGHT_OPTION as never}
          fastMode={null}
          agentTemplateId="opencode"
          agentIcon={null}
          genericOptions={[]}
          onSetConfig={vi.fn()}
          onSetModel={vi.fn()}
        />
      )
    ]

    for (const makeEntry of entries) {
      useQuotaStore.getState().resetForTests()
      seedAccounts()
      seedSelectorStores()
      await act(async () => {
        await useQuotaStore.getState().reloadAccountAvailability()
        await useQuotaStore.getState().loadApiProviders()
      })
      renderWithProviders(makeEntry())
      const panel = await openSelector()
      const agents = within(panel)
        .getAllByRole('tab')
        .map((tab) => tab.getAttribute('aria-label') ?? tab.textContent?.trim())
      const models = modelRowNames(panel)

      // Open the shared Thinking edit flyout.
      fireEvent.click(within(panel).getByTestId('selector-edit'))
      const flyout = await screen.findByTestId('selector-edit-flyout')
      const thinking = within(flyout)
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent)
      const thinkingChecked = within(flyout)
        .getAllByRole('menuitemradio')
        .find((item) => item.getAttribute('aria-checked') === 'true')?.textContent
      fireEvent.keyDown(flyout, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('selector-edit-flyout')).toBeNull())

      // No Speed / collaboration / context-summary row or English hint remains.
      const text = panel.textContent ?? ''
      expect(text).not.toMatch(/Speed|协作模式|上下文|Context window|Choose a model to set/)
      expect(within(panel).queryByText(/Fast mode/)).toBeNull()

      // Search + empty state.
      const search = within(panel).getByLabelText('Search models and agents')
      fireEvent.change(search, { target: { value: 'no-such-model-xyz' } })
      expect(within(panel).getByText('No models or agents match.')).toBeInTheDocument()

      // Escape clears the query first, then closes the panel.
      fireEvent.change(search, { target: { value: 'qwen' } })
      expect(within(panel).getByRole('button', { name: 'Qwen Max' })).toBeInTheDocument()
      fireEvent.keyDown(search, { key: 'Escape' })
      await waitFor(() => expect(search).toHaveValue(''))
      expect(screen.getByTestId('agent-model-selector-panel')).toBeInTheDocument()
      fireEvent.keyDown(search, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('agent-model-selector-panel')).toBeNull())

      outputs.push({ agents, models, thinking, thinkingChecked })
      cleanup()
    }

    expect(outputs[0]).toEqual(outputs[1])
    expect(outputs[1]).toEqual(outputs[2])
    expect(outputs[0]).toMatchObject({
      agents: ['Claude Agent', 'OpenCode'],
      models: ['Qwen Max'],
      thinking: ['Low', 'High'],
      thinkingChecked: 'High'
    })
  })

  it('highlights OpenCode and lists only enabled provider models for a derived OpenCode Bot session', async () => {
    useAcpStore.setState((state) => ({
      configToLiveAgent: {
        ...state.configToLiveAgent,
        [`${h.opencodeConfig.id}::bot:dev\u0000/bot\u0000`]: 'live-derived'
      }
    }))
    renderWithProviders(
      <AgentModelSelector
        sessionId="bot-derived"
        disabled={false}
        busy={false}
        modelOption={OPENCODE_MODEL as never}
        modelSource="config"
        thoughtLevel={THOUGHT_OPTION as never}
        fastMode={null}
        agentTemplateId="opencode"
        agentIcon={null}
        genericOptions={[]}
        onSetConfig={vi.fn()}
        onSetModel={vi.fn()}
      />
    )
    const panel = await openSelector()
    expect(within(panel).getByRole('tab', { name: 'OpenCode' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(modelRowNames(panel)).toEqual(['Qwen Max'])
    expect(within(panel).queryByText(/Qwen Plus|MiniMax/)).toBeNull()
  })
})

const BOT: BotView = {
  slug: 'dev',
  name: 'Dev Bot',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: 'acp-registry:opencode', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/dev'
}

const PROJECT = {
  id: 'p1',
  name: 'Alpha',
  path: '/work',
  color: 'blue',
  isGitRepo: false
} as Project

function seedStatusStores(): void {
  const entry = mockSessionIndexEntry({
    id: 'status-chat',
    title: 'Status Chat',
    botSlug: 'dev',
    projectId: 'p1',
    cwd: '/work',
    status: 'active',
    lastActivityAt: 1_000
  })
  useAcpStore.setState({
    agentConfigs: [h.opencodeConfig] as never,
    sessionIndex: [entry],
    sessions: {
      'status-chat': mockAcpSession({
        id: 'status-chat',
        agentId: 'live-status',
        botSlug: 'dev',
        projectId: 'p1',
        cwd: '/work',
        status: 'active'
      })
    } as never,
    agentStatus: {},
    configToLiveAgent: {}
  } as never)
  useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, busySlug: null, busyKind: null })
  useChatActivityStore.setState({ sessions: {}, viewing: [] })
}

function setStatus(status: 'running' | 'needs-you' | 'unread' | 'error' | 'closed'): void {
  seedStatusStores()
  const session = useAcpStore.getState().sessions['status-chat']!
  if (status === 'error' || status === 'closed') {
    useAcpStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        'status-chat': { ...state.sessions['status-chat']!, status }
      },
      sessionIndex: state.sessionIndex.map((entry) =>
        entry.id === 'status-chat' ? { ...entry, status } : entry
      )
    }))
    seedChatActivity({ 'status-chat': {} })
    return
  }
  void session
  if (status === 'running') {
    useAcpStore.setState((state) => ({
      sessions: {
        ...state.sessions,
        'status-chat': {
          ...state.sessions['status-chat']!,
          activeTurn: true,
          openTurnId: 'turn-1'
        }
      }
    }))
    seedChatActivity({ 'status-chat': { busy: true } })
  }
  if (status === 'needs-you') {
    seedChatActivity({ 'status-chat': { needsYou: true, projectId: 'p1' } })
  }
  if (status === 'unread') seedChatActivity({ 'status-chat': { unread: true } }, [])
}

describe('Item #240 unified live status badges', () => {
  const expectedMark: Record<string, string | null> = {
    running: 'running',
    'needs-you': 'needs_attention',
    unread: 'done',
    error: 'failed',
    closed: 'queued'
  }

  it('shows the same running / needs-you / unread / error / closed state in project sidebar, Bot sidebar and Bot Chats panel', async () => {
    seedStatusStores()
    renderWithProviders(
      <div>
        <div data-testid="project-side">
          <RailProjectChats project={PROJECT} isOpenProject={true} />
        </div>
        <div data-testid="bot-side">
          <BotTreeItem
            bot={BOT}
            chats={{
              home: null,
              chats: [
                {
                  id: 'status-chat',
                  title: 'Status Chat',
                  botSlug: 'dev',
                  lastActivityAt: 1_000
                }
              ]
            }}
            expanded
            active
            busy={false}
            paused={false}
            openChatId={null}
            onToggle={vi.fn()}
            onSelectBot={vi.fn()}
            onRestartMainChat={vi.fn()}
            onNewChat={vi.fn()}
            onToggleEnabled={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenFolder={vi.fn()}
            onCopyPath={vi.fn()}
            onRequestDelete={vi.fn()}
            onOpenChat={vi.fn()}
            onDeleteChat={vi.fn()}
            onStartHome={vi.fn()}
          />
        </div>
        <div data-testid="bot-panel">
          <BotChatsPanel botSlug="dev" />
        </div>
      </div>
    )

    for (const status of ['running', 'needs-you', 'unread', 'error', 'closed'] as const) {
      act(() => setStatus(status))
      await waitFor(() => {
        const projectRow = within(screen.getByTestId('project-side')).getByRole('button', {
          name: /^Status Chat/
        })
        const botRow = within(screen.getByTestId('bot-side')).getByRole('button', {
          name: 'Status Chat'
        })
        const panelRow = within(screen.getByTestId('bot-panel')).getByRole('button', {
          name: 'Status Chat'
        })
        for (const row of [projectRow, botRow, panelRow]) {
          const host =
            row.closest('[data-live-state]') ?? row.querySelector('[data-live-state]') ?? row
          expect(host.getAttribute('data-live-state')).toBe(status)
          const mark =
            row.querySelector('[data-status-mark]')?.getAttribute('data-status-mark') ?? null
          expect(mark).toBe(expectedMark[status])
        }
      })
    }
  })
})
