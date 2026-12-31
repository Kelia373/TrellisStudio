import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const host = vi.hoisted(() => ({
  invoke: vi.fn(),
  calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
  decision: null as Record<string, unknown> | null,
  resolveError: null as string | null,
  sessionCounter: 0
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => host.invoke(command, args)
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn()
  }
}))

import { AgentLauncher } from '@/components/agents/AgentLauncher'
import {
  getComposerValue,
  setComposerValue
} from '@/components/chat/composer/chat-composer-test-helpers'
import {
  __resetLastSelectedAgentCache,
  holdLastSelectedAgentId
} from '@/lib/agents/last-selected-agent'
import type { BotView } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

if (typeof document.elementFromPoint !== 'function') {
  Object.defineProperty(document, 'elementFromPoint', {
    value: () => null,
    configurable: true,
    writable: true
  })
}

const POOL_ID = 'pool-dev'
const RETRY_POLICY = { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }

const MINIMAX_AGENT = {
  id: 'agent-minimax',
  name: 'MiniMaxBot',
  command: 'minimax',
  args: [],
  env: {},
  templateId: 'claude-acp'
}

const BAILIAN_AGENT = {
  id: 'agent-bailian',
  name: '百炼Plan',
  command: 'bailian',
  args: [],
  env: {},
  templateId: 'codex-acp'
}

const ANTIGRAVITY_AGENT = {
  id: 'agent-antigravity',
  name: 'Antigravity',
  command: 'antigravity',
  args: [],
  env: {},
  templateId: 'gemini-acp'
}

const POOL = {
  id: POOL_ID,
  name: '开发池',
  entries: [
    {
      id: 'slot-1',
      accountId: 'acct-minimax',
      agentId: MINIMAX_AGENT.id,
      modelId: 'deepseek-flash',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 'slot-2',
      accountId: 'acct-bailian',
      agentId: BAILIAN_AGENT.id,
      modelId: 'deepseek-v4.1-flash',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: RETRY_POLICY
}

const DECISION_SLOT1 = {
  poolId: POOL_ID,
  slotId: 'slot-1',
  accountKey: 'acct-minimax',
  agentId: MINIMAX_AGENT.id,
  providerId: null,
  modelId: 'deepseek-flash',
  thinkingLevel: 'high'
}

const DECISION_SLOT2 = {
  poolId: POOL_ID,
  slotId: 'slot-2',
  accountKey: 'acct-bailian',
  agentId: BAILIAN_AGENT.id,
  providerId: null,
  modelId: 'deepseek-v4.1-flash',
  thinkingLevel: 'high'
}

const BOT: BotView = {
  slug: 'fullstack',
  name: '全栈开发',
  avatar: null,
  engineBinding: {
    kind: 'acp',
    agentId: null,
    providerId: null,
    model: null,
    thoughtLevel: null,
    poolId: POOL_ID
  },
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
  soulBytes: 10,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/fullstack'
}

function modelOptionsCache(
  modelId: string,
  modelName: string,
  thoughtLevels: Array<{ value: string; name: string }>
) {
  return {
    models: null,
    modes: null,
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: modelId,
        options: [{ value: modelId, name: modelName }]
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select',
        currentValue: thoughtLevels[0]?.value ?? 'low',
        options: thoughtLevels
      }
    ],
    updatedAt: 1
  }
}

