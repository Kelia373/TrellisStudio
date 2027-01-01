import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { selectionToEngineBinding } from '@/lib/bot-model-binding'
import { resumePoolCooldown } from '@/lib/model-pools-api'
import { handlePoolTurnFailure } from '@/stores/pool-routing-actions'

const host = vi.hoisted(() => ({
  invoke: vi.fn(),
  bindings: {} as Record<string, Record<string, unknown>>,
  calls: [] as Array<{ command: string; args: Record<string, unknown> | undefined }>,
  newSessionMode: 'opencode' as 'opencode' | 'reject-binding' | 'reject-model',
  sessionId: 'sess-provider',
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
import {
  getComposerValue,
  setComposerValue
} from '@/components/chat/composer/chat-composer-test-helpers'
import type { ApiProviderView } from '@/lib/api-providers'
import type { BotView } from '@/lib/bots-api'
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

const OPENCODE_AGENT = {
  id: 'opencode',
  name: 'OpenCode',
  command: 'opencode',
  args: [],
  env: {},
  templateId: 'opencode'
}

const PROVIDER: ApiProviderView = {
  id: 'apip-1',
  name: 'Relay',
  kind: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-5'],
  defaultModel: 'gpt-5',
  enabled: true,
  agentId: null,
  hasApiKey: true,
  effectiveAgentId: 'opencode',
  compatibleAgentIds: ['opencode', 'codex-acp', 'pi-acp']
}

// Built through the real bot model selector mapping: OpenCode API provider
// bindings are legally `agentId: null` with `providerId` set.
const OPENCODE_BINDING = selectionToEngineBinding(
  { configId: 'opencode', modelId: 'apip-1/gpt-5', thoughtLevel: null },
  [OPENCODE_AGENT],
  [PROVIDER]
)

const BOT: BotView = {
  slug: 'arch',
  name: '架构Bot',
  avatar: null,
  engineBinding: OPENCODE_BINDING,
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

const DECISION_OPENCODE = {
  poolId: 'auto',
  slotId: null,
  accountKey: 'provider:apip-1',
  agentId: 'opencode',
  providerId: 'apip-1',
  modelId: 'gpt-5',
  thinkingLevel: null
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

const POOL_A = {
  id: 'pool-a',
  name: '主力路由池',
  entries: [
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

const AGENT_2 = {
  id: 'agent-2',
  name: 'Agent Two',
  command: 'agent-two',
  args: [],
  env: {},
  templateId: 'codex-acp'
}

const PROVIDER_ACCOUNT = {
  accountKey: 'provider:apip-1',
  accountId: 'apip-1',
  provider: 'api',
  agentId: 'opencode',
  displayName: 'Relay',
  status: 'signed_in',
  isDefault: false,
  canCreateSession: true,
  canRoute: true,
  models: ['gpt-5'],
  legacyAccountKeys: []
}

function installHost(): void {
  host.bindings = {}
  host.calls = []
  host.sessionSeq = 0
  host.lastSessionId = null
  host.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    host.calls.push({ command, args })
    switch (command) {
      case 'routing_resolve_initial': {
        const binding = (args?.request as { binding?: { poolId?: string } } | undefined)?.binding
        return binding?.poolId === 'pool-a' ? DECISION_SLOT2 : DECISION_OPENCODE
      }
      case 'session_bindings_set': {
        const sessionId = String(args?.sessionId ?? '')
        host.bindings[sessionId] = args?.binding as Record<string, unknown>
        return args?.binding
      }
      case 'session_bindings_get':
        return host.bindings[String(args?.sessionId ?? '')] ?? null
      case 'session_bindings_list':
        return host.bindings
      case 'routing_record_failure':
        return { class: 'quota_exhausted', plan: { action: 'exhausted', poolId: 'auto' } }
      case 'provider_cooldown_resume_cooldown':
        return {
          accountKey: args?.accountKey,
          status: 'paused',
          reason: 'manual',
          updatedAt: 2
        }
      case 'model_pools_list':
        return [{ id: 'auto', name: '自动路由', entries: [], builtIn: true }, POOL_A]
      case 'provider_cooldown_list':
        return []
      case 'bots_list':
        return [BOT]
      case 'bots_file_read':
        return { target: 'SOUL.md', content: '# Role\nRead the repo.', exists: true, bytes: 20 }
      case 'bots_templates':
      case 'bots_connectors_status':
        return []
      case 'bots_connectors_read':
        return { github: { enabled: false, repos: [] }, google: { enabled: false } }
      case 'bots_composio_status':
        return { configured: false, connected: false, apps: [] }
      case 'account_availability_snapshot':
        return { generatedAt: 1, accounts: [PROVIDER_ACCOUNT], currentAccounts: {} }
      case 'api_providers_list':
        return [PROVIDER]
      case 'acp_list_agents':
      case 'acp_list_agent_details':
        return []
      case 'acp_spawn_agent':
        return {
          agentId: 'live-agent',
          capabilities: {
            loadSession: false,
            sessionCapabilities: {},
            promptCapabilities: {}
          },
          authMethods: []
        }
      case 'acp_new_session': {
        if (host.newSessionMode === 'reject-binding') {
          throw new Error('ROUTING_BINDING_FAILED: could not persist the initial session binding')
        }
        if (host.newSessionMode === 'reject-model') {
          // The launcher may have a warm prepare in flight beside the launch;
          // every session/new needs its own id (as on the real host) so reaping
          // the warm session cannot delete the launched one.
          const sessionId =
            host.sessionSeq === 0 ? host.sessionId : `${host.sessionId}-${host.sessionSeq + 1}`
          host.sessionSeq += 1
          host.lastSessionId = sessionId
          return {
            sessionId,
            agentId: 'live-agent',
            modes: null,
            models: null,
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select',
                category: 'model',
                currentValue: 'model-1',
                options: [{ value: 'model-1', name: 'Model 1' }]
              },
              {
                id: 'thought_level',
                name: 'Thinking',
                type: 'select',
                category: 'thought_level',
                currentValue: 'low',
                options: [{ value: 'low', name: 'Low' }]
              }
            ]
          }
        }
        const binding = {
          accountId: 'provider:apip-1',
          agentId: 'opencode',
          modelId: 'gpt-5'
        }
        host.bindings[host.sessionId] = binding
        return {
          sessionId: host.sessionId,
          agentId: 'live-opencode',
          modes: null,
          models: null,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              category: 'model',
              currentValue: 'gpt-5',
              options: [
                { value: 'gpt-5', name: 'GPT-5' },
                { value: 'apip-1/gpt-5', name: 'GPT-5' }
              ]
            }
          ],
          sessionBinding: binding
        }
      }
      case 'acp_send_prompt':
        return { receipt: 'accepted' }
      case 'acp_set_model':
      case 'acp_set_config_option':
        if (host.newSessionMode === 'reject-model') {
          throw new Error('model model-2 was rejected by the agent')
        }
        return null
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

function resetStores(bot: BotView = BOT): void {
  useModelPoolsStore.setState({
    pools: [
      { id: 'auto', name: '自动路由', entries: [], retryPolicy: POOL_A.retryPolicy, builtIn: true },
      POOL_A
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
    bots: [bot],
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
      snapshot: { generatedAt: 1, accounts: [PROVIDER_ACCOUNT], currentAccounts: {} },
      error: null
    }
  }))
  useProjectStore.setState({ projects: [], activeProjectId: null })
  useWorkspaceStore.setState({
    activeProjectId: 'bot:arch',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1',
    fullscreenPaneId: null,
    agentLauncherPaneId: null
  })
  useAcpStore.setState({
    agentConfigs: [OPENCODE_AGENT, AGENT_2],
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
}

function renderWelcome(): void {
  render(
    <TooltipProvider>
      <MemoryRouter>
        <BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />
      </MemoryRouter>
    </TooltipProvider>
  )
}

beforeEach(() => {
  ;(window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> }).__TAURI_INTERNALS__ = {}
  localStorage.clear()
  host.newSessionMode = 'opencode'
  host.sessionId = 'sess-provider'
  installHost()
  resetStores()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

describe('Item #244 direct OpenCode provider binding and routed first launch', () => {
  it('maps the real selector pick to agentId:null, mirrors the host binding, and enters 429 handling', async () => {
    expect(OPENCODE_BINDING).toMatchObject({
      kind: 'opencode-api',
      agentId: null,
      providerId: 'apip-1',
      model: 'gpt-5'
    })
    renderWelcome()
    await screen.findByLabelText('Agent prompt')
    setComposerValue('hello direct provider')
    expect(getComposerValue()).toBe('hello direct provider')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => expect(host.bindings['sess-provider']).toBeDefined())
    await waitFor(() => expect(host.calls.some((c) => c.command === 'acp_send_prompt')).toBe(true))
    // The renderer never writes a binding over IPC (no empty-string agentId path).
    expect(host.calls.some((c) => c.command === 'session_bindings_set')).toBe(false)
    const resolveCall = host.calls.find((c) => c.command === 'routing_resolve_initial')
    expect(resolveCall?.args?.request).toMatchObject({
      binding: expect.objectContaining({ kind: 'opencode-api', providerId: 'apip-1' })
    })
    expect(useSessionBindingsStore.getState().bindings['sess-provider']).toMatchObject({
      accountId: 'provider:apip-1',
      agentId: 'opencode',
      modelId: 'gpt-5'
    })

    // A real 429 enters the shared routing failure handler with the persisted
    // provider account key (the old missing-binding bug returned early here).
    await handlePoolTurnFailure('sess-provider', {
      message: '429 Too Many Requests',
      code: null
    })
    const failureCall = host.calls.find((c) => c.command === 'routing_record_failure')
    expect(failureCall?.args?.request).toMatchObject({
      poolId: 'auto',
      currentAccountKey: 'provider:apip-1'
    })
    expect(useSessionBindingsStore.getState().exhausted['sess-provider']).toBeDefined()
  })

  it('pool recovery calls the dedicated resume_cooldown command, never manual resume', async () => {
    const outcome = await resumePoolCooldown('provider:apip-1')
    expect(outcome.ok).toBe(true)
    expect(outcome.data?.status).toBe('paused')
    expect(host.calls.some((c) => c.command === 'provider_cooldown_resume_cooldown')).toBe(true)
    expect(host.calls.some((c) => c.command === 'provider_cooldown_resume')).toBe(false)
  })

  it('never sends the first prompt when the host refuses the binding write', async () => {
    host.newSessionMode = 'reject-binding'
    renderWelcome()
    await screen.findByLabelText('Agent prompt')
    setComposerValue('blocked launch')
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => {
      const placeholder = Object.values(useAcpStore.getState().sessions)[0]
      expect(placeholder?.status).toBe('error')
    })
    expect(host.calls.some((c) => c.command === 'acp_send_prompt')).toBe(false)
    expect(host.calls.some((c) => c.command === 'session_bindings_set')).toBe(false)
  })

  it('does not send the first prompt when the routed target model is rejected', async () => {
    host.newSessionMode = 'reject-model'
    host.sessionId = 'sess-slot2'
    resetStores({
      ...BOT,
      engineBinding: { kind: 'acp', agentId: null, providerId: null, poolId: 'pool-a' }
    })
    renderWelcome()
    await screen.findByLabelText('Agent prompt')
    setComposerValue('rejected target model')
    // A custom-pool bot resolves its route asynchronously; the launch button
    // stays disabled until the route preview is ready.
    await waitFor(() => expect(screen.getByLabelText('Start agent chat')).toBeEnabled())
    fireEvent.click(screen.getByLabelText('Start agent chat'))

    await waitFor(() => {
      const sessionId = host.lastSessionId
      expect(sessionId).toBeTruthy()
      const session = sessionId ? useAcpStore.getState().sessions[sessionId] : undefined
      expect(session?.status).toBe('error')
    })
    expect(host.calls.some((c) => c.command === 'acp_send_prompt')).toBe(false)
    expect(host.calls.some((c) => c.command === 'session_bindings_set')).toBe(false)
  })
})
