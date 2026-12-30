import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// These suites are about selector mechanics, not account activation: keep
// every catalogue entry selectable. Activation filtering has its own suite.
vi.mock('@/components/chat/agent-model-selector/use-activated-agents', () => ({
  useActivatedAgents: () => ({
    loaded: false,
    oauthActiveAgentIds: new Set<string>(),
    apiActiveAgentIds: new Set<string>()
  }),
  filterActivatedAgentEntries: (entries: readonly unknown[]) => [...entries]
}))

import { TooltipProvider } from '@/components/ui/tooltip'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SessionConfigOption } from '@/lib/acp-api'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import {
  armMobileOverlayBackStack,
  pressSystemBack,
  waitForSentinelDepth
} from '@/lib/test-utils/overlay-back-stack'
import { subagentToolCall } from '@/lib/test-utils/subagent'
import { agentReuseKey } from '@/stores/acp-reuse-keys'
import { prepareChatKey } from '@/stores/acp-store/helpers'
import { useOverlayStackStore } from '@/stores/overlay-stack-store'
import { AgentModelSelector, type PhoneSelectorControls } from './AgentModelSelector'
import { createFavoritesStore, memoryFavoritesAdapter } from './favorite-models'
import type { SelectorSource } from './selector-source'
import { AUTO_LOAD_SETTLE_MS } from './use-model-catalog'

// jsdom omits `document.elementFromPoint`; Radix/floating-ui call it while
// positioning the popover. Same stub as ChatInputBar.test.tsx.
if (typeof document.elementFromPoint !== 'function') {
  Object.defineProperty(document, 'elementFromPoint', {
    value: () => null,
    configurable: true,
    writable: true
  })
}

const {
  mockArmAgentSwitch,
  mockSetSwitchPendingOption,
  mockPickModel,
  mockCancelAgentSwitch,
  mockCancelPrompt,
  mockPrepareChat,
  mockCancelPreparedChat,
  mockAuthenticateAgent,
  mockSaveAgentConfig,
  mockInstallAcpAgent,
  mockToastSuccess,
  mockToastError,
  mockResolvedAgents,
  mockIsMobile,
  subscribeListeners,
  acpStateRef,
  mockReplaceEmptyChat
} = vi.hoisted(() => ({
  mockReplaceEmptyChat: vi.fn(async () => {}),
  mockArmAgentSwitch: vi.fn(async (_sessionId: string, _toConfigId: string) => true),
  mockSetSwitchPendingOption: vi.fn(async () => {}),
  mockCancelAgentSwitch: vi.fn(),
  mockPickModel: vi.fn(async (_sessionId: string, _modelId: string, _values?: unknown) => {}),
  mockCancelPrompt: vi.fn(async () => {}),
  mockPrepareChat: vi.fn(),
  mockCancelPreparedChat: vi.fn(),
  mockAuthenticateAgent: vi.fn(async () => {}),
  mockSaveAgentConfig: vi.fn(async (_config: StoredAgentConfig) => {}),
  mockInstallAcpAgent: vi.fn(async () => ({ command: 'opencode', args: ['acp'] })),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockResolvedAgents: { current: [] as readonly SupportedAcpAgentEntry[] },
  mockIsMobile: { current: false },
  // `waitForTurnClear` subscribes with (state, prevState); tests fire it.
  subscribeListeners: { current: new Set<(s: unknown, prev: unknown) => void>() },
  acpStateRef: {
    current: {} as Record<string, unknown>
  }
}))

vi.mock('sonner', () => ({ toast: { success: mockToastSuccess, error: mockToastError } }))

vi.mock('@/stores/acp-store', async () => {
  const { agentReuseKey } =
    await vi.importActual<typeof import('@/stores/acp-reuse-keys')>('@/stores/acp-reuse-keys')
  const state = () => ({
    ...acpStateRef.current,
    authenticateAgent: mockAuthenticateAgent,
    cancelPreparedChat: mockCancelPreparedChat,
    // Like the store: a successful arm records the switch target on the chat.
    armAgentSwitch: async (sessionId: string, toConfigId: string) => {
      const armed = await mockArmAgentSwitch(sessionId, toConfigId)
      if (armed) {
        const sessions = (acpStateRef.current.sessions ?? {}) as Record<string, object>
        acpStateRef.current = {
          ...acpStateRef.current,
          sessions: {
            ...sessions,
            [sessionId]: { ...sessions[sessionId], switching: { toConfigId } }
          }
        }
      }
      return armed
    },
    setSwitchPendingOption: mockSetSwitchPendingOption,
    pickModel: mockPickModel,
    cancelAgentSwitch: mockCancelAgentSwitch,
    cancelPrompt: mockCancelPrompt,
    prepareChat: mockPrepareChat,
    saveAgentConfig: mockSaveAgentConfig
  })
  const useAcpStore = (selector: (s: Record<string, unknown>) => unknown) => selector(state())
  useAcpStore.getState = state
  useAcpStore.subscribe = (listener: (s: unknown, prev: unknown) => void) => {
    subscribeListeners.current.add(listener)
    return () => {
      subscribeListeners.current.delete(listener)
    }
  }
  return { useAcpStore, agentReuseKey }
})

vi.mock('@/components/chat/new-chat/open-new-chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/chat/new-chat/open-new-chat')>()),
  replaceEmptyChat: mockReplaceEmptyChat
}))

vi.mock('@/stores/acp-store/model-catalog', () => ({ readModelCatalog: async () => null }))

vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useResolvedSupportedAcpAgents: () => mockResolvedAgents.current
}))

vi.mock('@/lib/acp-api', () => ({ acpApi: { installAcpAgent: mockInstallAcpAgent } }))

// Mock persistenceApi so the rejected-option-values record tests (and any
// other persistence traffic) never touch the Tauri plugin-store transport.
const { mockPersistenceApi } = vi.hoisted(() => ({
  mockPersistenceApi: {
    read: vi.fn(async () => ({ success: false })),
    write: vi.fn(async () => ({ success: true })),
    writeDebounced: vi.fn(async () => ({ success: true })),
    delete: vi.fn(async () => ({ success: true }))
  }
}))
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return { ...actual, persistenceApi: mockPersistenceApi }
})

const { mockLogFrontendError } = vi.hoisted(() => ({
  mockLogFrontendError: vi.fn(async () => {})
}))
vi.mock('@/lib/log-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/log-api')>()),
  logFrontendError: mockLogFrontendError
}))

vi.mock('@/hooks/use-mobile-web-shell', () => ({ useMobileWebShell: () => mockIsMobile.current }))

const CURSOR: StoredAgentConfig = {
  id: 'acp-registry:cursor',
  configId: 'acp-registry:cursor',
  name: 'Cursor',
  command: 'cursor-agent',
  args: [],
  env: {},
  allowTerminal: false,
  templateId: 'cursor'
}

/** A ready custom agent whose registry configId differs from its stored id. */
const CLAUDE: StoredAgentConfig = {
  id: 'custom-abc12345',
  configId: 'acp-registry:claude-acp',
  name: 'Claude Agent',
  command: 'claude',
  args: [],
  env: {},
  allowTerminal: false
}

function readyEntry(config: StoredAgentConfig): SupportedAcpAgentEntry {
  return {
    id: config.id,
    configId: config.configId ?? config.id,
    agent: { id: config.id, name: config.name, version: '', description: '', distribution: {} },
    config,
    status: 'ready',
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null
  }
}

function installEntry(status: SupportedAcpAgentEntry['status'] = 'install-required') {
  return {
    id: 'opencode',
    configId: 'acp-registry:opencode',
    agent: {
      id: 'opencode',
      name: 'OpenCode',
      version: '1.0.0',
      description: '',
      distribution: {}
    },
    config: null,
    status,
    install:
      status === 'install-required'
        ? {
            kind: 'archive' as const,
            archiveUrl: 'https://example.com/oc.tgz',
            cmd: './opencode',
            args: ['acp'],
            env: {}
          }
        : null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: status === 'manual-install' ? 'Install it from the vendor site' : null
  } as SupportedAcpAgentEntry
}

const CLAUDE_MODELS = {
  models: {
    currentModelId: 'opus',
    availableModels: [
      { modelId: 'opus', name: 'Claude Opus' },
      { modelId: 'haiku', name: 'Claude Haiku' }
    ]
  },
  modes: null,
  configOptions: [],
  updatedAt: 1
}

const BACKGROUND_LAUNCH = {
  'session-1': [subagentToolCall({ background: true }, { toolCallId: 'bg-1', status: 'completed' })]
}