function installHost(): void {
  host.calls = []
  host.sessionCounter = 0
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'routing_resolve_initial':
        if (host.resolveError) throw new Error(host.resolveError)
        return host.decision ?? DECISION_SLOT1
      case 'session_bindings_set':
        return args?.binding ?? null
      case 'session_bindings_get':
        return null
      case 'session_bindings_list':
        return {}
      case 'model_pools_list':
        return [{ id: 'auto', name: '自动路由', entries: [], builtIn: true }, POOL]
      case 'provider_cooldown_list':
        return []
      case 'bots_list':
        return [BOT]
      case 'account_availability_snapshot':
        return { generatedAt: 1, accounts: [], currentAccounts: {} }
      case 'api_providers_list':
        return []
      case 'acp_list_agents':
      case 'acp_list_agent_details':
        return []
      case 'acp_spawn_agent': {
        const config = args?.config as { configId?: string } | undefined
        return {
          agentId: `live-${config?.configId ?? 'agent'}`,
          capabilities: {
            loadSession: false,
            sessionCapabilities: {},
            promptCapabilities: {}
          },
          authMethods: []
        }
      }
      case 'acp_new_session': {
        const route = args?.initialRoute as
          | {
              poolId?: string
              accountKey?: string | null
              agentId?: string | null
              modelId?: string | null
              thinkingLevel?: string | null
            }
          | undefined
        const sessionId = `sess-route-${++host.sessionCounter}`
        const routeModelName =
          route?.modelId === 'deepseek-flash' ? 'DeepSeek-Flash' : route?.modelId
        const binding = route
          ? {
              ...(route.accountKey ? { accountId: route.accountKey } : {}),
              agentId: route.agentId ?? '',
              ...(route.modelId ? { modelId: route.modelId } : {}),
              ...(route.thinkingLevel ? { thinkingLevel: route.thinkingLevel } : {}),
              ...(route.poolId && route.poolId !== 'auto' ? { poolId: route.poolId } : {})
            }
          : null
        return {
          sessionId,
          agentId: `live-${route?.agentId ?? 'agent'}`,
          modes: null,
          models: null,
          configOptions: route
            ? [
                {
                  id: 'model',
                  name: 'Model',
                  type: 'select',
                  category: 'model',
                  currentValue: route.modelId ?? 'model',
                  options: [{ value: route.modelId ?? 'model', name: routeModelName ?? 'Model' }]
                },
                {
                  id: 'thought_level',
                  name: 'Thinking',
                  type: 'select',
                  category: 'thought_level',
                  currentValue: route.thinkingLevel ?? 'low',
                  options: [
                    { value: route.thinkingLevel ?? 'low', name: route.thinkingLevel ?? 'low' }
                  ]
                }
              ]
            : [],
          ...(binding ? { sessionBinding: binding } : {})
        }
      }
      case 'acp_send_prompt':
        return { receipt: 'accepted' }
      case 'acp_set_model':
      case 'acp_set_config_option':
      case 'acp_set_mode':
      case 'acp_set_session_full_access':
      case 'acp_close_session':
      case 'acp_kill_agent':
        return null
      case 'acp_record_agent_switch':
      case 'acp_promote_session':
        return undefined
      default:
        return null
    }
  })
}

