/**
 * Item #256 multi-component integration: real AgentLauncher + real acp-store
 * (no state manager / event bus mocked). Only the Tauri IPC boundary is stubbed.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'

const host = vi.hoisted(() => ({
  invoke: vi.fn(),
  calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
  bindings: {} as Record<string, Record<string, unknown>>,
  rejectNextSpawns: 0,
  sessionCounter: 0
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
import { prepareChatKey, useAcpStore } from '@/stores/acp-store'
import {
  _resetComposerSessionsForTesting,
  composerOptionQueues
} from '@/stores/acp-store/composer-options'
import { FRESH } from '@/stores/acp-store/testkit'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useProjectStore } from '@/stores/project-store'
import { useQuickChatStore } from '@/stores/quick-chat-store'
import { useQuotaStore } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const CONFIG_ID = 'agent-1'
const BOT_FOLDER = 'C:/bots/arch'
const AGENT_CONFIG = {
  id: CONFIG_ID,
  name: 'OpenCode',
  command: 'opencode',
  args: [],
  env: {},
  templateId: 'opencode'
}
const MODES = {
  currentModeId: 'build',
  availableModes: [
    { id: 'build', name: 'Build' },
    { id: 'plan', name: 'Plan' }
  ]
}
const CACHE = {
  models: {
    currentModelId: 'm1',
    availableModels: [{ modelId: 'm1', name: 'Model 1' }]
  },
  modes: MODES,
  configOptions: [],
  updatedAt: 1
}

function decision() {
  return {
    poolId: 'auto',
    slotId: 'slot-1',
    accountKey: 'acct-1',
    agentId: CONFIG_ID,
    providerId: null,
    modelId: null,
    thinkingLevel: null
  }
}

function installHost(): void {
  host.calls = []
  host.bindings = {}
  host.rejectNextSpawns = 0
  host.sessionCounter = 0
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'routing_resolve_initial':
        return decision()
      case 'session_bindings_set': {
        const id = String(args?.sessionId ?? '')
        host.bindings[id] = args?.binding as Record<string, unknown>
        return args?.binding
      }
      case 'session_bindings_get':
        return host.bindings[String(args?.sessionId ?? '')] ?? null
      case 'session_bindings_list':
        return host.bindings
      case 'list_model_pools':
      case 'model_pools_list':
        return [{ id: 'auto', name: 'Auto', entries: [], builtIn: true }]
      case 'provider_cooldown_list':
        return []
      case 'bots_list':
        return []
      case 'bots_file_read':
        return { target: 'SOUL.md', content: '', exists: false, bytes: 0 }
      case 'bots_templates':
      case 'bots_connectors_status':
      case 'skill_list':
      case 'acp_list_agents':
      case 'acp_list_agent_details':
      case 'api_providers_list':
        return []
      case 'bots_connectors_read':
        return { github: { enabled: false, repos: [] }, google: { enabled: false } }
      case 'bots_composio_status':
        return { configured: false, connected: false, apps: [] }
      case 'account_availability_snapshot':
        return { generatedAt: 1, accounts: [], currentAccounts: {} }
      case 'acp_spawn_agent':
        if (host.rejectNextSpawns > 0) {
          host.rejectNextSpawns -= 1
          throw new Error('warm spawn unavailable')
        }
        return {
          agentId: 'live-1',
          capabilities: {
            loadSession: false,
            sessionCapabilities: {},
            promptCapabilities: {}
          },
          authMethods: []
        }
      case 'acp_new_session': {
        host.sessionCounter += 1
        const sessionId = `sess-new-${host.sessionCounter}`
        const route = args?.initialRoute as ReturnType<typeof decision> | undefined
        const binding = route
          ? {
              ...(route.accountKey ? { accountId: route.accountKey } : {}),
              agentId: route.agentId ?? '',
              ...(route.poolId && route.poolId !== 'auto' ? { poolId: route.poolId } : {})
            }
          : null
        if (binding) host.bindings[sessionId] = binding
        return {
          sessionId,
          agentId: 'live-1',
          modes: MODES,
          models: CACHE.models,
          configOptions: [],
          ...(binding ? { sessionBinding: binding } : {})
        }
      }
      case 'acp_send_prompt':
        return { receipt: 'accepted' }
      case 'acp_set_mode':
      case 'acp_set_config_option':
      case 'acp_set_model':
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

function resetStores(): void {
  useAcpStore.setState(FRESH)
  useAcpStore.setState({
    agentConfigs: [AGENT_CONFIG] as never,
    agentStatus: { 'live-bot': 'connected', 'live-1': 'connected', 'live-claim': 'connected' },
    agentOptionsCache: { [CONFIG_ID]: CACHE as never },
    configToLiveAgent: {}
  })
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: true,
    draftHomeByBot: {},
    busySlug: null,
    busyKind: null
  })
  useModelPoolsStore.setState({
    pools: [{ id: 'auto', name: 'Auto', entries: [], builtIn: true }] as never,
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
  useQuickChatStore.setState({ view: { mode: 'closed' } })
  useWorkspaceStore.setState({
    activeProjectId: null,
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
}

function botTarget(home: boolean) {
  return {
    kind: 'bot' as const,
    paneId: 'pane-1',
    slug: 'arch',
    name: 'Arch',
    folderPath: BOT_FOLDER,
    home,
    binding: {
      kind: 'acp' as const,
      agentId: CONFIG_ID,
      providerId: null,
      model: null
    },
    permissionBias: 'same-as-chat' as const
  }
}

function renderBotLauncher(home = false): void {
  render(
    <TooltipProvider>
      <MemoryRouter>
        <AgentLauncher target={botTarget(home)} />
      </MemoryRouter>
    </TooltipProvider>
  )
}

function callsOf(command: string) {
  return host.calls.filter((call) => call.command === command)
}

async function chooseFullAccessFromChip(): Promise<void> {
  const chip = await screen.findByRole('button', { name: /Ask for approval/ })
  fireEvent.click(chip)
  const dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByText('Full access'))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /Full access/ })).toBeInTheDocument()
  )
}

beforeEach(async () => {
  // Let queued composer-options writes from the previous test settle before
  // clearing the in-memory cache; otherwise a late write re-seeds the next
  // test's launcher with the prior test's permission pick.
  while (composerOptionQueues.size > 0) {
    await Promise.allSettled([...composerOptionQueues.values()])
  }
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  installHost()
  _resetComposerSessionsForTesting()
  resetStores()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #256 launcher permission handoff (real AgentLauncher + store)', () => {
  it('carries a pre-launch Full access pick into a fresh Bot session before the first prompt', async () => {
    host.rejectNextSpawns = 1
    renderBotLauncher(false)
    await chooseFullAccessFromChip()
    expect(getComposerValue()).toBe('')
    setComposerValue('hello bot')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => expect(callsOf('acp_send_prompt').length).toBeGreaterThan(0))
    const fullAccess = callsOf('acp_set_session_full_access')
    expect(fullAccess).toHaveLength(1)
    const promptCall = callsOf('acp_send_prompt')[0]
    const promptSession = String(promptCall?.args?.sessionId ?? '')
    expect(promptSession).toMatch(/^sess-new-/)
    expect(fullAccess[0]?.args).toMatchObject({ sessionId: promptSession, enabled: true })
    expect(host.calls.indexOf(fullAccess[0]!)).toBeLessThan(host.calls.indexOf(promptCall!))
    const session = useAcpStore.getState().sessions[promptSession]
    expect(session?.hostFullAccess).toBe(true)
    expect(session?.hostPermissionTier).toBe('full-access')
  })

  it('carries a Quick Chat Full access pick into its first session before the prompt', async () => {
    host.rejectNextSpawns = 1
    useQuickChatStore.setState({ view: { mode: 'launcher', id: 1 } })
    render(
      <TooltipProvider>
        <MemoryRouter>
          <AgentLauncher target={{ kind: 'quick' }} />
        </MemoryRouter>
      </TooltipProvider>
    )
    await chooseFullAccessFromChip()
    setComposerValue('quick chat prompt')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => expect(callsOf('acp_send_prompt').length).toBeGreaterThan(0))
    const promptSession = String(callsOf('acp_send_prompt')[0]?.args?.sessionId ?? '')
    const fullAccess = callsOf('acp_set_session_full_access')
    expect(
      fullAccess.some(
        (call) => call.args?.sessionId === promptSession && call.args?.enabled === true
      )
    ).toBe(true)
    expect(useAcpStore.getState().sessions[promptSession]?.hostFullAccess).toBe(true)
  })

  it('keeps the confirmed permission when a project chat claims its warm prepared session', async () => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'Project', path: '/work', worktrees: [] }] as never,
      activeProjectId: 'p1'
    })
    useWorkspaceStore.setState({
      activeProjectId: 'p1',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
    const key = prepareChatKey(CONFIG_ID, '/work', undefined)
    useAcpStore.setState((s) => ({
      preparedSessions: { ...s.preparedSessions, [key]: 'prep-claim' },
      sessions: {
        ...s.sessions,
        'prep-claim': {
          id: 'prep-claim',
          agentId: 'live-claim',
          cwd: '/work',
          projectId: 'p1',
          status: 'active',
          title: null,
          activeTurn: false,
          openTurnId: null,
          modes: MODES,
          models: CACHE.models,
          configOptions: [],
          hostPermissionTier: 'accept-edits',
          hostFullAccess: false,
          permission: {
            desiredTier: 'accept-edits',
            nativeMode: 'build',
            effectiveTier: 'accept-edits',
            hostOverride: 'accept-edits',
            confirmed: true,
            scope: 'session'
          },
          lastError: null,
          createdAt: 1
        }
      }
    }))
    render(
      <TooltipProvider>
        <MemoryRouter>
          <AgentLauncher target={{ kind: 'pane', paneId: 'pane-1' }} />
        </MemoryRouter>
      </TooltipProvider>
    )
    await screen.findByRole('button', { name: /Accept edits/ })
    setComposerValue('claim warm session')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => expect(callsOf('acp_send_prompt').length).toBeGreaterThan(0))
    const promptSession = String(callsOf('acp_send_prompt')[0]?.args?.sessionId ?? '')
    expect(promptSession).toBe('prep-claim')
    const session = useAcpStore.getState().sessions['prep-claim']
    expect(session?.hostPermissionTier).toBe('accept-edits')
    expect(session?.hostFullAccess).toBe(false)
  })

  it('keeps a warm prepared session’s host permission when a fresh Bot chat starts', async () => {
    const key = prepareChatKey(CONFIG_ID, BOT_FOLDER, undefined, 'arch')
    useAcpStore.setState((s) => ({
      preparedSessions: { ...s.preparedSessions, [key]: 'prep-bot' },
      sessions: {
        ...s.sessions,
        'prep-bot': {
          id: 'prep-bot',
          agentId: 'live-bot',
          cwd: BOT_FOLDER,
          projectId: '',
          status: 'active',
          title: null,
          activeTurn: false,
          openTurnId: null,
          modes: MODES,
          models: CACHE.models,
          configOptions: [],
          hostPermissionTier: 'full-access',
          hostFullAccess: true,
          permission: {
            desiredTier: 'full-access',
            nativeMode: 'build',
            effectiveTier: 'full-access',
            hostOverride: 'full-access',
            confirmed: true,
            scope: 'session'
          },
          lastError: null,
          createdAt: 1
        }
      }
    }))
    renderBotLauncher(false)
    await screen.findByRole('button', { name: /Full access/ })
    setComposerValue('warm handoff')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => expect(callsOf('acp_send_prompt').length).toBeGreaterThan(0))
    const promptSession = String(callsOf('acp_send_prompt')[0]?.args?.sessionId ?? '')
    expect(promptSession).not.toBe('prep-bot')
    const fullAccess = callsOf('acp_set_session_full_access')
    expect(
      fullAccess.some(
        (call) => call.args?.sessionId === promptSession && call.args?.enabled === true
      )
    ).toBe(true)
    expect(useAcpStore.getState().sessions[promptSession]?.hostFullAccess).toBe(true)
  })
})