function seed(
  entries: readonly SupportedAcpAgentEntry[] = [],
  session: Record<string, unknown> = {}
): void {
  mockResolvedAgents.current = entries
  acpStateRef.current = {
    agentConfigs: [CURSOR, ...entries.flatMap((e) => (e.config ? [e.config] : []))],
    sessions: {
      'session-1': {
        agentId: 'agent-1',
        cwd: '/work',
        projectId: 'p1',
        switching: null,
        ...session
      }
    },
    configToLiveAgent: { 'acp-registry:cursor\0/work': 'agent-1' },
    sessionIndex: [],
    // A started chat: a pick on another agent arms the switch for the next send.
    messages: { 'session-1': [{ id: 'm1', role: 'user', blocks: [] }] },
    promptQueues: {},
    pendingPermissions: {},
    pendingQuestions: {},
    launchingSessionIds: {},
    pendingSignIn: {},
    preparedSessions: {},
    preparingChatKeys: {},
    prepareChatErrors: {},
    agentOptionsCache: {}
  }
}

function option(
  id: string,
  name: string,
  category: string,
  currentValue: string,
  options: Array<{ value: string; name: string }>
): SessionConfigOption {
  return { id, name, category, type: 'select', currentValue, options }
}

function selector(
  overrides: Partial<Parameters<typeof AgentModelSelector>[0]> = {}
): React.JSX.Element {
  return (
    <AgentModelSelector
      sessionId="session-1"
      disabled={false}
      busy={false}
      modelOption={option('model', 'Model', 'model', 'opus', [
        { value: 'opus', name: 'Opus 5.5' },
        { value: 'sonnet', name: 'Sonnet 5.5' }
      ])}
      modelSource="config"
      thoughtLevel={option('reasoning', 'Effort', 'thought_level', 'high', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' }
      ])}
      fastMode={option('fast_mode', 'Fast Mode', 'other', 'off', [
        { value: 'on', name: 'On' },
        { value: 'off', name: 'Off' }
      ])}
      agentTemplateId="cursor"
      agentIcon={null}
      genericOptions={[]}
      onSetConfig={vi.fn()}
      onSetModel={vi.fn()}
      {...overrides}
    />
  )
}

function renderSelector(
  overrides: Partial<Parameters<typeof AgentModelSelector>[0]> = {}
): ReturnType<typeof render> {
  return render(selector(overrides), { wrapper: TooltipProvider })
}

function open(): void {
  fireEvent.click(screen.getByTestId('agent-model-selector-trigger'))
}

beforeEach(() => {
  vi.clearAllMocks()
  subscribeListeners.current.clear()
  mockIsMobile.current = false
  seed()
})

afterEach(() => cleanup())

