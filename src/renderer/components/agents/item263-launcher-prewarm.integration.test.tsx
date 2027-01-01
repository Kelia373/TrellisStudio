/**
 * Item #263 launcher integration: real AgentLauncher + real stores over the
 * Tauri IPC boundary. A custom-pool bot's routed warm session is claimed on
 * Send (no duplicate spawn/session), and a warm slot whose host-confirmed
 * binding no longer matches the requested route is released instead of leaked.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const { host } = vi.hoisted(() => ({
  host: {
    invoke: vi.fn(),
    calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
    decision: null as Record<string, unknown> | null,
    sessionCounter: 0
  }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => host.invoke(command, args)
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }
}))

import { AgentLauncher } from '@/components/agents/AgentLauncher'
import {
  getComposerValue,
  setComposerValue
} from '@/components/chat/composer/chat-composer-test-helpers'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import {
  __resetLastSelectedAgentCache,
  holdLastSelectedAgentId
} from '@/lib/agents/last-selected-agent'
import type { BotView } from '@/lib/bots-api'
import { _resetInFlightPreparedForTesting, useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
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
const AGENT = {
  id: 'agent-minimax',
  name: 'MiniMaxBot',
  command: 'minimax',
  args: [],
  env: {},
  templateId: 'claude-acp'
}
const OTHER_AGENT = {
  id: 'agent-bailian',
  name: '百炼Plan',
  command: 'bailian',
  args: [],
  env: {},
  templateId: 'codex-acp'
}
const POOL = {
  id: POOL_ID,
  name: '开发池',
  entries: [
    {
      id: 'slot-1',
      accountId: 'acct-minimax',
      agentId: AGENT.id,
      modelId: 'deepseek-flash',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: RETRY_POLICY
}
const DECISION = {
  poolId: POOL_ID,
  slotId: 'slot-1',
  accountKey: 'acct-minimax',
  agentId: AGENT.id,
  providerId: null,
  modelId: 'deepseek-flash',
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

function callsOf(command: string) {
  return host.calls.filter((call) => call.command === command)
}

function installHost(): void {
  host.calls = []
  host.sessionCounter = 0
  host.decision = DECISION
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'routing_resolve_initial':
        return host.decision
      case 'session_bindings_set':
        return args?.binding ?? null
      case 'session_bindings_get':
        return null
      case 'session_bindings_list':
        return {}
      case 'model_pools_list':
      case 'list_model_pools':
        return [{ id: 'auto', name: '自动路由', entries: [], builtIn: true }, POOL]
      case 'provider_cooldown_list':
        return []
      case 'bots_list':
        return [BOT]
      case 'bots_file_read':
      case 'bots_connectors_read':
      case 'bots_connectors_status':
      case 'bots_composio_status':
      case 'bots_templates':
        return null
      case 'account_availability_snapshot':
        return { generatedAt: 1, accounts: [], currentAccounts: {} }
      case 'api_providers_list':
        return []
      case 'skill_list':
      case 'acp_list_agents':
      case 'acp_list_agent_details':
        return []
      case 'acp_spawn_agent': {
        const config = args?.config as { configId?: string } | undefined
        return {
          agentId: `live-${config?.configId ?? 'agent'}`,
          capabilities: { sessionCapabilities: {}, promptCapabilities: {} },
          authMethods: []
        }
      }
      case 'acp_new_session': {
        const route = args?.initialRoute as typeof DECISION | undefined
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
        if (binding) useSessionBindingsStore.getState().applyHostBinding(sessionId, binding)
        return {
          sessionId,
          agentId: `live-${route?.agentId ?? AGENT.id}`,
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
      case 'acp_promote_session':
      case 'acp_set_model':
      case 'acp_set_config_option':
      case 'acp_set_mode':
      case 'acp_set_session_full_access':
      case 'acp_close_session':
      case 'acp_dispose_ephemeral_session':
      case 'acp_kill_agent':
      case 'acp_record_agent_switch':
        return null
      default:
        return null
    }
  })
}

function resetStores(): void {
  useModelPoolsStore.setState({
    pools: [
      { id: 'auto', name: '自动路由', entries: [], retryPolicy: RETRY_POLICY, builtIn: true },
      POOL
    ] as never,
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
  useBotWorkspaceStore.setState({
    bots: [BOT],
    loaded: true,
    busySlug: null,
    busyKind: null,
    draftHomeByBot: {}
  })
  useWorkspaceStore.setState({
    activeProjectId: 'bot:fullstack',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [AGENT, OTHER_AGENT],
    agentOptionsCache: {
      [AGENT.id]: {
        models: null,
        modes: null,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'deepseek-flash',
            options: [{ value: 'deepseek-flash', name: 'DeepSeek-Flash' }]
          },
          {
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' }
            ]
          }
        ],
        updatedAt: 1
      }
    }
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
  vi.clearAllMocks()
  host.invoke.mockReset()
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  __resetLastSelectedAgentCache()
  holdLastSelectedAgentId(AGENT.id)
  _resetAcpTransportForTests(null)
  _resetInFlightPreparedForTesting()
  resetStores()
  installHost()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  __resetLastSelectedAgentCache()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #263 AgentLauncher routed prewarm reuse', () => {
  it('claims the launcher warm session on Send instead of spawning a duplicate', async () => {
    renderBotLauncher()
    const trigger = await screen.findByTestId('agent-model-selector-trigger', {}, { timeout: 5000 })
    await waitFor(() => expect(trigger).toHaveTextContent('DeepSeek-Flash'), { timeout: 5000 })
    await waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(1), { timeout: 5000 })
    const warmId = 'sess-route-1'
    expect(
      useAcpStore.getState().preparedSessions[`${AGENT.id}\0${BOT.folderPath}\0::bot:${BOT.slug}`]
    ).toBe(warmId)

    await screen.findByLabelText('Agent prompt', {}, { timeout: 5000 })
    setComposerValue('hello routed pool')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(
      () =>
        expect(callsOf('acp_send_prompt').some((call) => call.args?.sessionId === warmId)).toBe(
          true
        ),
      { timeout: 5000 }
    )
    expect(callsOf('acp_new_session')).toHaveLength(1)
    expect(callsOf('acp_spawn_agent')).toHaveLength(1)
    expect(callsOf('acp_dispose_ephemeral_session')).toEqual([])
    expect(callsOf('acp_promote_session')).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ sessionId: warmId }) })
    ])
    expect(getComposerValue()).toBe('')
  })

  it('releases a warm session whose host-confirmed route binding no longer matches on Send', async () => {
    renderBotLauncher()
    const trigger = await screen.findByTestId('agent-model-selector-trigger', {}, { timeout: 5000 })
    await waitFor(() => expect(trigger).toHaveTextContent('DeepSeek-Flash'), { timeout: 5000 })
    await waitFor(() => expect(callsOf('acp_new_session')).toHaveLength(1), { timeout: 5000 })
    const warmId = 'sess-route-1'

    // The host-confirmed binding drifted to another slot after the warm seed.
    useSessionBindingsStore.getState().applyHostBinding(warmId, {
      accountId: 'acct-old',
      agentId: AGENT.id,
      modelId: 'old-model',
      thinkingLevel: 'low',
      poolId: POOL_ID
    })

    await screen.findByLabelText('Agent prompt', {}, { timeout: 5000 })
    setComposerValue('hello drifted route')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(
      () => {
        expect(
          callsOf('acp_dispose_ephemeral_session').some((call) => call.args?.sessionId === warmId)
        ).toBe(true)
      },
      { timeout: 5000 }
    )
    await waitFor(
      () =>
        expect(callsOf('acp_send_prompt').some((call) => call.args?.sessionId !== warmId)).toBe(
          true
        ),
      { timeout: 5000 }
    )
    expect(
      useAcpStore.getState().preparedSessions[`${AGENT.id}\0${BOT.folderPath}\0::bot:${BOT.slug}`]
    ).toBeUndefined()
    expect(useAcpStore.getState().sessions[warmId]).toBeUndefined()
  })
})
