/**
 * Item #249 front-end multi-component integration: real ChatInputBar /
 * PoolComposerSelector + real ACP/workspace/routing/account-availability
 * stores, with only the host IPC boundary scripted.
 *
 * Covers:
 * - legacy `agent:` alias normalization before spawn/session/new/commit, the
 *   host-returned binding mirror with zero `session_bindings_set` double write;
 * - drift rejection at commit rolling back to the old binding;
 * - same-account in-place strict joint model/thinking validation (missing
 *   thought option, thinking resetting the model) restoring originals and
 *   writing no binding;
 * - cross-session target model disappearing from a non-empty advertised list.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

type Option = {
  id: string
  name: string
  type: 'select'
  category?: string
  currentValue: string
  options: Array<{ value: string; name: string }>
}

const host = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>,
  bindings: {} as Record<string, Record<string, unknown>>,
  optionMode: 'normal' as 'normal' | 'keep-model' | 'reset-thinking',
  includeThoughtOption: true,
  newSessionModelOptions: ['model-a', 'model-b'] as string[],
  newSessionCurrentModel: 'model-a',
  promoteError: null as string | null,
  promoteReturnsBinding: true,
  tempCarriedAccount: null as string | null,
  defaultAccountId: 'codex:a',
  availability: {
    generatedAt: 1,
    accounts: [] as Array<Record<string, unknown>>,
    currentAccounts: {} as Record<string, string>
  }
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => hostInvoke(command, args)
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() }
}))

function modelOptions(ids: readonly string[], current = ids[0] ?? 'model-a'): Option {
  return {
    id: 'model',
    name: 'Model',
    type: 'select',
    category: 'model',
    currentValue: current,
    options: ids.map((value) => ({ value, name: value }))
  }
}

function thoughtOption(current = 'low'): Option {
  return {
    id: 'thought_level',
    name: 'Thinking',
    type: 'select',
    category: 'thought_level',
    currentValue: current,
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' }
    ]
  }
}

function responseOptions(configId: string, value: string): Option[] {
  if (host.optionMode === 'keep-model') {
    // Non-empty advertised list that no longer contains the requested target.
    return host.includeThoughtOption
      ? [modelOptions(['model-a'], 'model-a'), thoughtOption('low')]
      : [modelOptions(['model-a'], 'model-a')]
  }
  if (host.optionMode === 'reset-thinking') {
    if (configId === 'model') {
      return [modelOptions(['model-a', 'model-b'], value), thoughtOption('low')]
    }
    if (value === 'high') {
      // Setting thinking genuinely resets the model and drops model-b from
      // the advertised list, so the model option must follow the reset.
      return [modelOptions(['model-a'], 'model-a'), thoughtOption('high')]
    }
    return [modelOptions(['model-a', 'model-b'], 'model-a'), thoughtOption(value)]
  }
  if (configId === 'model') {
    return host.includeThoughtOption
      ? [modelOptions(host.newSessionModelOptions, value), thoughtOption('low')]
      : [modelOptions(host.newSessionModelOptions, value)]
  }
  return host.includeThoughtOption
    ? [modelOptions(host.newSessionModelOptions, host.newSessionCurrentModel), thoughtOption(value)]
    : [modelOptions(host.newSessionModelOptions, host.newSessionCurrentModel)]
}

async function hostInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  host.calls.push({ command, args })
  switch (command) {
    case 'model_pools_list':
    case 'list_model_pools':
      return [{ id: 'auto', name: 'Auto route', entries: [], builtIn: true }]
    case 'provider_cooldown_list':
      return []
    case 'account_availability_snapshot':
      return {
        ...host.availability,
        currentAccounts: { codex: host.defaultAccountId.split(':')[1] ?? 'a' }
      }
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
        agentId: 'spawned-live',
        capabilities: { loadSession: false, sessionCapabilities: {}, promptCapabilities: {} },
        authMethods: []
      }
    case 'acp_new_session': {
      const accountKey = (args?.accountKey as string | undefined) ?? null
      host.tempCarriedAccount = accountKey
      if (accountKey === 'codex:a' && host.defaultAccountId === 'codex:a') {
        // The Bot default moves to B while the temporary session is prepared
        // on A: the commit must keep A instead of reselecting the default.
        host.defaultAccountId = 'codex:b'
      }
      const options = host.includeThoughtOption
        ? [
            modelOptions(host.newSessionModelOptions, host.newSessionCurrentModel),
            thoughtOption('low')
          ]
        : [modelOptions(host.newSessionModelOptions, host.newSessionCurrentModel)]
      return {
        sessionId: 'sess-temp',
        agentId: 'carrier-live',
        modes: null,
        models: null,
        configOptions: options
      }
    }
    case 'acp_set_config_option': {
      const configId = String(args?.configId ?? '')
      const value = String(args?.valueId ?? '')
      return responseOptions(configId, value)
    }
    case 'acp_set_model':
    case 'acp_set_mode':
    case 'acp_set_session_full_access':
    case 'acp_close_session':
    case 'acp_kill_agent':
    case 'acp_dispose_ephemeral_session':
    case 'acp_record_agent_switch':
      return null
    case 'acp_promote_session': {
      if (host.promoteError) throw new Error(host.promoteError)
      const binding = args?.binding as Record<string, unknown> | undefined
      if (host.promoteReturnsBinding && binding) {
        if (host.tempCarriedAccount && binding.accountId !== host.tempCarriedAccount) {
          throw new Error(
            `ROUTE_TARGET_MISMATCH: temporary session carries account ${host.tempCarriedAccount} but the commit requested ${String(binding.accountId)}`
          )
        }
        const committed = { ...binding }
        host.bindings[String(args?.sessionId ?? '')] = committed
        return { sessionBinding: committed }
      }
      return undefined
    }
    case 'acp_send_prompt':
      return { receipt: 'accepted' }
    case 'acp_history_delete':
      return { success: true, data: null }
    default:
      return null
  }
}

import { ChatInputBar } from '@/components/chat/ChatInputBar'
import type { AccountAvailabilitySnapshot } from '@/lib/account-availability'
import type { ModelPool, SessionActiveBinding } from '@/lib/model-pools-api'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const CODEX_A = {
  accountKey: 'codex:a',
  accountId: 'a',
  provider: 'codex',
  agentId: 'codex-acp',
  displayName: 'Codex A',
  status: 'signed_in',
  isDefault: true,
  canCreateSession: true,
  canRoute: true,
  models: [],
  legacyAccountKeys: ['agent:acp-registry:codex-acp', 'agent:codex-acp']
}

const CODEX_B = {
  ...CODEX_A,
  accountKey: 'codex:b',
  accountId: 'b',
  displayName: 'Codex B',
  isDefault: false
}

function availability(accounts: Array<Record<string, unknown>>): AccountAvailabilitySnapshot {
  return { generatedAt: 1, accounts, currentAccounts: {} } as AccountAvailabilitySnapshot
}

const RETRY = { transientRetries: 1, backoffMs: 750, cooldownSecs: 300 }

function singleSlotPool(slot: ModelPool['entries'][number]): ModelPool {
  return { id: 'pool-strict', name: 'Strict route', entries: [slot], retryPolicy: RETRY }
}

interface SeedOptions {
  binding: SessionActiveBinding
  pool: ModelPool
  accounts: Array<Record<string, unknown>>
  modelOptions?: string[]
  currentModel?: string
  thought?: string
  includeThought?: boolean
}

function seed(options: SeedOptions): void {
  const modelIds = options.modelOptions ?? ['model-a', 'model-b']
  const currentModel = options.currentModel ?? 'model-a'
  const includeThought = options.includeThought ?? true
  const sessionId = 's-old'
  const configOptions: Option[] = [
    modelOptions(modelIds, currentModel),
    ...(includeThought ? [thoughtOption(options.thought ?? 'low')] : [])
  ]
  useAcpStore.setState({
    ...FRESH,
    agentConfigs: [{ id: 'codex-config', name: 'Codex', command: 'codex', args: [], env: {} }],
    agentOptionsCache: {},
    sessions: {
      [sessionId]: {
        id: sessionId,
        agentId: 'live-old',
        cwd: 'C:/data/bots/writer',
        projectId: '',
        status: 'active',
        title: 'Bot home',
        activeTurn: false,
        openTurnId: null,
        modes: null,
        models: {
          currentModelId: currentModel,
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId }))
        },
        configOptions,
        lastError: null,
        createdAt: 1,
        replaying: null,
        botSlug: 'writer',
        botHome: true
      } as never
    },
    messages: {
      [sessionId]: [
        {
          id: 'm1',
          role: 'user',
          blocks: [{ type: 'text', text: 'fix the routing bug' }],
          streaming: false,
          timestamp: 1,
          seq: 1
        }
      ] as never
    },
    sessionIndex: [
      {
        id: sessionId,
        agentId: 'live-old',
        agentConfigId: 'codex-config',
        title: 'Bot home',
        cwd: 'C:/data/bots/writer',
        projectId: '',
        createdAt: 1,
        lastActivityAt: 2,
        messageCount: 1,
        lastSeq: 1,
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
        retryPolicy: options.pool.retryPolicy,
        builtIn: true
      },
      options.pool
    ],
    cooldowns: {},
    loaded: true,
    loading: false,
    error: null
  } as never)
  useQuotaStore.setState({
    availability: {
      snapshot: availability(options.accounts),
      loaded: true,
      loading: false,
      error: null
    }
  } as never)
  useSessionBindingsStore.setState({
    bindings: { [sessionId]: { ...options.binding } },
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
  useWorkspaceStore.getState().addAgentChatTab(sessionId)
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

async function clickOnlySlot(): Promise<void> {
  renderComposer()
  await waitFor(() =>
    expect(screen.getByTestId('agent-model-selector-trigger')).toBeInTheDocument()
  )
  fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
  await waitFor(() => expect(screen.getByTestId('pool-slot-switch-0')).toBeInTheDocument())
  fireEvent.click(screen.getByTestId('pool-slot-switch-0'))
}

function tabSessionIds(): string[] {
  const root = useWorkspaceStore.getState().root as {
    tabs?: Array<{ id: string; sessionId?: string }>
  }
  return (root.tabs ?? []).map((tab) => tab.sessionId ?? tab.id)
}

function callsOf(command: string): Array<{ command: string; args?: Record<string, unknown> }> {
  return host.calls.filter((call) => call.command === command)
}

function resetHost(): void {
  host.calls = []
  host.bindings = {}
  host.optionMode = 'normal'
  host.includeThoughtOption = true
  host.newSessionModelOptions = ['model-a', 'model-b']
  host.newSessionCurrentModel = 'model-a'
  host.promoteError = null
  host.promoteReturnsBinding = true
  host.tempCarriedAccount = null
  host.defaultAccountId = 'codex:a'
  host.availability = { generatedAt: 1, accounts: [CODEX_A, CODEX_B], currentAccounts: {} }
}

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  resetHost()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #249 hot-switch strict boundaries', () => {
  it('P0-1: canonicalizes agent:codex-acp before spawn/new/commit and mirrors the host binding without a second write', async () => {
    seed({
      binding: {
        accountId: 'codex:b',
        agentId: 'codex-config',
        modelId: 'model-a',
        thinkingLevel: 'low',
        poolId: 'pool-strict'
      },
      pool: singleSlotPool({
        id: 'slot-alias',
        accountId: 'agent:codex-acp',
        agentId: 'codex-config',
        modelId: 'model-b',
        thinkingLevel: 'low',
        enabled: true,
        requireConfirm: false
      }),
      accounts: [CODEX_A, CODEX_B]
    })
    await clickOnlySlot()
    await waitFor(() => expect(callsOf('acp_promote_session')).toHaveLength(1))
    await waitFor(() =>
      expect(useSessionBindingsStore.getState().bindings['sess-temp']?.accountId).toBe('codex:a')
    )

    const spawn = callsOf('acp_spawn_agent')[0]
    expect(spawn?.args?.accountKey).toBe('codex:a')
    const newSession = callsOf('acp_new_session')[0]
    expect(newSession?.args?.accountKey).toBe('codex:a')
    expect(
      (newSession?.args?.initialRoute as { accountKey?: string } | undefined)?.accountKey
    ).toBe('codex:a')
    const promote = callsOf('acp_promote_session')[0]
    expect(promote?.args?.binding).toMatchObject({
      accountId: 'codex:a',
      agentId: 'codex-config',
      modelId: 'model-b',
      thinkingLevel: 'low'
    })
    // The host default moved to B while the temp session was prepared, yet
    // the canonical A commit matches the real carried account.
    expect(host.defaultAccountId).toBe('codex:b')
    expect(host.tempCarriedAccount).toBe('codex:a')
    expect(callsOf('session_bindings_set')).toHaveLength(0)
    expect(useSessionBindingsStore.getState().bindings['sess-temp']).toMatchObject({
      accountId: 'codex:a',
      agentId: 'codex-config',
      modelId: 'model-b',
      thinkingLevel: 'low'
    })
    expect(useSessionBindingsStore.getState().bindings['s-old']?.accountId).toBe('codex:b')
    await waitFor(() => expect(tabSessionIds()).toEqual(['sess-temp']))
    expect(callsOf('acp_send_prompt')).toHaveLength(1)
  })

  it('P0-1: a drifted host commit rejects and rolls back with zero binding double write', async () => {
    host.promoteError =
      'ROUTE_TARGET_MISMATCH: temporary session carries account codex:a but the commit requested codex:b'
    seed({
      binding: {
        accountId: 'codex:b',
        agentId: 'codex-config',
        modelId: 'model-a',
        thinkingLevel: 'low',
        poolId: 'pool-strict'
      },
      pool: singleSlotPool({
        id: 'slot-alias',
        accountId: 'agent:codex-acp',
        agentId: 'codex-config',
        modelId: 'model-b',
        thinkingLevel: 'low',
        enabled: true,
        requireConfirm: false
      }),
      accounts: [CODEX_A, CODEX_B]
    })
    await clickOnlySlot()
    await waitFor(() => expect(callsOf('acp_promote_session')).toHaveLength(1))
    await waitFor(() => expect(callsOf('acp_dispose_ephemeral_session')).toHaveLength(1))
    await waitFor(() => expect(useAcpStore.getState().sessions['s-old']?.switching).toBeNull())
    expect(callsOf('session_bindings_set')).toHaveLength(0)
    expect(callsOf('acp_record_agent_switch')).toHaveLength(0)
    expect(callsOf('acp_send_prompt')).toHaveLength(0)
    expect(useAcpStore.getState().sessions['sess-temp']).toBeUndefined()
    expect(useSessionBindingsStore.getState().bindings['sess-temp']).toBeUndefined()
    expect(useSessionBindingsStore.getState().bindings['s-old']).toEqual({
      accountId: 'codex:b',
      agentId: 'codex-config',
      modelId: 'model-a',
      thinkingLevel: 'low',
      poolId: 'pool-strict'
    })
    expect(tabSessionIds()).toEqual(['s-old'])
  })

  it('P0-5: same-account hot switch with a missing thought option blocks, restores the original model and writes no binding', async () => {
    host.includeThoughtOption = false
    seed({
      binding: {
        accountId: 'codex:a',
        agentId: 'codex-config',
        modelId: 'model-a',
        poolId: 'pool-strict'
      },
      pool: singleSlotPool({
        id: 'slot-same',
        accountId: 'codex:a',
        agentId: 'codex-config',
        modelId: 'model-b',
        thinkingLevel: 'high',
        enabled: true,
        requireConfirm: false
      }),
      accounts: [CODEX_A, CODEX_B],
      includeThought: false
    })
    await clickOnlySlot()
    await waitFor(() =>
      expect(
        callsOf('acp_set_config_option').some(
          (call) => call.args?.configId === 'model' && call.args?.valueId === 'model-a'
        )
      ).toBe(true)
    )
    const optionCalls = callsOf('acp_set_config_option')
    expect(optionCalls[0]?.args).toMatchObject({ configId: 'model', valueId: 'model-b' })
    expect(optionCalls.at(-1)?.args).toMatchObject({ configId: 'model', valueId: 'model-a' })
    const live = useAcpStore.getState().sessions['s-old']!
    expect(live.models?.currentModelId).toBe('model-a')
    expect(live.configOptions.some((option) => option.category === 'thought_level')).toBe(false)
    expect(callsOf('session_bindings_set')).toHaveLength(0)
    expect(callsOf('acp_promote_session')).toHaveLength(0)
    expect(useSessionBindingsStore.getState().bindings['s-old']).toEqual({
      accountId: 'codex:a',
      agentId: 'codex-config',
      modelId: 'model-a',
      poolId: 'pool-strict'
    })
  })

  it('P0-5: same-account thinking that resets the model is rejected jointly, both originals restored, no binding write', async () => {
    host.optionMode = 'reset-thinking'
    seed({
      binding: {
        accountId: 'codex:a',
        agentId: 'codex-config',
        modelId: 'model-a',
        thinkingLevel: 'low',
        poolId: 'pool-strict'
      },
      pool: singleSlotPool({
        id: 'slot-same',
        accountId: 'codex:a',
        agentId: 'codex-config',
        modelId: 'model-b',
        thinkingLevel: 'high',
        enabled: true,
        requireConfirm: false
      }),
      accounts: [CODEX_A, CODEX_B],
      currentModel: 'model-a',
      thought: 'low'
    })
    await clickOnlySlot()
    await waitFor(() =>
      expect(
        callsOf('acp_set_config_option').some(
          (call) => call.args?.configId === 'thought_level' && call.args?.valueId === 'high'
        )
      ).toBe(true)
    )
    await waitFor(() =>
      expect(
        callsOf('acp_set_config_option').some(
          (call) => call.args?.configId === 'thought_level' && call.args?.valueId === 'low'
        )
      ).toBe(true)
    )
    const live = useAcpStore.getState().sessions['s-old']!
    expect(live.models?.currentModelId).toBe('model-a')
    const thought = live.configOptions.find(
      (option) => option.category === 'thought_level' || option.id === 'thought_level'
    )
    expect(thought?.currentValue).toBe('low')
    expect(callsOf('session_bindings_set')).toHaveLength(0)
    expect(callsOf('acp_promote_session')).toHaveLength(0)
    expect(useSessionBindingsStore.getState().bindings['s-old']).toEqual({
      accountId: 'codex:a',
      agentId: 'codex-config',
      modelId: 'model-a',
      thinkingLevel: 'low',
      poolId: 'pool-strict'
    })
  })

  it('P0-5: cross-session target model missing from a non-empty advertised list blocks and rolls back', async () => {
    host.optionMode = 'keep-model'
    host.newSessionModelOptions = ['model-a']
    seed({
      binding: {
        accountId: 'codex:a',
        agentId: 'codex-config',
        modelId: 'model-a',
        thinkingLevel: 'low',
        poolId: 'pool-strict'
      },
      pool: singleSlotPool({
        id: 'slot-cross',
        accountId: 'codex:b',
        agentId: 'codex-config',
        modelId: 'model-b',
        thinkingLevel: 'low',
        enabled: true,
        requireConfirm: false
      }),
      accounts: [CODEX_A, CODEX_B]
    })
    await clickOnlySlot()
    await waitFor(() =>
      expect(callsOf('acp_dispose_ephemeral_session').length).toBeGreaterThanOrEqual(1)
    )
    await waitFor(() => expect(useAcpStore.getState().sessions['s-old']?.switching).toBeNull())
    expect(callsOf('acp_new_session')).toHaveLength(1)
    expect(callsOf('acp_promote_session')).toHaveLength(0)
    expect(callsOf('session_bindings_set')).toHaveLength(0)
    expect(callsOf('acp_send_prompt')).toHaveLength(0)
    expect(useAcpStore.getState().sessions['s-old']?.status).toBe('active')
    expect(useAcpStore.getState().sessions['sess-temp']).toBeUndefined()
    expect(useSessionBindingsStore.getState().bindings['s-old']).toEqual({
      accountId: 'codex:a',
      agentId: 'codex-config',
      modelId: 'model-a',
      thinkingLevel: 'low',
      poolId: 'pool-strict'
    })
    expect(useSessionBindingsStore.getState().bindings['sess-temp']).toBeUndefined()
    expect(tabSessionIds()).toEqual(['s-old'])
  })
})