describe('AgentModelSelector agent capabilities', () => {
  const advertised = {
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true }
  }

  function seedAgent(capabilities: unknown): void {
    acpStateRef.current = {
      ...acpStateRef.current,
      agents: { 'agent-1': { id: 'agent-1', capabilities } }
    }
  }

  async function tooltipOnFocus(row: HTMLElement): Promise<string | null> {
    act(() => row.focus())
    const tip = await screen.findByRole('tooltip').catch(() => null)
    return tip?.textContent ?? null
  }

  it('puts what the chat agent advertises in its model tooltips, not under its options', async () => {
    seedAgent(advertised)
    renderSelector()
    open()

    expect(screen.queryByText(/Accepts/)).toBeNull()
    expect(await tooltipOnFocus(screen.getByRole('button', { name: 'Opus 5.5' }))).toBe(
      'Accepts: Text · Images · Embedded context\nMCP servers: stdio · HTTP'
    )
  })

  it('keeps the model description above the capabilities', async () => {
    seedAgent({ mcpCapabilities: { sse: true } })
    renderSelector({
      modelOption: {
        ...option('model', 'Model', 'model', 'opus', []),
        options: [{ value: 'opus', name: 'Opus 5.5', description: 'Most capable' }]
      }
    })
    open()

    expect(await tooltipOnFocus(screen.getByRole('button', { name: 'Opus 5.5' }))).toBe(
      'Most capable\n\nMCP servers: stdio · SSE'
    )
  })

  it('leaves the tooltip off for an agent that advertised no capabilities', async () => {
    seedAgent(null)
    renderSelector()
    open()

    expect(await tooltipOnFocus(screen.getByRole('button', { name: 'Opus 5.5' }))).not.toContain(
      'Accepts'
    )
  })

  it('shows the capabilities under the message when the chat agent gives no model choice', () => {
    seedAgent(advertised)
    renderSelector({ modelOption: null })
    open()

    const message = screen.getByText('This agent gives no model choice.').closest('[role="status"]')
    expect(message).toHaveTextContent(
      'This agent gives no model choice.Accepts: Text · Images · Embedded context MCP servers: stdio · HTTP'
    )
  })

  it("never puts the chat agent profile on another agent's models", async () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    seedAgent(advertised)
    renderSelector()
    open()

    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))

    expect(
      await tooltipOnFocus(screen.getByRole('button', { name: 'Claude Haiku' }))
    ).not.toContain('Accepts')
  })

  it('with a switch armed, leaves the profile off the armed agent models', async () => {
    seed([readyEntry(CLAUDE)], { switching: { toConfigId: CLAUDE.id } })
    seedAgent(advertised)
    renderSelector()
    open()

    expect(screen.getByRole('tab', { name: 'Claude Agent' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(await tooltipOnFocus(screen.getByRole('button', { name: 'Opus 5.5' }))).not.toContain(
      'Accepts'
    )
  })

  it('keeps the tooltip on the chat agent models in search results', async () => {
    seedAgent(advertised)
    renderSelector()
    open()
    fireEvent.change(screen.getByLabelText('Search models and agents'), {
      target: { value: 'opus' }
    })

    const results = screen.getByTestId('selector-list')
    expect(await tooltipOnFocus(within(results).getByRole('button', { name: /^Opus 5\.5/ }))).toBe(
      'Accepts: Text · Images · Embedded context\nMCP servers: stdio · HTTP'
    )
  })
})

describe('AgentModelSelector agent tabs (switch logic moved from AgentSwitchPicker)', () => {
  it('moves an empty chat to the other agent at once, with no armed switch', async () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.messages = { 'session-1': [] }
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()

    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    expect(screen.getByText(/Starts this chat on Claude Agent\.?/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))

    await waitFor(() => {
      expect(mockReplaceEmptyChat).toHaveBeenCalledWith(
        'session-1',
        CLAUDE.id,
        expect.objectContaining({ modelId: 'haiku' })
      )
    })
    expect(mockArmAgentSwitch).not.toHaveBeenCalled()
  })

  it('arms by the STORE id with the model chosen on another tab', async () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()

    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    expect(screen.getByText(/Switches to Claude Agent on the next send/)).toBeInTheDocument()
    // The old footer and English "Choose a model…" hint are gone.
    expect(screen.queryByTestId('selector-footer')).toBeNull()
    expect(screen.queryByText(/Choose a model to set/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))
    // The panel stays open so effort and Fast can be set for the new agent.
    expect(screen.getByTestId('agent-model-selector-panel')).toBeInTheDocument()

    await waitFor(() => {
      expect(mockArmAgentSwitch).toHaveBeenCalledWith('session-1', CLAUDE.id)
    })
    await waitFor(() => {
      expect(mockSetSwitchPendingOption).toHaveBeenCalledWith('session-1', { modelId: 'haiku' })
    })
  })

  it("arms a model picked on another tab with that model's saved values", async () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    mockPersistenceApi.read.mockImplementation(async (key: string) =>
      key === `agents/composer-options/${CLAUDE.id}`
        ? {
            success: true,
            data: { modelId: 'opus', modelValues: { haiku: { effort: 'low' } } }
          }
        : { success: false }
    )
    try {
      renderSelector()
      open()
      fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
      fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))

      await waitFor(() => {
        expect(mockSetSwitchPendingOption).toHaveBeenCalledWith('session-1', {
          modelId: 'haiku',
          configValues: { effort: 'low' }
        })
      })
    } finally {
      mockPersistenceApi.read.mockImplementation(async () => ({ success: false }))
    }
  })

  it("arms another agent's favorite with its snapshot", async () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    const favoritesStore = createFavoritesStore(memoryFavoritesAdapter())
    await favoritesStore.set(
      { configId: CLAUDE.id, modelId: 'haiku', options: { effort: 'max' } },
      true
    )
    renderSelector({ v2PanelProps: { favoritesStore } })
    open()

    const favorites = await screen.findByRole('group', { name: 'Favorites' })
    fireEvent.click(within(favorites).getByRole('button', { name: /Claude Haiku · Max/ }))

    await waitFor(() => {
      expect(mockSetSwitchPendingOption).toHaveBeenCalledWith('session-1', {
        modelId: 'haiku',
        configValues: { effort: 'max' }
      })
    })
  })

  it("with a switch armed, a model of the chat's own agent drops the switch and picks it with its values", async () => {
    seed([readyEntry(CURSOR), readyEntry(CLAUDE)], {
      switching: { toConfigId: CLAUDE.id },
      models: {
        currentModelId: 'c1',
        availableModels: [
          { modelId: 'c1', name: 'Cursor One' },
          { modelId: 'c2', name: 'Cursor Two' }
        ]
      },
      configOptions: []
    })
    const cursorModels = {
      currentModelId: 'c1',
      availableModels: [
        { modelId: 'c1', name: 'Cursor One' },
        { modelId: 'c2', name: 'Cursor Two' }
      ]
    }
    acpStateRef.current.agentOptionsCache = {
      [CLAUDE.id]: CLAUDE_MODELS,
      [CURSOR.id]: { models: cursorModels, modes: null, configOptions: [], updatedAt: 1 }
    }
    const favoritesStore = createFavoritesStore(memoryFavoritesAdapter())
    await favoritesStore.set(
      { configId: CURSOR.id, modelId: 'c2', options: { effort: 'low' } },
      true
    )
    renderSelector({ v2PanelProps: { favoritesStore } })
    open()

    const favorites = await screen.findByRole('group', { name: 'Favorites' })
    fireEvent.click(within(favorites).getByRole('button', { name: /Cursor Two · Low/ }))

    expect(mockCancelAgentSwitch).toHaveBeenCalledWith('session-1')
    expect(mockPickModel).toHaveBeenCalledWith('session-1', 'c2', { effort: 'low' })
  })

  it('does not save a model pick when the store rejects the arm', async () => {
    mockArmAgentSwitch.mockResolvedValueOnce(false)
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))

    await waitFor(() => expect(mockArmAgentSwitch).toHaveBeenCalled())
    expect(mockSetSwitchPendingOption).not.toHaveBeenCalled()
  })

  it('starts the agent silently when no model list is known', async () => {
    seed([readyEntry(CLAUDE)])
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))

    expect(screen.getByText('Loading Claude Agent models…')).toBeInTheDocument()
    await waitFor(() => {
      expect(mockPrepareChat).toHaveBeenCalledWith(CLAUDE.id, '/work', undefined, 'p1', {
        silent: true
      })
    })
  })

  it('v2: arrowing across agent tabs starts only the agent it stops on', async () => {
    const others = ['gemini', 'codex', 'amp'].map((id) =>
      readyEntry({ ...CLAUDE, id: `custom-${id}`, configId: `acp-registry:${id}`, name: id })
    )
    seed(others)
    renderSelector()
    open()
    // Let the saved-list reads settle, so an open tab may start its agent at once.
    await act(async () => {})
    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(4)
    tabs[0]?.focus()
    for (const tab of tabs.slice(0, -1)) fireEvent.keyDown(tab, { key: 'ArrowRight' })
    expect(tabs[3]).toHaveAttribute('aria-selected', 'true')

    await waitFor(() => expect(mockPrepareChat).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, AUTO_LOAD_SETTLE_MS))
    // V2 tabs run A to Z, so the last tab is whichever name sorts last.
    const last = others.find((e) => e.config?.name === tabs[3]?.getAttribute('aria-label'))
    expect(last).toBeDefined()
    expect(mockPrepareChat.mock.calls.map(([configId]) => configId)).toEqual([last?.config?.id])
  })

  it('busy turn: Cancel turn and switch runs cancel → wait → arm with the model', async () => {
    seed([readyEntry(CLAUDE)], { activeTurn: true, openTurnId: 'turn-1' })
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))

    expect(screen.getByTestId('agent-switch-busy')).toHaveTextContent(
      'Cursor is working on a turn.'
    )
    fireEvent.click(screen.getByTestId('agent-switch-cancel-then-switch'))

    await waitFor(() => expect(mockCancelPrompt).toHaveBeenCalledWith('session-1'))
    expect(mockArmAgentSwitch).not.toHaveBeenCalled()

    const prev = acpStateRef.current.sessions
    acpStateRef.current.sessions = {
      'session-1': { agentId: 'agent-1', cwd: '/work', projectId: 'p1', switching: null }
    }
    for (const listener of subscribeListeners.current) {
      listener({ sessions: acpStateRef.current.sessions }, { sessions: prev })
    }

    await waitFor(() => {
      expect(mockArmAgentSwitch).toHaveBeenCalledWith('session-1', CLAUDE.id)
    })
    await waitFor(() => {
      expect(mockSetSwitchPendingOption).toHaveBeenCalledWith('session-1', { modelId: 'haiku' })
    })
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('Wait closes the panel and cancels or arms nothing', async () => {
    seed([readyEntry(CLAUDE)], { activeTurn: true, openTurnId: 'turn-1' })
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))
    fireEvent.click(within(screen.getByTestId('agent-switch-busy')).getByText('Wait'))

    await waitFor(() => {
      expect(screen.queryByTestId('agent-model-selector-panel')).not.toBeInTheDocument()
    })
    expect(mockCancelPrompt).not.toHaveBeenCalled()
    expect(mockArmAgentSwitch).not.toHaveBeenCalled()
  })

  it('tells onOpenChange when the panel closes itself', async () => {
    seed([readyEntry(CLAUDE)], { activeTurn: true, openTurnId: 'turn-1' })
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    const onOpenChange = vi.fn()
    renderSelector({ onOpenChange })
    open()
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))
    fireEvent.click(within(screen.getByTestId('agent-switch-busy')).getByText('Wait'))

    await waitFor(() => {
      expect(screen.queryByTestId('agent-model-selector-panel')).not.toBeInTheDocument()
    })
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it.each([
    ['queued prompts', { promptQueues: { 'session-1': [{ id: 'q1' }] } }, {}],
    ['a launching chat', { launchingSessionIds: { 'session-1': true } }, {}],
    [
      'a pending browser sign-in',
      { pendingSignIn: { 'agent-1': { kind: 'browser', url: 'https://x' } } },
      {}
    ],
    [
      'an active turn with a queued prompt',
      { promptQueues: { 'session-1': [{ id: 'q1' }] } },
      { activeTurn: true, openTurnId: 'turn-1' }
    ],
    ['a background subagent after the turn', { toolCalls: BACKGROUND_LAUNCH }, {}],
    [
      'an active turn with a background subagent',
      { toolCalls: BACKGROUND_LAUNCH },
      { activeTurn: true, openTurnId: 'turn-1' }
    ]
  ])('wait-only busy (%s): only Wait, no cancel-then-switch', (_name, state, session) => {
    seed([readyEntry(CLAUDE)], session)
    Object.assign(acpStateRef.current, state)
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Agent' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude Haiku' }))

    expect(screen.getByTestId('agent-switch-busy')).toHaveTextContent(/This chat is busy/)
    expect(screen.queryByTestId('agent-switch-cancel-then-switch')).not.toBeInTheDocument()
    expect(mockArmAgentSwitch).not.toHaveBeenCalled()
  })

  it('installs an agent from the More list: install → save → success toast', async () => {
    seed([readyEntry(CLAUDE), installEntry()])
    // OpenCode is not ready, so it sits behind More, not in the track.
    renderSelector()
    open()

    fireEvent.click(screen.getByRole('tab', { name: 'More agents' }))
    fireEvent.click(screen.getByTestId('selector-agent-acp-registry:opencode'))
    expect(screen.getByText('OpenCode is not installed')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('agent-install-acp-registry:opencode'))

    await waitFor(() => expect(mockInstallAcpAgent).toHaveBeenCalledWith('opencode'))
    await waitFor(() => expect(mockSaveAgentConfig).toHaveBeenCalled())
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('OpenCode installed'))
    expect(mockArmAgentSwitch).not.toHaveBeenCalled()
  })

  it('toasts on an install failure', async () => {
    mockInstallAcpAgent.mockRejectedValueOnce(new Error('network down'))
    seed([readyEntry(CLAUDE), installEntry()])
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'More agents' }))
    fireEvent.click(screen.getByTestId('selector-agent-acp-registry:opencode'))
    fireEvent.click(screen.getByTestId('agent-install-acp-registry:opencode'))

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith('Failed to install OpenCode: Error: network down')
    })
    expect(mockSaveAgentConfig).not.toHaveBeenCalled()
  })

  it('shows the reason and no install button for a manual-install agent', () => {
    seed([readyEntry(CLAUDE), installEntry('manual-install')])
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'More agents' }))
    fireEvent.click(screen.getByTestId('selector-agent-acp-registry:opencode'))

    expect(screen.getByText('Install it from the vendor site')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-install-acp-registry:opencode')).not.toBeInTheDocument()
  })
})

function stableMarkup(html: string): string {
  return html.replace(/:r[0-9a-z]+:/g, ':id:').replace(/radix-[:\w-]+/g, 'radix-id')
}