function resetStores(decision: Record<string, unknown> = DECISION_SLOT1): void {
  host.decision = decision
  host.resolveError = null
  useModelPoolsStore.setState({
    pools: [
      { id: 'auto', name: '自动路由', entries: [], retryPolicy: RETRY_POLICY, builtIn: true },
      POOL
    ],
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  })
  useSessionBindingsStore.setState({
    bindings: {},
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
  useQuotaStore.setState((state) => ({
    ...state,
    availability: {
      loaded: true,
      loading: false,
      snapshot: { generatedAt: 1, accounts: [], currentAccounts: {} },
      error: null
    }
  }))
  useProjectStore.setState({ projects: [], activeProjectId: null })
  useWorkspaceStore.setState({
    activeProjectId: 'bot:fullstack',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
  useAcpStore.setState({
    agentConfigs: [MINIMAX_AGENT, BAILIAN_AGENT, ANTIGRAVITY_AGENT],
    agentOptionsCache: {
      [MINIMAX_AGENT.id]: modelOptionsCache('deepseek-flash', 'DeepSeek-Flash', [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' }
      ]),
      [BAILIAN_AGENT.id]: modelOptionsCache('deepseek-v4.1-flash', 'deepseek-v4.1-flash', [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' }
      ]),
      [ANTIGRAVITY_AGENT.id]: modelOptionsCache('gemini-neon-high', 'Gemini Neon 高', [
        { value: 'high', name: '高' }
      ])
    },
    preparedSessions: {},
    preparingChatKeys: {},
    prepareChatErrors: {},
    sessions: {},
    messages: {},
    sessionIndex: [],
    launchingSessionIds: {},
    configToLiveAgent: {},
    agents: {},
    agentStatus: {},
    mcpServers: []
  })
}

function renderBotLauncher(): void {
  render(
    <TooltipProvider>
      <MemoryRouter>
        <AgentLauncher
          target={{
            kind: 'bot',
            paneId: 'pane-1',
            slug: BOT.slug,
            name: BOT.name,
            folderPath: BOT.folderPath,
            home: true,
            binding: BOT.engineBinding,
            permissionBias: BOT.permissionBias
          }}
        />
      </MemoryRouter>
    </TooltipProvider>
  )
}

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  __resetLastSelectedAgentCache()
  holdLastSelectedAgentId(ANTIGRAVITY_AGENT.id)
  installHost()
  resetStores()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  __resetLastSelectedAgentCache()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #257 custom-pool Bot launcher preview resolution', () => {
  it('shows and prewarms slot 1 instead of the cached Antigravity last-selected agent', async () => {
    renderBotLauncher()

    const trigger = await screen.findByTestId('agent-model-selector-trigger')
    await waitFor(() => {
      expect(trigger).toHaveTextContent('DeepSeek-Flash')
      expect(trigger).toHaveAccessibleName(/MiniMaxBot/)
    })
    expect(screen.queryByText(/Antigravity|Gemini Neon/)).toBeNull()

    await waitFor(() => {
      const spawn = host.calls.find((call) => call.command === 'acp_spawn_agent')
      expect(spawn?.args).toMatchObject({
        accountKey: 'acct-minimax',
        config: expect.objectContaining({ configId: MINIMAX_AGENT.id })
      })
    })
    expect(
      host.calls.some(
        (call) =>
          call.command === 'acp_spawn_agent' &&
          (call.args?.config as { configId?: string } | undefined)?.configId ===
            ANTIGRAVITY_AGENT.id
      )
    ).toBe(false)
  })

  it('falls through to slot 2 when the host skips the cooled slot 1', async () => {
    resetStores(DECISION_SLOT2)
    useModelPoolsStore.setState({
      cooldowns: {
        'acct-minimax': {
          accountKey: 'acct-minimax',
          status: 'cooldown',
          untilTs: Date.now() + 60_000,
          updatedAt: Date.now()
        }
      }
    })
    renderBotLauncher()

    const trigger = await screen.findByTestId('agent-model-selector-trigger')
    await waitFor(() => {
      expect(trigger).toHaveTextContent('deepseek-v4.1-flash')
      expect(trigger).toHaveAccessibleName(/百炼Plan/)
    })
    expect(screen.queryByText(/Antigravity|Gemini Neon/)).toBeNull()
    await waitFor(() => {
      const spawn = host.calls.find((call) => call.command === 'acp_spawn_agent')
      expect(spawn?.args).toMatchObject({
        accountKey: 'acct-bailian',
        config: expect.objectContaining({ configId: BAILIAN_AGENT.id })
      })
    })
  })

  it('shows an unavailable error and blocks sending when the pool has no usable slot', async () => {
    resetStores()
    host.resolveError = 'POOL_EXHAUSTED: All routing slots are cooling or unavailable'
    renderBotLauncher()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/POOL_EXHAUSTED|不可用|unavailable/i)
    expect(screen.queryByText(/Antigravity|Gemini Neon/)).toBeNull()
    expect(
      host.calls.some(
        (call) =>
          call.command === 'acp_spawn_agent' &&
          (call.args?.config as { configId?: string } | undefined)?.configId ===
            ANTIGRAVITY_AGENT.id
      )
    ).toBe(false)

    await screen.findByLabelText('Agent prompt')
    setComposerValue('should not send')
    expect(getComposerValue()).toBe('should not send')
    fireEvent.click(screen.getByLabelText('Start agent chat'))
    await waitFor(() => {
      expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(false)
      expect(host.calls.some((call) => call.command === 'acp_new_session')).toBe(false)
    })
  })

  it('launches and snapshots the route-resolved slot instead of the old agent options', async () => {
    renderBotLauncher()

    const trigger = await screen.findByTestId('agent-model-selector-trigger')
    await waitFor(() => expect(trigger).toHaveTextContent('DeepSeek-Flash'))
    await screen.findByLabelText('Agent prompt')
    setComposerValue('hello routed pool')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(true)
    )
    const newSessions = host.calls.filter((call) => call.command === 'acp_new_session')
    expect(newSessions.length).toBeGreaterThan(0)
    for (const call of newSessions) {
      expect(call.args?.initialRoute).toMatchObject(DECISION_SLOT1)
    }
    const spawns = host.calls.filter((call) => call.command === 'acp_spawn_agent')
    expect(spawns.length).toBeGreaterThan(0)
    for (const call of spawns) {
      expect(call.args).toMatchObject({
        accountKey: 'acct-minimax',
        config: expect.objectContaining({ configId: MINIMAX_AGENT.id })
      })
    }
    expect(
      host.calls.some(
        (call) =>
          call.command === 'acp_spawn_agent' &&
          (call.args?.config as { configId?: string } | undefined)?.configId ===
            ANTIGRAVITY_AGENT.id
      )
    ).toBe(false)
    const bindings = Object.values(useSessionBindingsStore.getState().bindings)
    expect(bindings).toContainEqual(
      expect.objectContaining({
        accountId: 'acct-minimax',
        agentId: MINIMAX_AGENT.id,
        modelId: 'deepseek-flash',
        thinkingLevel: 'high',
        poolId: POOL_ID
      })
    )
  })
})
