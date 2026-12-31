/**
 * Item #243 front-end multi-component integration: a real ChatInputBar /
 * PoolComposerSelector + real ACP/workspace/routing stores, with only the host
 * IPC boundary scripted. A hot switch to another account creates an ephemeral
 * target, applies + verifies its target model/thinking, then commits Home +
 * binding + switch relation atomically. A rejected option or failed binding
 * commit must roll back: temporary session disposed, old binding/home intact,
 * tab not remapped, no handoff prompt sent.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const host = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>,
  bindings: {} as Record<string, Record<string, unknown>>,
  homes: { 's-old': true } as Record<string, boolean | undefined>,
  rejectOption: false,
  rejectPromote: false,
  omitThoughtOption: false,
  spawnAgentId: 'spawned-live',
  newSessionAgentId: 'carrier-live'
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => hostInvoke(command, args)
}))
vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    success: vi.fn()
  }
}))

const POOL = {
  id: 'pool-a',
  name: 'Primary route',
  entries: [
    {
      id: 'slot-a',
      accountId: 'provider:alpha',
      agentId: 'opencode',
      modelId: 'model-a',
      thinkingLevel: 'low',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 'slot-b',
      accountId: 'provider:beta',
      agentId: 'codex',
      modelId: 'model-b',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }
}

const AVAILABILITY = {
  generatedAt: 1,
  accounts: [
    {
      accountKey: 'provider:alpha',
      accountId: 'alpha',
      provider: 'api',
      agentId: 'opencode',
      displayName: 'Alpha',
      status: 'signed_in',
      isDefault: false,
      canCreateSession: true,
      canRoute: true,
      models: ['model-a', 'model-b'],
      legacyAccountKeys: []
    },
    {
      accountKey: 'provider:beta',
      accountId: 'beta',
      provider: 'api',
      agentId: 'codex',
      displayName: 'Beta',
      status: 'signed_in',
      isDefault: false,
      canCreateSession: true,
      canRoute: true,
      models: ['model-a', 'model-b'],
      legacyAccountKeys: []
    }
  ],
  currentAccounts: {}
}

async function hostInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  host.calls.push({ command, args })
  switch (command) {
    case 'model_pools_list':
    case 'list_model_pools':
      return [
        {
          id: 'auto',
          name: 'Auto route',
          entries: [],
          retryPolicy: POOL.retryPolicy,
          builtIn: true
        },
        POOL
      ]
    case 'provider_cooldown_list':
      return []
    case 'account_availability_snapshot':
      return AVAILABILITY
    case 'session_bindings_get':
      return host.bindings[String(args?.sessionId ?? '')] ?? null
    case 'session_bindings_list':
      return host.bindings
    case 'session_bindings_set': {
      const sessionId = String(args?.sessionId ?? '')
      host.bindings[sessionId] = (args?.binding ?? {}) as Record<string, unknown>
      return args?.binding
    }
    case 'acp_list_agents':
    case 'acp_list_agent_details':
      return []
    case 'acp_spawn_agent':
      return {
        agentId: host.spawnAgentId,
        capabilities: { loadSession: false, sessionCapabilities: {}, promptCapabilities: {} },
        authMethods: []
      }
    case 'acp_new_session':
      return {
        sessionId: 'sess-temp',
        agentId: host.newSessionAgentId,
        modes: null,
        models: null,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'model-a',
            options: [
              { value: 'model-a', name: 'Model A' },
              { value: 'model-b', name: 'Model B' }
            ]
          },
          ...(host.omitThoughtOption
            ? []
            : [
                {
                  id: 'thought_level',
                  name: 'Thinking',
                  type: 'select',
                  category: 'thought_level',
                  currentValue: 'low',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'high', name: 'High' }
                  ]
                }
              ])
        ]
      }
    case 'acp_set_config_option':
      if (host.rejectOption) throw new Error('target option rejected')
      return null
    case 'acp_set_model':
    case 'acp_set_mode':
    case 'acp_set_session_full_access':
    case 'acp_close_session':
    case 'acp_kill_agent':
      return null
    case 'acp_promote_session':
      if (host.rejectPromote) throw new Error('Could not save session bindings')
      host.homes[String(args?.sessionId ?? '')] = args?.botHome === true
      return null
    case 'acp_dispose_ephemeral_session':
      return null
    case 'acp_send_prompt':
      return { receipt: 'accepted' }
    case 'acp_record_agent_switch':
      return null
    case 'acp_history_delete':
      return { success: true, data: null }
    default:
      return null
  }
}

const OLD_BINDING = {
  accountId: 'provider:alpha',
  agentId: 'opencode',
  modelId: 'model-a',
  thinkingLevel: 'low',
  poolId: 'pool-a'
}

function oldSession(): Record<string, unknown> {
  return {
    id: 's-old',
    agentId: 'live-old',
    cwd: 'C:/data/bots/writer',
    projectId: '',
    status: 'active',
    title: 'Bot home',
    activeTurn: false,
    openTurnId: null,
    modes: null,
    models: {
      currentModelId: 'model-a',
      availableModels: [{ modelId: 'model-a', name: 'Model A' }]
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: 'model-a',
        options: [
          { value: 'model-a', name: 'Model A' },
          { value: 'model-b', name: 'Model B' }
        ]
      },
      {
        id: 'thought_level',
        name: 'Thinking',
        type: 'select',
        category: 'thought_level',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      }
    ],
    lastError: null,
    createdAt: 1,
    replaying: null,
    botSlug: 'writer',
    botHome: true
  }
}

import { ChatInputBar } from '@/components/chat/ChatInputBar'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

function seed(): void {
  host.calls = []
  host.bindings = { 's-old': { ...OLD_BINDING } }
  host.homes = { 's-old': true }
  host.rejectOption = false
  host.rejectPromote = false
  host.omitThoughtOption = false
  host.spawnAgentId = 'spawned-live'
  host.newSessionAgentId = 'carrier-live'
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [
      { id: 'opencode', name: 'OpenCode', command: 'opencode', args: [], env: {} },
      { id: 'codex', name: 'Codex', command: 'codex', args: [], env: {} }
    ],
    agentOptionsCache: {},
    sessions: { 's-old': oldSession() as never },
    messages: {
      's-old': [
        {
          id: 'm1',
          role: 'user',
          blocks: [{ type: 'text', text: 'fix the routing bug' }],
          streaming: false,
          timestamp: 1,
          seq: 1
        },
        {
          id: 'm2',
          role: 'agent',
          blocks: [{ type: 'text', text: 'I checked the routes.' }],
          streaming: false,
          timestamp: 2,
          seq: 2
        }
      ] as never
    },
    sessionIndex: [
      {
        id: 's-old',
        agentId: 'live-old',
        agentConfigId: 'opencode',
        title: 'Bot home',
        cwd: 'C:/data/bots/writer',
        projectId: '',
        createdAt: 1,
        lastActivityAt: 2,
        messageCount: 0,
        lastSeq: 0,
        status: 'active',
        botSlug: 'writer',
        botHome: true
      } as never
    ]
  })
  useModelPoolsStore.setState({
    pools: [
      {
        id: 'auto',
        name: 'Auto route',
        entries: [],
        retryPolicy: POOL.retryPolicy,
        builtIn: true
      },
      POOL
    ],
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  } as never)
  useQuotaStore.setState({
    availability: { snapshot: AVAILABILITY, loaded: true, loading: false, error: null }
  } as never)
  useSessionBindingsStore.setState({
    bindings: { 's-old': { ...OLD_BINDING } },
    pendingConfirms: {},
    exhausted: {},
    autoSwitchedAt: {}
  })
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: 'pane-root', tabs: [], activeTabId: null },
    activePaneId: 'pane-root',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  } as never)
  useWorkspaceStore.getState().addAgentChatTab('s-old')
}

function renderComposer(): void {
  const session = useAcpStore.getState().sessions['s-old']!
  render(
    <TooltipProvider>
      <MemoryRouter>
        <ChatInputBar
          session={session}
          busy={false}
          disabled={false}
          onSend={() => undefined}
          onSendBlocks={() => undefined}
          onCancel={() => undefined}
          commands={[]}
          configOptions={session.configOptions}
          modes={null}
          onSetConfig={() => undefined}
          onSetMode={() => undefined}
          onSetModel={() => undefined}
        />
      </MemoryRouter>
    </TooltipProvider>
  )
}

async function switchToSecondSlot(): Promise<void> {
  renderComposer()
  await waitFor(() =>
    expect(screen.getByTestId('agent-model-selector-trigger')).toBeInTheDocument()
  )
  fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
  await waitFor(() => expect(screen.getByTestId('pool-slot-switch-1')).toBeInTheDocument())
  fireEvent.click(screen.getByTestId('pool-slot-switch-1'))
}

function tabSessionIds(): string[] {
  const root = useWorkspaceStore.getState().root as {
    tabs?: Array<{ id: string; sessionId?: string }>
  }
  return (root.tabs ?? []).map((tab) => tab.sessionId ?? tab.id)
}

function assertRolledBack(): void {
  const state = useAcpStore.getState()
  expect(state.sessions['s-old']?.status).toBe('active')
  expect(state.sessions['s-old']?.agentId).toBe('live-old')
  expect(state.sessions['sess-temp']).toBeUndefined()
  expect(state.sessionIndex.some((entry) => entry.id === 'sess-temp')).toBe(false)
  expect(useSessionBindingsStore.getState().bindings['s-old']).toEqual(OLD_BINDING)
  expect(useSessionBindingsStore.getState().bindings['sess-temp']).toBeUndefined()
  expect(host.bindings['s-old']).toEqual(OLD_BINDING)
  expect(Object.keys(host.bindings)).toEqual(['s-old'])
  expect(host.homes).toEqual({ 's-old': true })
  expect(tabSessionIds()).toEqual(['s-old'])
  expect(state.messages['sess-temp']).toBeUndefined()
  // The handoff prompt never reached the temporary or old session.
  expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(false)
  expect(host.calls.some((call) => call.command === 'acp_record_agent_switch')).toBe(false)
  expect(host.calls.some((call) => call.command === 'acp_dispose_ephemeral_session')).toBe(true)
}

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  seed()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #243 hot-switch rollback', () => {
  it('rejected target model/thinking recycles the ephemeral session and keeps old home/binding', async () => {
    host.rejectOption = true
    await switchToSecondSlot()
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_dispose_ephemeral_session')).toBe(true)
    )
    await waitFor(() => expect(useAcpStore.getState().sessions['s-old']?.switching).toBeNull())
    expect(host.calls.some((call) => call.command === 'acp_promote_session')).toBe(false)
    const newSessionCall = host.calls.find((call) => call.command === 'acp_new_session')
    expect(newSessionCall?.args).toMatchObject({
      ephemeral: true,
      promotable: true,
      botSlug: 'writer',
      accountKey: 'provider:beta'
    })
    expect(newSessionCall?.args?.botHome).toBeUndefined()
    assertRolledBack()

    // "Restart": reload the binding projection from the host; only old remains.
    useSessionBindingsStore.setState({ bindings: {} })
    await useSessionBindingsStore.getState().hydrateFromHost()
    expect(useSessionBindingsStore.getState().bindings).toEqual({ 's-old': OLD_BINDING })
  })

  it('binding persistence failure leaves home/tab/binding unchanged and sends no handoff', async () => {
    host.rejectPromote = true
    await switchToSecondSlot()
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_promote_session')).toBe(true)
    )
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_dispose_ephemeral_session')).toBe(true)
    )
    await waitFor(() => expect(useAcpStore.getState().sessions['s-old']?.switching).toBeNull())
    // spawn and session/new return different carrying agent ids: promote must
    // target the session's real carrier, not the initially spawned agent.
    expect(host.spawnAgentId).not.toBe(host.newSessionAgentId)
    const promote = host.calls.find((call) => call.command === 'acp_promote_session')
    expect(promote?.args).toMatchObject({
      agentId: 'carrier-live',
      sessionId: 'sess-temp',
      botHome: true,
      binding: {
        accountId: 'provider:beta',
        agentId: 'codex',
        modelId: 'model-b',
        thinkingLevel: 'high',
        poolId: 'pool-a'
      },
      switchRecord: {
        sessionId: 's-old',
        fromConfigId: 'opencode',
        toConfigId: 'codex',
        newSessionId: 'sess-temp'
      }
    })
    expect(promote?.args?.switchRecord?.summaryText).toContain('taking over')
    // Binding persistence was never attempted through the non-atomic path.
    expect(host.calls.some((call) => call.command === 'session_bindings_set')).toBe(false)
    assertRolledBack()

    // "Restart": reload both projections from host state; only the old home
    // and old binding remain.
    useSessionBindingsStore.setState({ bindings: {} })
    await useSessionBindingsStore.getState().hydrateFromHost()
    expect(useSessionBindingsStore.getState().bindings).toEqual({ 's-old': OLD_BINDING })
    expect(host.homes).toEqual({ 's-old': true })
  })

  it('blocks hot-switch commit with zero handoff when the thinking option is missing', async () => {
    host.omitThoughtOption = true
    await switchToSecondSlot()
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === 'acp_dispose_ephemeral_session')).toBe(true)
    )
    await waitFor(() => expect(useAcpStore.getState().sessions['s-old']?.switching).toBeNull())
    expect(host.calls.some((call) => call.command === 'acp_promote_session')).toBe(false)
    expect(host.calls.some((call) => call.command === 'acp_record_agent_switch')).toBe(false)
    expect(host.calls.some((call) => call.command === 'acp_send_prompt')).toBe(false)
    assertRolledBack()
  })
})