describe('desktop: signing in to another agent from its tab', () => {
  const CODEX: StoredAgentConfig = {
    id: 'custom-codex',
    configId: 'acp-registry:codex-acp',
    name: 'Codex',
    command: 'codex-acp',
    args: [],
    env: {},
    allowTerminal: false
  }
  const CODEX_KEY = prepareChatKey(CODEX.id, '/work', undefined)

  /** codex-acp signed out: three sign-in methods, so the silent read failed on multi-auth. */
  function seedSignedOutCodex(): void {
    seed([readyEntry(CODEX)])
    acpStateRef.current.configToLiveAgent = {
      ...(acpStateRef.current.configToLiveAgent as Record<string, string>),
      [agentReuseKey(CODEX.id, '/work', 'p1')]: 'agent-codex'
    }
    acpStateRef.current.agents = {
      'agent-codex': {
        id: 'agent-codex',
        capabilities: {},
        authMethods: [
          { id: 'api-key', name: 'API key', type: 'agent' },
          { id: 'chat-gpt', name: 'ChatGPT', type: 'agent' },
          { id: 'chat-gpt-device-code', name: 'ChatGPT (device code)', type: 'agent' }
        ]
      }
    }
    acpStateRef.current.prepareChatErrors = {
      [CODEX_KEY]: {
        category: 'multi-auth',
        label: 'Multiple sign-in methods',
        detail: 'This agent advertises multiple sign-in methods.'
      }
    }
  }

  it('offers its sign-in methods, signs in with ChatGPT, then reads its models again', async () => {
    seedSignedOutCodex()
    let finishSignIn: () => void = () => {}
    mockAuthenticateAgent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSignIn = resolve
        })
    )
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))

    expect(screen.getByText('Could not load Codex models.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'API key' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'ChatGPT (device code)' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'ChatGPT' }))

    expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-codex', 'chat-gpt')
    expect(await screen.findByRole('button', { name: 'Signing in with ChatGPT…' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'API key' })).toBeNull()
    expect(mockPrepareChat).not.toHaveBeenCalled()

    await act(async () => finishSignIn())
    expect(mockCancelPreparedChat).toHaveBeenCalledWith(CODEX_KEY)
    expect(mockPrepareChat).toHaveBeenCalledWith(CODEX.id, '/work', undefined, 'p1', {
      silent: true
    })
  })

  it('keeps the methods and reads nothing again when the sign-in fails', async () => {
    seedSignedOutCodex()
    mockAuthenticateAgent.mockRejectedValueOnce(new Error('Sign-in was cancelled'))
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))
    fireEvent.click(screen.getByRole('button', { name: 'API key' }))

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Sign-in was cancelled'))
    expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-codex', 'api-key')
    expect(screen.getByRole('button', { name: 'ChatGPT' })).toBeEnabled()
    expect(mockPrepareChat).not.toHaveBeenCalled()
  })

  it('signs in with a typed API key, then reads its models again, and never logs the key', async () => {
    const apiKey = 'sk-termul-test-not-real'
    seedSignedOutCodex()
    const agent = (acpStateRef.current.agents as Record<string, { authMethods: unknown[] }>)[
      'agent-codex'
    ]
    agent.authMethods = [
      { id: 'api-key', name: 'API key', type: 'agent', takesApiKey: true },
      { id: 'chat-gpt', name: 'ChatGPT', type: 'agent' }
    ]
    renderSelector()
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }))

    const input = screen.getByLabelText('Key for API key')
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.change(input, { target: { value: apiKey } })
    fireEvent.click(screen.getByRole('button', { name: 'API key' }))

    await waitFor(() =>
      expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-codex', 'api-key', { apiKey })
    )
    await waitFor(() => expect(mockCancelPreparedChat).toHaveBeenCalledWith(CODEX_KEY))
    expect(mockPrepareChat).toHaveBeenCalledWith(CODEX.id, '/work', undefined, 'p1', {
      silent: true
    })
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'agentSignIn.authenticate' })
    )
    expect(JSON.stringify(mockLogFrontendError.mock.calls)).not.toContain(apiKey)
  })
})

describe('desktop: setting up a Needs setup agent from the picker (#1949)', () => {
  /** Ready on the host (npx), but its config is not stored: the chat cannot arm it yet. */
  const GEMINI: StoredAgentConfig = {
    id: 'acp-registry:gemini',
    configId: 'acp-registry:gemini',
    name: 'Gemini CLI',
    command: 'npx',
    args: ['@google/gemini-cli', '--experimental-acp'],
    env: {},
    allowTerminal: false,
    templateId: 'gemini'
  }
  const GEMINI_KEY = prepareChatKey(GEMINI.id, '/work', undefined)
  const GEMINI_MODELS = {
    models: {
      currentModelId: 'pro',
      availableModels: [
        { modelId: 'pro', name: 'Gemini Pro' },
        { modelId: 'flash', name: 'Gemini Flash' }
      ]
    },
    modes: null,
    configOptions: [],
    updatedAt: 1
  }

  beforeEach(() => {
    seed([readyEntry(CLAUDE), { ...readyEntry(GEMINI), id: 'gemini' }])
    acpStateRef.current.agentConfigs = [CURSOR, CLAUDE]
  })

  function patchStore(patch: Record<string, unknown>): void {
    acpStateRef.current = { ...acpStateRef.current, ...patch }
  }

  /** The store keeps what `saveAgentConfig` saves, as the real one does. */
  function storeSavedConfigs(): void {
    mockSaveAgentConfig.mockImplementation(async (config: StoredAgentConfig) => {
      const configs = acpStateRef.current.agentConfigs as StoredAgentConfig[]
      acpStateRef.current = { ...acpStateRef.current, agentConfigs: [...configs, config] }
    })
  }

  /** Open the picker, then Gemini CLI from More's "Needs setup" group. */
  function openSetup(): HTMLElement {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'More agents' }))
    const group = within(screen.getByRole('tabpanel', { name: 'More agents' })).getByRole('group', {
      name: 'Needs setup'
    })
    fireEvent.click(within(group).getByRole('button', { name: 'Gemini CLI' }))
    return screen.getByTestId('panel-agent-setup')
  }

  it('saves, starts, signs in, then shows its models and arms the model picked', async () => {
    let finishSave: () => void = () => {}
    mockSaveAgentConfig.mockImplementationOnce(
      (config: StoredAgentConfig) =>
        new Promise<void>((resolve) => {
          finishSave = () => {
            const configs = acpStateRef.current.agentConfigs as StoredAgentConfig[]
            acpStateRef.current = { ...acpStateRef.current, agentConfigs: [...configs, config] }
            resolve()
          }
        })
    )
    const { rerender } = renderSelector()
    const setup = openSetup()
    expect(setup).toHaveAttribute('data-phase', 'confirm')
    expect(within(setup).getByRole('heading', { name: 'Set up Gemini CLI' })).toBeInTheDocument()
    const runsWith = within(setup).getByText('Runs with npx.')
    expect(runsWith).toHaveAttribute('title', 'npx')
    expect(runsWith).toHaveClass('max-w-full', 'truncate')

    // A browser focuses a pressed button; jsdom needs the focus itself.
    const setUp = within(setup).getByRole('button', { name: 'Set up Gemini CLI' })
    setUp.focus()
    fireEvent.click(setUp)
    expect(mockSaveAgentConfig).toHaveBeenCalledWith(GEMINI)
    expect(setup).toHaveAttribute('data-phase', 'saving')
    expect(within(setup).getByRole('button', { name: 'Setting up…' })).toBeDisabled()
    // The pressed button is gone and the busy phase has no action: Back holds focus.
    expect(within(setup).getByRole('button', { name: 'Back to agents' })).toHaveFocus()

    await act(async () => finishSave())
    await waitFor(() =>
      expect(mockPrepareChat).toHaveBeenCalledWith(GEMINI.id, '/work', undefined, 'p1', {
        silent: true
      })
    )
    expect(setup).toHaveAttribute('data-phase', 'starting')
    expect(within(setup).getByRole('heading', { name: 'Starting Gemini CLI' })).toBeInTheDocument()

    patchStore({
      prepareChatErrors: {
        [GEMINI_KEY]: {
          category: 'auth',
          label: 'Authentication required',
          detail: 'Gemini needs you to sign in.'
        }
      },
      configToLiveAgent: {
        ...(acpStateRef.current.configToLiveAgent as Record<string, string>),
        [agentReuseKey(GEMINI.id, '/work', 'p1')]: 'agent-gemini'
      },
      agents: {
        'agent-gemini': {
          authMethods: [{ id: 'oauth-personal', name: 'Log in with Google', type: 'agent' }]
        }
      }
    })
    rerender(selector())

    expect(setup).toHaveAttribute('data-phase', 'sign-in')
    expect(
      within(setup).getByRole('heading', { name: 'Sign in to Gemini CLI' })
    ).toBeInTheDocument()
    expect(within(setup).getByText('Gemini needs you to sign in.')).toBeInTheDocument()
    // Focus parked on Back moves on to the sign-in, so Enter signs in instead of leaving.
    expect(within(setup).getByRole('button', { name: 'Log in with Google' })).toHaveFocus()
    fireEvent.click(within(setup).getByRole('button', { name: 'Log in with Google' }))
    await waitFor(() =>
      expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-gemini', 'oauth-personal')
    )
    await waitFor(() => expect(mockCancelPreparedChat).toHaveBeenCalledWith(GEMINI_KEY))
    expect(mockPrepareChat).toHaveBeenLastCalledWith(GEMINI.id, '/work', undefined, 'p1', {
      silent: true
    })

    patchStore({ prepareChatErrors: {}, agentOptionsCache: { [GEMINI.id]: GEMINI_MODELS } })
    rerender(selector())

    expect(screen.queryByTestId('panel-agent-setup')).toBeNull()
    const list = screen.getByTestId('selector-list')
    expect(within(list).getByRole('button', { name: 'Gemini Flash' })).toBeInTheDocument()
    fireEvent.click(within(list).getByRole('button', { name: 'Gemini Flash' }))
    await waitFor(() => expect(mockArmAgentSwitch).toHaveBeenCalledWith('session-1', GEMINI.id))
  })

  it('shows a failed save, and Try again saves again', async () => {
    mockSaveAgentConfig.mockRejectedValueOnce(new Error('The server store is read-only.'))
    renderSelector()
    const setup = openSetup()

    fireEvent.click(within(setup).getByRole('button', { name: 'Set up Gemini CLI' }))

    expect(await within(setup).findByRole('heading', { name: 'Setup failed' })).toBeInTheDocument()
    expect(setup).toHaveAttribute('data-phase', 'failed')
    expect(within(setup).getByText('The server store is read-only.')).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(mockSaveAgentConfig).toHaveBeenCalledTimes(2))
  })

  it('shows an agent that fails to start, and Try again starts it again', async () => {
    storeSavedConfigs()
    const { rerender } = renderSelector()
    const setup = openSetup()
    fireEvent.click(within(setup).getByRole('button', { name: 'Set up Gemini CLI' }))
    await waitFor(() => expect(mockPrepareChat).toHaveBeenCalledTimes(1))

    patchStore({
      prepareChatErrors: {
        [GEMINI_KEY]: {
          category: 'spawn',
          label: 'Agent unavailable',
          detail: 'npx was not found.'
        }
      }
    })
    rerender(selector())

    expect(setup).toHaveAttribute('data-phase', 'failed')
    expect(within(setup).getByRole('heading', { name: 'Agent unavailable' })).toBeInTheDocument()
    expect(within(setup).getByText('npx was not found.')).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Try again' }))
    expect(mockCancelPreparedChat).toHaveBeenCalledWith(GEMINI_KEY)
    expect(mockPrepareChat).toHaveBeenCalledTimes(2)
    expect(mockSaveAgentConfig).toHaveBeenCalledTimes(1)
  })

  it('Escape goes back to More without setting anything up, then closes the popover', async () => {
    renderSelector()
    openSetup()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByTestId('panel-agent-setup')).toBeNull()
    expect(screen.getByRole('tabpanel', { name: 'More agents' })).toBeInTheDocument()
    expect(mockSaveAgentConfig).not.toHaveBeenCalled()
    expect(mockPrepareChat).not.toHaveBeenCalled()

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByTestId('agent-model-selector-panel')).not.toBeInTheDocument()
    )
  })
})

