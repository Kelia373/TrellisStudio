import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const host = vi.hoisted(() => ({
  invoke: vi.fn(),
  bindings: {} as Record<string, Record<string, unknown>>,
  calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
  initialDecision: null as Record<string, unknown> | null,
  finalDecision: null as Record<string, unknown> | null,
  sessionSeq: 0,
  lastSessionId: null as string | null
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

import { BotWorkspaceWelcome } from '@/components/bots/BotWorkspaceWelcome'
import { ChatInputBar } from '@/components/chat/ChatInputBar'
import {
  getComposerValue,
  setComposerValue
} from '@/components/chat/composer/chat-composer-test-helpers'
import { engineBindingAvailability } from '@/lib/account-availability'
import type { BotView } from '@/lib/bots-api'
import { listModelPools } from '@/lib/model-pools-api'
import { useAcpStore } from '@/stores/acp-store'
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

const POOL_A = {
  id: 'pool-a',
  name: '主力路由池',
  entries: [
    {
      id: 'slot-1',
      accountId: 'acct-1',
      agentId: 'agent-1',
      modelId: 'model-1',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 'slot-2',
      accountId: 'acct-2',
      agentId: 'agent-2',
      modelId: 'model-2',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const POOL_B = {
  id: 'pool-b',
  name: '备用路由池',
  entries: [
    {
      id: 'b-1',
      accountId: 'acct-b',
      agentId: 'agent-1',
      modelId: 'model-b',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const BOT: BotView = {
  slug: 'arch',
  name: '架构Bot',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: null, providerId: null, poolId: 'pool-a' },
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
  folderPath: 'C:/data/bots/arch'
}

const AGENT_1 = {
  id: 'agent-1',
  name: 'Agent One',
  command: 'agent-one',
  args: [],
  env: {},
  templateId: 'claude-acp'
}

const AGENT_2 = {
  id: 'agent-2',
  name: 'Agent Two',
  command: 'agent-two',
  args: [],
  env: {},
  templateId: 'codex-acp'
}

const DECISION_SLOT2 = {
  poolId: 'pool-a',
  slotId: 'slot-2',
  accountKey: 'acct-2',
  agentId: 'agent-2',
  providerId: null,
  modelId: 'model-2',
  thinkingLevel: 'high'
}

function installHost(): void {
  host.bindings = {}
  host.calls = []
  host.initialDecision = null
  host.finalDecision = null
  host.sessionSeq = 0
  host.lastSessionId = null
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'routing_resolve_initial':
        return host.initialDecision ?? DECISION_SLOT2
      case 'session_bindings_set': {
        const sessionId = String(args?.sessionId ?? '')
        host.bindings[sessionId] = args?.binding as Record<string, unknown>
        return args?.binding
      }
      case 'session_bindings_get':
        return host.bindings[String(args?.sessionId ?? '')] ?? null
      case 'session_bindings_list':
        return host.bindings
      case 'list_model_pools':
      case 'model_pools_list':
        return [{ id: 'auto', name: '自动路由', entries: [], builtIn: true }, POOL_A, POOL_B]
      case 'provider_cooldown_list':
        return []
      case 'bots_list':
        return [BOT]
      case 'bots_file_read':
        return { target: 'SOUL.md', content: '# Role\nRead the repo.', exists: true, bytes: 20 }
      case 'bots_templates':
        return []
      case 'bots_connectors_status':
        return []
      case 'bots_connectors_read':
        return { github: { enabled: false, repos: [] }, google: { enabled: false } }
      case 'bots_composio_status':
        return { configured: false, connected: false, apps: [] }
      case 'account_availability_snapshot':
        return { generatedAt: 1, accounts: [], currentAccounts: {} }
      case 'api_providers_list':
        return []
      case 'acp_list_agents':
        return []
      case 'acp_list_agent_details':
        return []
      case 'acp_spawn_agent':
        return {
          agentId: 'live-slot2',
          capabilities: {
            loadSession: false,
            sessionCapabilities: {},
            promptCapabilities: {}
          },
          authMethods: []
        }
      case 'acp_new_session': {
        const route = (host.finalDecision ??
          (args?.initialRoute as typeof DECISION_SLOT2 | undefined)) as
          | typeof DECISION_SLOT2
          | undefined
        const binding = route
          ? {
              ...(route.accountKey ? { accountId: route.accountKey } : {}),
              agentId: route.agentId ?? '',
              ...(route.modelId ? { modelId: route.modelId } : {}),
              ...(route.thinkingLevel ? { thinkingLevel: route.thinkingLevel } : {}),
              ...(route.poolId && route.poolId !== 'auto' ? { poolId: route.poolId } : {})
            }
          : null
        const sessionId = host.sessionSeq === 0 ? 'sess-slot2' : `sess-slot2-${host.sessionSeq + 1}`
        host.sessionSeq += 1
        host.lastSessionId = sessionId
        if (binding) host.bindings[sessionId] = binding
        return {
          sessionId,
          agentId: 'live-slot2',
          modes: null,
          models: null,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              category: 'model',
              currentValue: route?.modelId ?? 'model-1',
              options: [
                { value: 'model-1', name: 'Model 1' },
                { value: 'model-2', name: 'Model 2' }
              ]
            },
            {
              id: 'thought_level',
              name: 'Thinking',
              type: 'select',
              category: 'thought_level',
              currentValue: route?.thinkingLevel ?? 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
              ]
            }
          ],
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

beforeEach(async () => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  installHost()
  useModelPoolsStore.setState({
    pools: [
      { id: 'auto', name: '自动路由', entries: [], retryPolicy: POOL_A.retryPolicy, builtIn: true },
      POOL_A,
      POOL_B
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
  useBotWorkspaceStore.setState({
    bots: [BOT],
    loaded: true,
    draftHomeByBot: {},
    busySlug: null,
    busyKind: null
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
  useProjectStore.setState({
    projects: [],
    activeProjectId: null
  })
  useWorkspaceStore.setState({
    activeProjectId: 'bot:arch',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
  useAcpStore.setState({
    agentConfigs: [AGENT_1, AGENT_2],
    agentOptionsCache: {},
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
  // Exercise the real facade against the stubbed host boundary.
  const pools = await listModelPools()
  expect(pools.ok).toBe(true)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #238 unified routing launch and session binding', () => {
  it('launches a custom-pool bot through the host route decision and persists slot 2 binding', async () => {
    render(
      <TooltipProvider>
        <MemoryRouter>
          <BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />
        </MemoryRouter>
      </TooltipProvider>
    )

    await screen.findByLabelText('Agent prompt')
    setComposerValue('hello routed bot')
    expect(getComposerValue()).toBe('hello routed bot')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => {
      const saved = host.bindings['sess-slot2']
      expect(saved).toMatchObject({
        accountId: 'acct-2',
        agentId: 'agent-2',
        modelId: 'model-2',
        thinkingLevel: 'high',
        poolId: 'pool-a'
      })
    })

    const resolveCall = host.calls.find((call) => call.command === 'routing_resolve_initial')
    expect(resolveCall?.args?.request).toMatchObject({
      binding: { poolId: 'pool-a' }
    })
    const spawnCall = host.calls.find((call) => call.command === 'acp_spawn_agent')
    expect(spawnCall?.args).toMatchObject({
      accountKey: 'acct-2',
      config: expect.objectContaining({ configId: 'agent-2' })
    })
    const newSessionCall = host.calls.find((call) => call.command === 'acp_new_session')
    expect(newSessionCall?.args).toMatchObject({
      botSlug: 'arch',
      agentId: 'live-slot2',
      initialRoute: DECISION_SLOT2
    })
    expect(newSessionCall?.args?.accountKey).toBeUndefined()
    expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(true)
    expect(useSessionBindingsStore.getState().bindings['sess-slot2']).toMatchObject({
      accountId: 'acct-2',
      agentId: 'agent-2',
      modelId: 'model-2',
      poolId: 'pool-a'
    })
    expect('startBotChat' in useBotWorkspaceStore.getState()).toBe(false)
  })

  it('verifies the host-recomputed slot from outcome.sessionBinding without re-feeding the old slot options', async () => {
    // The renderer's pre-launch resolve picked slot 1 (model-1 / low), while
    // the host re-resolved to slot 2 (model-2 / high) inside create_session.
    host.initialDecision = {
      poolId: 'pool-a',
      slotId: 'slot-1',
      accountKey: 'acct-1',
      agentId: 'agent-2',
      providerId: null,
      modelId: 'model-1',
      thinkingLevel: 'low'
    }
    host.finalDecision = {
      poolId: 'pool-a',
      slotId: 'slot-2',
      accountKey: 'acct-2',
      agentId: 'agent-2',
      providerId: null,
      modelId: 'model-2',
      thinkingLevel: 'high'
    }

    render(
      <TooltipProvider>
        <MemoryRouter>
          <BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />
        </MemoryRouter>
      </TooltipProvider>
    )

    await screen.findByLabelText('Agent prompt')
    setComposerValue('host recomputed the slot')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(true)
    )
    // The old slot model/thinking are never re-fed to the new session.
    expect(
      host.calls.some(
        (call) => call.command === 'acp_set_model' || call.command === 'acp_set_config_option'
      )
    ).toBe(false)
    const liveSessionId = host.lastSessionId
    expect(liveSessionId).toBeTruthy()
    const session = liveSessionId ? useAcpStore.getState().sessions[liveSessionId] : undefined
    expect(session).toBeDefined()
    const modelOption = session?.configOptions.find((option) => option.category === 'model')
    const thoughtOption = session?.configOptions.find(
      (option) => option.category === 'thought_level'
    )
    expect(modelOption?.currentValue).toBe('model-2')
    expect(thoughtOption?.currentValue).toBe('high')
    expect(useSessionBindingsStore.getState().bindings[liveSessionId ?? '']).toMatchObject({
      accountId: 'acct-2',
      agentId: 'agent-2',
      modelId: 'model-2',
      thinkingLevel: 'high'
    })
  })

  it('keeps an old session strictly on its persisted pool after the bot default pool changes', async () => {
    // Old session was created under pool A; the bot default now points at B.
    host.bindings['s-old'] = {
      accountId: 'acct-2',
      agentId: 'agent-2',
      modelId: 'model-2',
      thinkingLevel: 'high',
      poolId: 'pool-a'
    }
    useBotWorkspaceStore.setState({
      bots: [{ ...BOT, engineBinding: { ...BOT.engineBinding, poolId: 'pool-b' } }]
    })
    // Clear renderer storage to prove the host binding is the source of truth.
    localStorage.clear()
    useSessionBindingsStore.setState({
      bindings: {},
      pendingConfirms: {},
      exhausted: {},
      autoSwitchedAt: {}
    })
    useAcpStore.setState({
      sessions: {
        's-old': {
          id: 's-old',
          agentId: 'live-old',
          cwd: BOT.folderPath,
          projectId: '',
          status: 'active',
          title: 'Old chat',
          activeTurn: false,
          openTurnId: null,
          modes: null,
          models: {
            currentModelId: 'model-2',
            availableModels: [{ modelId: 'model-2', name: 'Model 2' }]
          },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              category: 'model',
              currentValue: 'model-2',
              options: [{ value: 'model-2', name: 'Model 2' }]
            }
          ],
          lastError: null,
          createdAt: 1,
          replaying: null,
          botSlug: 'arch'
        } as never
      },
      messages: { 's-old': [] }
    })

    render(
      <TooltipProvider>
        <ChatInputBar
          session={useAcpStore.getState().sessions['s-old']!}
          busy={false}
          disabled={false}
          onSend={() => undefined}
          onSendBlocks={() => undefined}
          onCancel={() => undefined}
          commands={[]}
          configOptions={useAcpStore.getState().sessions['s-old']!.configOptions}
          modes={null}
          onSetConfig={() => undefined}
          onSetMode={() => undefined}
          onSetModel={() => undefined}
        />
      </TooltipProvider>
    )

    // The selector binds to pool A from the session's own persisted binding,
    // never the Bot's current default pool B.
    await waitFor(() => {
      const trigger = screen.getByTestId('agent-model-selector-trigger')
      expect(trigger).toHaveAttribute('data-pool-route', 'custom')
      expect(trigger).toHaveAccessibleName(/主力路由池/)
    })
    expect(screen.queryByText(/备用路由池/)).toBeNull()
  })
})

describe('Item #238 custom-pool binding availability', () => {
  it('accepts a route-managed Bot binding with cleared default fields', () => {
    const check = engineBindingAvailability(
      { kind: 'acp', agentId: null, providerId: null, model: null, poolId: 'pool-a' },
      null
    )
    expect(check.available).toBe(true)
    expect(check.reason).toBeNull()
  })
})