describe('phone Select model sheet', () => {
  const MODES = {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Manual' },
      { id: 'plan', name: 'Plan', description: 'Plan before editing' }
    ]
  }
  const USAGE = {
    used: 50_000,
    size: 200_000,
    baselineUsed: 10_000,
    updatedAt: 1,
    source: 'reported' as const
  }

  beforeEach(() => {
    mockIsMobile.current = true
  })

  function sheet(): HTMLElement {
    return screen.getByRole('dialog', { name: 'Select model' })
  }

  function phone(overrides: Partial<PhoneSelectorControls>): PhoneSelectorControls {
    return {
      modes: null,
      onSetMode: vi.fn(),
      compact: {
        onCompact: undefined,
        signals: { connected: true, activeTurn: false, compaction: null }
      },
      ...overrides
    }
  }

  it('lists the models with their descriptions and checks the chosen one', () => {
    const onSetConfig = vi.fn()
    renderSelector({
      onSetConfig,
      modelOption: {
        ...option('model', 'Model', 'model', 'opus', []),
        options: [
          { value: 'opus', name: 'Opus 5.5', description: 'For complex work' },
          { value: 'haiku', name: 'Haiku 5.5', description: 'Fastest for quick answers' }
        ]
      }
    })
    open()

    const haiku = within(sheet()).getByRole('button', { name: 'Haiku 5.5' })
    expect(haiku).toHaveAccessibleDescription('Fastest for quick answers')
    expect(haiku).toHaveAttribute('aria-pressed', 'false')
    expect(within(sheet()).getByRole('button', { name: 'Opus 5.5' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(within(sheet()).queryByRole('searchbox')).toBeNull()

    fireEvent.click(haiku)
    expect(onSetConfig).toHaveBeenCalledWith('model', 'haiku')
    expect(sheet()).toBeInTheDocument()
  })

  it('shows a search field when several agents are set up, to find a model across them', () => {
    seed([readyEntry(CLAUDE)])
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
    renderSelector()
    open()

    const search = within(sheet()).getByRole('searchbox', { name: 'Search models and agents' })
    expect(search).not.toHaveFocus()
    fireEvent.change(search, { target: { value: 'Haiku' } })
    expect(within(sheet()).getByRole('button', { name: /Claude Haiku/ })).toBeInTheDocument()
  })

  it('shows a search field for one agent with more than 12 models', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ value: `m${i}`, name: `Model ${i}` }))
    renderSelector({ modelOption: option('model', 'Model', 'model', 'm0', many) })
    open()

    const search = within(sheet()).getByRole('searchbox', { name: 'Search models and agents' })
    expect(search).not.toHaveFocus()
    fireEvent.change(search, { target: { value: 'Model 12' } })
    expect(within(sheet()).getByRole('button', { name: 'Model 12' })).toBeInTheDocument()
    expect(within(sheet()).queryByRole('button', { name: 'Model 3' })).toBeNull()
  })

  it('puts starred models in a Favorites group first', async () => {
    const favoritesStore = createFavoritesStore(memoryFavoritesAdapter())
    renderSelector({ v2PanelProps: { favoritesStore } })
    open()
    expect(within(sheet()).queryByRole('group', { name: 'Favorites' })).toBeNull()

    const sonnetStar = within(sheet())
      .getAllByRole('button', { name: 'Add to favorites' })
      .at(1) as HTMLElement
    fireEvent.click(sonnetStar)

    const favorites = await within(sheet()).findByRole('group', { name: 'Favorites' })
    expect(within(favorites).getByRole('button', { name: 'Sonnet 5.5' })).toBeInTheDocument()
  })

  it('a starred model keeps its effort and Fast, and picking it sends them with the model', async () => {
    const favoritesStore = createFavoritesStore(memoryFavoritesAdapter())
    const onSetModel = vi.fn()
    renderSelector({ v2PanelProps: { favoritesStore }, onSetModel })
    open()

    const opusStar = within(sheet())
      .getAllByRole('button', { name: 'Add to favorites' })
      .at(0) as HTMLElement
    fireEvent.click(opusStar)
    const favorites = await within(sheet()).findByRole('group', { name: 'Favorites' })
    fireEvent.click(within(favorites).getByRole('button', { name: 'Opus 5.5 · High' }))

    expect(onSetModel).toHaveBeenCalledWith('opus', { reasoning: 'high', fast_mode: 'off' })
  })

  it('a star never snapshots permission mode', async () => {
    const favoritesStore = createFavoritesStore(memoryFavoritesAdapter())
    renderSelector({
      v2PanelProps: { favoritesStore },
      genericOptions: [
        option('permission', 'Permission', 'mode', 'bypass', [
          { value: 'default', name: 'Default' },
          { value: 'bypass', name: 'Bypass' }
        ])
      ]
    })
    open()

    fireEvent.click(
      within(sheet()).getAllByRole('button', { name: 'Add to favorites' }).at(0) as HTMLElement
    )

    await waitFor(() =>
      expect(favoritesStore.list().map((f) => f.options)).toEqual([
        { reasoning: 'high', fast_mode: 'off' }
      ])
    )
  })

  /** A ready registry agent with no stored config: the chat cannot arm it. */
  /** Ready on the host (npx), but its config is not stored: the chat cannot arm it yet. */
  const GEMINI: StoredAgentConfig = {
    id: 'acp-registry:gemini',
    configId: 'acp-registry:gemini',
    name: 'Gemini CLI',
    command: 'npx',
    args: ['@google/gemini-cli', '--experimental-acp'],
    env: {},
    allowTerminal: false,
    templateId: 'gemini'
  }
  const GEMINI_NOT_SET_UP: SupportedAcpAgentEntry = {
    ...readyEntry(GEMINI),
    id: 'gemini',
    agent: { id: 'gemini', name: 'Gemini CLI', version: '', description: '', distribution: {} }
  }

  function seedProviders(): void {
    seed([readyEntry(CLAUDE), GEMINI_NOT_SET_UP, installEntry()])
    acpStateRef.current.agentConfigs = [CURSOR, CLAUDE]
    acpStateRef.current.agentOptionsCache = { [CLAUDE.id]: CLAUDE_MODELS }
  }

  const GEMINI_KEY = prepareChatKey(GEMINI.id, '/work', undefined)
  const GEMINI_MODELS = {
    ...CLAUDE_MODELS,
    models: {
      currentModelId: 'pro',
      availableModels: [
        { modelId: 'pro', name: 'Gemini Pro' },
        { modelId: 'flash', name: 'Gemini Flash' }
      ]
    }
  }

  /** The store keeps what `saveAgentConfig` saves, as the real one does. */
  function storeSavedConfigs(): void {
    mockSaveAgentConfig.mockImplementation(async (config: StoredAgentConfig) => {
      const configs = acpStateRef.current.agentConfigs as StoredAgentConfig[]
      acpStateRef.current = { ...acpStateRef.current, agentConfigs: [...configs, config] }
    })
  }

  function patchStore(patch: Record<string, unknown>): void {
    acpStateRef.current = { ...acpStateRef.current, ...patch }
  }

  const overlayIds = (): string[] => useOverlayStackStore.getState().stack.map((entry) => entry.id)

  function openProviders(): HTMLElement {
    open()
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Provider Cursor 4 available' }))
    return screen.getByRole('dialog', { name: 'Providers' })
  }

  it('lists the providers grouped by what a tap does, with the ready ones model counts', () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()

    const ready = within(providers).getByRole('group', { name: 'Ready' })
    const [claude, cursor] = within(ready).getAllByRole('button')
    expect(claude).toHaveAccessibleName('Claude Agent')
    expect(claude).toHaveAccessibleDescription('2 models')
    expect(cursor).toHaveAccessibleName('Cursor')
    expect(cursor).toHaveAccessibleDescription('2 models')
    expect(within(ready).getByRole('button', { name: 'Cursor' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    const setup = within(providers).getByRole('group', { name: 'Needs setup' })
    expect(within(setup).getByRole('button', { name: 'Gemini CLI Not set up' })).toBeEnabled()
    const install = within(providers).getByRole('group', { name: 'Install' })
    expect(within(install).getByRole('button', { name: 'OpenCode Install' })).toBeEnabled()
  })

  it('filters the providers by name', () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()
    const search = within(providers).getByRole('searchbox', { name: 'Search providers' })

    fireEvent.change(search, { target: { value: 'open' } })
    expect(within(providers).getAllByRole('button', { name: /Install|models/ })).toHaveLength(1)
    expect(within(providers).getByRole('button', { name: 'OpenCode Install' })).toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'zzz' } })
    expect(within(providers).getByText('No providers match.')).toBeInTheDocument()
  })

  it('picks a ready provider, comes back to its models and arms it with the model picked', async () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()

    fireEvent.click(within(providers).getByRole('button', { name: 'Claude Agent' }))

    expect(
      within(sheet()).getByRole('button', { name: 'Provider Claude Agent 4 available' })
    ).toBeInTheDocument()
    expect(
      within(sheet()).getByText('Switches to Claude Agent on the next send')
    ).toBeInTheDocument()
    expect(within(sheet()).queryByRole('button', { name: /^Effort/ })).toBeNull()
    await waitFor(() =>
      expect(
        within(sheet()).getByRole('button', { name: 'Provider Claude Agent 4 available' })
      ).toHaveFocus()
    )

    fireEvent.click(within(sheet()).getByRole('button', { name: 'Claude Haiku' }))
    await waitFor(() => expect(mockArmAgentSwitch).toHaveBeenCalledWith('session-1', CLAUDE.id))
    expect(sheet()).toBeInTheDocument()
  })

  it('opens the install view of an agent that needs installing, and Escape goes back one level', async () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()
    const ids = (): string[] => useOverlayStackStore.getState().stack.map((entry) => entry.id)

    fireEvent.click(within(providers).getByRole('button', { name: 'OpenCode Install' }))
    const installView = screen.getByRole('dialog', { name: 'OpenCode' })
    expect(within(installView).getByText('OpenCode is not installed')).toBeInTheDocument()
    expect(ids()).toEqual([
      expect.stringMatching(/^agent-model-selector:.+:subview:1$/),
      expect.stringMatching(/^agent-model-selector:.+:subview:2$/)
    ])

    fireEvent.keyDown(installView, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Providers' })).toBeInTheDocument()
    await waitFor(() =>
      expect(
        within(screen.getByRole('dialog', { name: 'Providers' })).getByRole('button', {
          name: 'OpenCode Install'
        })
      ).toHaveFocus()
    )

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Providers' }), { key: 'Escape' })
    expect(sheet()).toBeInTheDocument()
    fireEvent.keyDown(sheet(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('selects the picked provider in the launcher and comes back to the model list', () => {
    const selectAgent = vi.fn()
    const source: SelectorSource = {
      kind: 'draft',
      key: 'launcher-test',
      agentConfigs: [CURSOR, CLAUDE],
      entries: [readyEntry(CURSOR), readyEntry(CLAUDE)],
      currentConfigId: CURSOR.id,
      armedConfigId: null,
      emptyChat: false,
      blocked: false,
      turnBusy: false,
      installingConfigId: null,
      install: vi.fn(),
      workspace: { cwd: '/work', projectId: 'p1' },
      liveCatalog: null,
      pickCurrentModel: vi.fn(),
      pickOtherModel: vi.fn(),
      cancelThenSwitch: vi.fn(async () => {}),
      selectAgent,
      modelStatus: null,
      updateAgentIds: null
    }
    renderSelector({ draft: { source, agentName: 'Cursor' } })
    open()
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Provider Cursor 2 available' }))

    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Providers' })).getByRole('button', {
        name: 'Claude Agent'
      })
    )

    expect(selectAgent).toHaveBeenCalledWith(expect.objectContaining({ configId: CLAUDE.id }))
    expect(sheet()).toBeInTheDocument()
  })

  it('starts an agent once its install finishes, then goes back to its models', () => {
    seedProviders()
    const { rerender } = renderSelector()
    const providers = openProviders()
    fireEvent.click(within(providers).getByRole('button', { name: 'OpenCode Install' }))
    expect(screen.getByRole('dialog', { name: 'OpenCode' })).toBeInTheDocument()

    const OPENCODE: StoredAgentConfig = {
      ...CURSOR,
      id: 'acp-registry:opencode',
      configId: 'acp-registry:opencode',
      name: 'OpenCode',
      templateId: 'opencode'
    }
    seed([readyEntry(CLAUDE), GEMINI_NOT_SET_UP, readyEntry(OPENCODE)])
    patchStore({ agentConfigs: [CURSOR, CLAUDE, OPENCODE] })
    rerender(selector())

    const setup = screen.getByRole('dialog', { name: 'OpenCode' })
    expect(within(setup).getByRole('heading', { name: 'Starting OpenCode' })).toBeInTheDocument()
    expect(mockPrepareChat).toHaveBeenCalledWith(OPENCODE.id, '/work', undefined, 'p1', {
      silent: true
    })
    expect(overlayIds()).toHaveLength(2)

    patchStore({ agentOptionsCache: { [CLAUDE.id]: CLAUDE_MODELS, [OPENCODE.id]: GEMINI_MODELS } })
    rerender(selector())

    expect(
      within(sheet()).getByRole('button', { name: 'Provider OpenCode 4 available' })
    ).toBeInTheDocument()
    expect(useOverlayStackStore.getState().stack).toEqual([])
  })

  it('sets up a Needs setup provider in the sheet, signs in, then arms the model picked', async () => {
    seedProviders()
    storeSavedConfigs()
    const { rerender } = renderSelector()
    const providers = openProviders()

    fireEvent.click(within(providers).getByRole('button', { name: 'Gemini CLI Not set up' }))
    const setup = screen.getByRole('dialog', { name: 'Gemini CLI' })
    expect(within(setup).getByRole('heading', { name: 'Set up Gemini CLI' })).toBeInTheDocument()
    const mobileRunsWith = within(setup).getByText('Runs with npx on this server.')
    expect(mobileRunsWith).toHaveAttribute('title', 'npx')
    expect(mobileRunsWith).toHaveClass('max-w-full', 'truncate')
    expect(overlayIds()).toEqual([
      expect.stringMatching(/^agent-model-selector:.+:subview:1$/),
      expect.stringMatching(/^agent-model-selector:.+:subview:2$/)
    ])

    fireEvent.click(within(setup).getByRole('button', { name: 'Set up Gemini CLI' }))
    await waitFor(() => expect(mockSaveAgentConfig).toHaveBeenCalledWith(GEMINI))
    await waitFor(() =>
      expect(mockPrepareChat).toHaveBeenCalledWith(GEMINI.id, '/work', undefined, 'p1', {
        silent: true
      })
    )
    expect(within(setup).getByRole('heading', { name: 'Starting Gemini CLI' })).toBeInTheDocument()

    patchStore({
      prepareChatErrors: {
        [GEMINI_KEY]: {
          category: 'auth',
          label: 'Authentication required',
          detail: 'Gemini needs you to sign in.'
        }
      },
      configToLiveAgent: {
        ...(acpStateRef.current.configToLiveAgent as Record<string, string>),
        [agentReuseKey(GEMINI.id, '/work', 'p1')]: 'agent-gemini'
      },
      agents: {
        'agent-gemini': {
          authMethods: [
            {
              id: 'gemini-api-key',
              name: 'Use a Gemini API key',
              type: 'env_var',
              description: 'Set GEMINI_API_KEY on the server.'
            },
            { id: 'oauth-personal', name: 'Log in with Google', type: 'agent' }
          ]
        }
      }
    })
    rerender(selector())

    expect(
      within(setup).getByRole('heading', { name: 'Sign in to Gemini CLI' })
    ).toBeInTheDocument()
    expect(within(setup).getByText('Gemini needs you to sign in.')).toBeInTheDocument()
    expect(within(setup).getByText('Set GEMINI_API_KEY on the server.')).toBeInTheDocument()
    expect(
      within(setup).getByText(
        'Gemini CLI opens its sign-in page. Come back here when you are done.'
      )
    ).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Log in with Google' }))

    await waitFor(() =>
      expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-gemini', 'oauth-personal')
    )
    await waitFor(() => expect(mockCancelPreparedChat).toHaveBeenCalledWith(GEMINI_KEY))
    expect(mockPrepareChat).toHaveBeenLastCalledWith(GEMINI.id, '/work', undefined, 'p1', {
      silent: true
    })

    patchStore({
      prepareChatErrors: {},
      agentOptionsCache: { [CLAUDE.id]: CLAUDE_MODELS, [GEMINI.id]: GEMINI_MODELS }
    })
    rerender(selector())

    expect(
      within(sheet()).getByRole('button', { name: 'Provider Gemini CLI 4 available' })
    ).toBeInTheDocument()
    expect(overlayIds()).toEqual([])
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Gemini Flash' }))
    await waitFor(() => expect(mockArmAgentSwitch).toHaveBeenCalledWith('session-1', GEMINI.id))
    await waitFor(() =>
      expect(mockSetSwitchPendingOption).toHaveBeenCalledWith('session-1', { modelId: 'flash' })
    )
  })

  it('signs in to a ready provider whose models ask for credentials, from its setup screen', async () => {
    seedProviders()
    patchStore({
      agentOptionsCache: {},
      prepareChatErrors: {
        [prepareChatKey(CLAUDE.id, '/work', undefined)]: {
          category: 'auth',
          label: 'Authentication required',
          detail: 'Run /login.'
        }
      },
      configToLiveAgent: {
        ...(acpStateRef.current.configToLiveAgent as Record<string, string>),
        [agentReuseKey(CLAUDE.id, '/work', 'p1')]: 'agent-claude'
      },
      agents: {
        'agent-claude': { authMethods: [{ id: 'claude-login', name: 'Log in', type: 'agent' }] }
      }
    })
    const { rerender } = renderSelector()
    const providers = openProviders()
    fireEvent.click(within(providers).getByRole('button', { name: 'Claude Agent' }))
    expect(within(sheet()).getByText('Could not load Claude Agent models.')).toBeInTheDocument()
    // Composer V2 (Paper 2.6i·2): one card in the list's place, the provider
    // row says "Not loaded", and the way back to the chat's own agent.
    expect(within(sheet()).getByRole('alert')).toHaveTextContent(
      'Could not load Claude Agent models.'
    )
    expect(within(sheet()).getByRole('button', { name: /Not loaded/ })).toBeInTheDocument()
    expect(within(sheet()).getByRole('button', { name: /^Use / })).toBeInTheDocument()

    fireEvent.click(within(sheet()).getByRole('button', { name: 'Sign in to Claude Agent' }))
    const setup = screen.getByRole('dialog', { name: 'Claude Agent' })
    expect(
      within(setup).getByRole('heading', { name: 'Sign in to Claude Agent' })
    ).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Log in' }))
    await waitFor(() =>
      expect(mockAuthenticateAgent).toHaveBeenCalledWith('agent-claude', 'claude-login')
    )

    patchStore({ prepareChatErrors: {}, agentOptionsCache: { [CLAUDE.id]: CLAUDE_MODELS } })
    rerender(selector())
    expect(within(sheet()).getByRole('button', { name: 'Claude Haiku' })).toBeInTheDocument()
    expect(overlayIds()).toEqual([])
  })

  it('Escape on the setup screen goes back to Providers without setting anything up', async () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()

    fireEvent.click(within(providers).getByRole('button', { name: 'Gemini CLI Not set up' }))
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Gemini CLI' }), { key: 'Escape' })

    const back = screen.getByRole('dialog', { name: 'Providers' })
    await waitFor(() =>
      expect(within(back).getByRole('button', { name: 'Gemini CLI Not set up' })).toHaveFocus()
    )
    expect(overlayIds()).toEqual([expect.stringMatching(/^agent-model-selector:.+:subview:1$/)])
    expect(mockSaveAgentConfig).not.toHaveBeenCalled()
    expect(mockPrepareChat).not.toHaveBeenCalled()
  })

  it('shows a failed save in the sheet, and Try again saves again', async () => {
    seedProviders()
    mockSaveAgentConfig.mockRejectedValueOnce(new Error('The server store is read-only.'))
    renderSelector()
    const providers = openProviders()
    fireEvent.click(within(providers).getByRole('button', { name: 'Gemini CLI Not set up' }))
    const setup = screen.getByRole('dialog', { name: 'Gemini CLI' })

    fireEvent.click(within(setup).getByRole('button', { name: 'Set up Gemini CLI' }))

    expect(await within(setup).findByRole('heading', { name: 'Setup failed' })).toBeInTheDocument()
    expect(within(setup).getByText('The server store is read-only.')).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(mockSaveAgentConfig).toHaveBeenCalledTimes(2))
  })

  it('shows an agent that fails to start in the sheet, and Try again starts it again', async () => {
    seedProviders()
    storeSavedConfigs()
    const { rerender } = renderSelector()
    const providers = openProviders()
    fireEvent.click(within(providers).getByRole('button', { name: 'Gemini CLI Not set up' }))
    const setup = screen.getByRole('dialog', { name: 'Gemini CLI' })
    fireEvent.click(within(setup).getByRole('button', { name: 'Set up Gemini CLI' }))
    await waitFor(() => expect(mockPrepareChat).toHaveBeenCalledTimes(1))

    patchStore({
      prepareChatErrors: {
        [GEMINI_KEY]: {
          category: 'spawn',
          label: 'Agent unavailable',
          detail: 'npx was not found.'
        }
      }
    })
    rerender(selector())

    expect(within(setup).getByRole('heading', { name: 'Agent unavailable' })).toBeInTheDocument()
    expect(within(setup).getByText('npx was not found.')).toBeInTheDocument()
    fireEvent.click(within(setup).getByRole('button', { name: 'Try again' }))
    expect(mockCancelPreparedChat).toHaveBeenCalledWith(GEMINI_KEY)
    expect(mockPrepareChat).toHaveBeenCalledTimes(2)
    expect(mockSaveAgentConfig).toHaveBeenCalledTimes(1)
  })

  it('installs from the install view', async () => {
    seedProviders()
    renderSelector()
    const providers = openProviders()

    fireEvent.click(within(providers).getByRole('button', { name: 'OpenCode Install' }))
    fireEvent.click(screen.getByTestId('agent-install-acp-registry:opencode'))

    await waitFor(() => expect(mockInstallAcpAgent).toHaveBeenCalledWith('opencode'))
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('OpenCode installed'))
  })

  it('opens Effort as a sub-view, sets the pick and comes back to the sheet', async () => {
    const onSetConfig = vi.fn()
    renderSelector({ onSetConfig })
    open()

    fireEvent.click(within(sheet()).getByRole('button', { name: 'Effort High' }))
    const effort = screen.getByRole('dialog', { name: 'Effort' })
    expect(within(effort).getByRole('radio', { name: 'High' })).toHaveAttribute(
      'aria-checked',
      'true'
    )

    fireEvent.click(within(effort).getByRole('radio', { name: 'Low' }))

    expect(onSetConfig).toHaveBeenCalledWith('reasoning', 'low')
    expect(within(sheet()).getByRole('button', { name: 'Effort Low' })).toBeInTheDocument()
    await waitFor(() =>
      expect(within(sheet()).getByRole('button', { name: 'Effort Low' })).toHaveFocus()
    )
  })

  it('leaves a sub-view whose option the agent drops, so the next Escape closes the sheet', () => {
    const { rerender } = renderSelector()
    open()
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Effort High' }))
    expect(screen.getByRole('dialog', { name: 'Effort' })).toBeInTheDocument()

    rerender(selector({ thoughtLevel: null }))
    expect(within(sheet()).queryByRole('button', { name: /^Effort/ })).toBeNull()

    fireEvent.keyDown(sheet(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Escape leaves a sub-view before it closes the sheet', () => {
    renderSelector()
    open()
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Effort High' }))

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Effort' }), { key: 'Escape' })
    expect(sheet()).toBeInTheDocument()

    fireEvent.keyDown(sheet(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('puts the options right under Provider, above the model list (Composer V2)', () => {
    renderSelector({ phone: phone({ modes: MODES, onSetMode: vi.fn() }) })
    open()
    const modeRow = within(sheet()).getByRole('button', {
      name: 'Permission mode Ask for approval'
    })
    const firstModel = within(sheet()).getByRole('button', { name: /^Opus 5\.5/ })
    expect(
      modeRow.compareDocumentPosition(firstModel) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('sets the mode from the sheet and shows a non-default mode on the pill', () => {
    const onSetMode = vi.fn()
    renderSelector({ phone: phone({ modes: MODES, onSetMode }) })
    const pill = screen.getByTestId('agent-model-selector-trigger')
    expect(pill).toHaveAccessibleName('Opus 5.5. High. Switch agent. Currently Cursor')
    open()

    fireEvent.click(
      within(sheet()).getByRole('button', { name: 'Permission mode Ask for approval' })
    )
    const modes = screen.getByRole('dialog', { name: 'Permission mode' })
    const plan = within(modes).getByRole('radio', { name: 'Plan mode' })
    expect(plan).toHaveAccessibleDescription('Plan carefully before executing a task.')
    fireEvent.click(plan)

    expect(onSetMode).toHaveBeenCalledWith('plan')
    expect(
      within(sheet()).getByRole('button', { name: 'Permission mode Plan mode' })
    ).toBeInTheDocument()
    expect(pill).toHaveAccessibleName('Opus 5.5. High. Plan mode. Switch agent. Currently Cursor')
  })

  it('omits Fast mode, collaboration and generic agent options from the sheet', () => {
    renderSelector({
      genericOptions: [
        { id: 'web_search', name: 'Web search', type: 'boolean', currentValue: false },
        option('collaboration_mode', 'Collaboration mode', 'collaboration_mode', 'default', [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' }
        ])
      ]
    })
    open()

    expect(within(sheet()).queryByRole('switch', { name: 'Fast' })).toBeNull()
    expect(within(sheet()).queryByText(/Collaboration mode/)).toBeNull()
    expect(within(sheet()).queryByRole('button', { name: /Agent Default/ })).toBeNull()
  })

  it('shows the context used with a Compact action', () => {
    const onCompact = vi.fn()
    renderSelector({
      usage: USAGE,
      messages: [{ role: 'user' }],
      phone: phone({
        compact: { onCompact, signals: { connected: true, activeTurn: false, compaction: null } }
      })
    })
    open()

    expect(within(sheet()).getByText('Context')).toBeInTheDocument()
    expect(within(sheet()).getByText('25%')).toBeInTheDocument()
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Compact' }))
    expect(onCompact).toHaveBeenCalledTimes(1)
    expect(within(sheet()).getByRole('button', { name: 'Compacting…' })).toBeDisabled()
  })

  it('keeps Compact off while a turn runs', () => {
    renderSelector({
      usage: USAGE,
      messages: [{ role: 'user' }],
      phone: phone({
        compact: {
          onCompact: vi.fn(),
          signals: { connected: true, activeTurn: true, compaction: null }
        }
      })
    })
    open()

    expect(within(sheet()).getByRole('button', { name: 'Compact' })).toBeDisabled()
  })
})

describe('model selector refresh action', () => {
  it('refreshes the chat agent through the store with its session context', async () => {
    seed([readyEntry(CLAUDE)])
    const refresh = vi.fn(async () => true)
    ;(acpStateRef.current as Record<string, unknown>).refreshAgentModels = refresh
    renderSelector()
    open()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }))

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(refresh).toHaveBeenCalledWith(
      expect.objectContaining({
        configId: CURSOR.id,
        cwd: '/work',
        projectId: 'p1',
        sessionId: 'session-1',
        quick: false,
        signal: expect.any(AbortSignal)
      })
    )
  })

  it('marks the refresh button busy and disabled while its request is in flight', () => {
    seed([readyEntry(CLAUDE)])
    ;(acpStateRef.current as Record<string, unknown>).refreshAgentModels = vi.fn(async () => true)
    ;(acpStateRef.current as Record<string, unknown>).refreshingAgentModels = {
      [CURSOR.id]: true
    }
    renderSelector()
    open()

    const button = screen.getByRole('button', { name: 'Refresh models' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
  })
})

describe('AgentModelSelector on the mobile overlay back stack', () => {
  let detach: () => void
  const stackIds = (): string[] => useOverlayStackStore.getState().stack.map((entry) => entry.id)

  beforeEach(() => {
    mockIsMobile.current = true
    // A route entry below the base entry, so a stray back has somewhere to go.
    window.history.replaceState(null, '', '#/route-a')
    window.history.pushState(null, '', '#/base')
    detach = armMobileOverlayBackStack()
  })

  afterEach(() => detach())

  it('system back closes the sheet and consumes its history entry', async () => {
    renderSelector()
    open()
    expect(screen.getByRole('dialog', { name: 'Select model' })).toBeInTheDocument()
    await waitForSentinelDepth(1)
    expect(stackIds()).toHaveLength(1)

    await pressSystemBack()

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(stackIds()).toEqual([])
    expect(location.hash).toBe('#/base')
  })

  it('Esc closes the sheet and drops it from the stack', async () => {
    renderSelector()
    open()
    await waitForSentinelDepth(1)

    fireEvent.keyDown(document.body, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(stackIds()).toEqual([])
  })

  it('the desktop popover registers nothing', async () => {
    mockIsMobile.current = false
    renderSelector()
    open()
    expect(screen.getByTestId('agent-model-selector-panel')).toBeInTheDocument()
    expect(stackIds()).toEqual([])
  })
})

describe('AgentModelSelector locked Bot session (effort only)', () => {
  it('shows only the current model name and lets effort change without exposing agent/model switches', () => {
    const onSetConfig = vi.fn()
    const onSetModel = vi.fn()
    renderSelector({ lockSelection: true, onSetConfig, onSetModel })

    const trigger = screen.getByTestId('agent-model-selector-trigger')
    expect(trigger).toHaveAttribute('data-locked-selection', 'true')
    expect(trigger).toHaveTextContent('Opus 5.5')
    expect(trigger).toHaveAttribute('aria-label', expect.stringContaining('Opus 5.5'))
    expect(trigger.getAttribute('aria-label')).not.toContain('Switch agent')

    fireEvent.click(trigger)
    expect(screen.getByTestId('locked-model-effort-panel')).toBeInTheDocument()
    // No agent tabs, model list, search, or Fast toggle in a locked Bot chat.
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByLabelText('Search models and agents')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sonnet 5.5' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Fast/ })).toBeNull()

    const effort = screen.getByRole('group', { name: 'Effort' })
    fireEvent.click(within(effort).getByRole('button', { name: 'Medium' }))
    expect(onSetConfig).toHaveBeenCalledWith('reasoning', 'medium')
    expect(onSetModel).not.toHaveBeenCalled()
  })

  it('renders a non-interactive model label when the current model has no effort option', () => {
    renderSelector({ lockSelection: true, thoughtLevel: null })
    const trigger = screen.getByTestId('agent-model-selector-trigger')
    expect(trigger).toHaveAttribute('data-locked-selection', 'true')
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveTextContent('Opus 5.5')
  })
})
