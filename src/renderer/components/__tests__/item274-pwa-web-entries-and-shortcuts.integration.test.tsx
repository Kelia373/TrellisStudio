import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManualInstallBanner } from '@/components/agents/launcher/banners'
import { BotContextMenuContent } from '@/components/bots/BotContextMenu'
import { BotHomePanel } from '@/components/bots/BotHomePanel'
import { BotGeneralSection } from '@/components/bots/bot-settings/general-section'
import { BotMemorySection } from '@/components/bots/bot-settings/memory-section'
import { GroupHomePanel } from '@/components/bots/GroupHomePanel'
import { AgentProse } from '@/components/chat/chat-agent-prose'
import { AcpAgentsSettings } from '@/components/settings/AcpAgentsSettings'
import { RailChatMenu } from '@/components/shell/rail/rail-chat-menu'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { useKeyboardShortcutsLoader } from '@/hooks/use-keyboard-shortcuts'
import { useShortcutLabels } from '@/layouts/workspace-layout/use-shortcut-labels'
import { useWorkspaceKeyboard } from '@/layouts/workspace-layout/use-workspace-keyboard'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import type { BotGroupHome } from '@/lib/bot-groups-api'
import type { BotItem } from '@/lib/bot-items-api'
import type { BotView } from '@/lib/bots-api'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useCanvasStore } from '@/stores/canvas-store'
import { useEditorStore } from '@/stores/editor-store'
import {
  resolveActiveShortcutKey,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'
import type { Project } from '@/types/project'
import { DEFAULT_KEYBOARD_SHORTCUTS, getDefaultKeyboardShortcuts } from '@/types/settings'

const {
  persistenceMock,
  dialogMock,
  botMemoryMock,
  botItemMock,
  botMailMock,
  automationMock,
  filePathMock,
  supportedCatalogMock
} = vi.hoisted(() => ({
  persistenceMock: {
    read: vi.fn(),
    write: vi.fn(),
    writeDebounced: vi.fn(),
    delete: vi.fn()
  },
  dialogMock: {
    selectFile: vi.fn(async () => ({ success: false, error: 'DIALOG_ERROR' }))
  },
  botMemoryMock: {
    listMemoryEntries: vi.fn(async () => ({ ok: true, data: [] })),
    listMemoryChangelog: vi.fn(async () => ({ ok: true, data: [] })),
    openMemoryFile: vi.fn(async () => ({ ok: true })),
    addMemoryEntry: vi.fn(async () => ({ ok: true })),
    updateMemoryEntry: vi.fn(async () => ({ ok: true })),
    deleteMemoryEntry: vi.fn(async () => ({ ok: true }))
  },
  botItemMock: {
    answerBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    commentBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    doneBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    cancelBotItem: vi.fn(async () => ({ ok: true, data: {} })),
    setBotItemStatus: vi.fn(async () => ({ ok: true, data: {} })),
    getBotItem: vi.fn(async () => ({ ok: true, data: { item: null, events: [] } })),
    listBotItems: vi.fn(async () => ({ ok: true, data: [] }))
  },
  botMailMock: {
    listBotMail: vi.fn(async () => ({ ok: true, data: [] })),
    getBotMailThread: vi.fn(async () => ({ ok: true, data: { threadId: 't1', messages: [] } }))
  },
  automationMock: {
    listBotAutomations: vi.fn(async () => ({ success: true, data: [] })),
    listAutomationRuns: vi.fn(async () => ({ success: true, data: [] })),
    onAutomationChanged: vi.fn(() => () => {}),
    setAutomationEnabled: vi.fn(async () => ({ success: true })),
    runAutomationNow: vi.fn(async () => ({ success: true })),
    createBotAutomation: vi.fn(async () => ({ success: true, data: {} }))
  },
  filePathMock: {
    resolveChatLocalLink: vi.fn(async () => ({
      ok: true as const,
      kind: 'file' as const,
      path: '/repo/src/app.ts'
    })),
    openResolvedChatLocalFile: vi.fn(async () => ({ ok: true })),
    openChatLocalTargetInFileManager: vi.fn(async () => ({ success: true }))
  },
  supportedCatalogMock: {
    entries: [] as SupportedAcpAgentEntry[],
    refresh: vi.fn(async () => undefined)
  }
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    keyboardApi: { onShortcut: vi.fn(() => () => undefined) },
    persistenceApi: persistenceMock,
    dialogApi: { ...actual.dialogApi, selectFile: dialogMock.selectFile }
  }
})

vi.mock('@/lib/platform', () => ({ isMac: false, osPlatform: () => 'windows' }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

vi.mock('@/lib/bot-memory-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/bot-memory-api')>('@/lib/bot-memory-api')
  return { ...actual, ...botMemoryMock }
})

vi.mock('@/lib/bot-items-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-items-api')>('@/lib/bot-items-api')
  return { ...actual, ...botItemMock }
})

vi.mock('@/lib/bot-mail-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-mail-api')>('@/lib/bot-mail-api')
  return { ...actual, ...botMailMock }
})

vi.mock('@/lib/automation-api', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/automation-api')>('@/lib/automation-api')
  return { ...actual, ...automationMock }
})

vi.mock('@/lib/chat-link-actions', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/chat-link-actions')>('@/lib/chat-link-actions')
  return {
    ...actual,
    resolveChatLocalLink: filePathMock.resolveChatLocalLink,
    openResolvedChatLocalFile: filePathMock.openResolvedChatLocalFile,
    openChatLocalTargetInFileManager: filePathMock.openChatLocalTargetInFileManager
  }
})

vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useSupportedAcpAgentCatalog: () => ({
    entries: supportedCatalogMock.entries,
    loading: false,
    refreshing: false,
    refresh: supportedCatalogMock.refresh
  })
}))

vi.mock('@/hooks/use-acp-registry-catalog', () => ({
  useAcpRegistryCatalog: () => ({
    usingRemoteRegistry: false,
    remoteAvailable: false,
    advisorySummary: null,
    checking: false,
    lastCheckedAt: null,
    checkForUpdates: vi.fn(),
    applyRemoteRegistry: vi.fn(),
    useBundledRegistry: vi.fn(),
    activeRegistry: [],
    remoteRegistry: []
  })
}))

vi.mock('@/lib/agents/agent-icon-catalog', () => ({
  useAgentIconCatalog: () => ({ byKey: () => undefined })
}))

type WebSurfaceMode = 'browser-tab' | 'standalone-pwa'

function setWebSurfaceMode(mode: WebSurfaceMode): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: mode === 'standalone-pwa' && query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    })
  })
}

function setDesktopMode(): void {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
}

const SAMPLE_BOT: BotView = {
  slug: 'ui-bot',
  name: 'UI Bot',
  avatar: null,
  enabled: true,
  folderPath: 'C:/Users/demo/.orca/bots/ui-bot',
  permissionBias: 'same-as-chat',
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  extraArgs: [],
  defaultWorkingDir: null,
  engineBinding: null
} as unknown as BotView

const SAMPLE_READY_AGENT_ENTRY: SupportedAcpAgentEntry = {
  id: 'custom-cli',
  configId: 'custom-cli',
  agent: {
    id: 'custom-cli',
    name: 'Custom CLI',
    description: 'Manual ACP binary'
  },
  installed: true,
  status: 'ready',
  install: { kind: 'manual', cmd: 'custom-cli', args: ['--acp'] },
  config: {
    id: 'custom-cli',
    name: 'Custom CLI',
    command: '/usr/local/bin/custom-cli',
    args: ['--acp'],
    env: {}
  },
  detectedCommand: '/usr/local/bin/custom-cli'
} as unknown as SupportedAcpAgentEntry

const SAMPLE_NEEDS_YOU_ITEM: BotItem = {
  id: 'item-1',
  botSlug: 'ui-bot',
  title: 'Approve deployment',
  doneMeans: 'Approved',
  description: 'Need confirmation',
  status: 'needs_you',
  waitingNote: 'Waiting on owner',
  pendingAsk: { question: 'Proceed?', options: ['Approve', 'Reject'], recommended: 0 },
  links: [],
  createdAt: 1,
  updatedAt: 2,
  groupId: 'g1'
}

const SAMPLE_GROUP_HOME: BotGroupHome = {
  group: {
    id: 'g1',
    slug: 'design-crew',
    name: 'Design Crew',
    description: '',
    projectIds: ['p1'],
    createdAt: 1,
    updatedAt: 2,
    members: [{ groupId: 'g1', botSlug: 'ui-bot', joinedAt: 1 }]
  },
  messages: [],
  items: [SAMPLE_NEEDS_YOU_ITEM]
}

const PROJECTS: Project[] = [
  { id: 'p1', name: 'Alpha', path: '/alpha' } as Project,
  { id: 'p2', name: 'Beta', path: '/beta' } as Project
]

function dispatchKeyDown(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.body
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init
  })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetServerCapabilityCache()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  useAppSettingsStore.setState((state) => ({
    settings: { ...state.settings, language: 'en' }
  }))
  useBotItemsStore.setState({ itemsBySlug: {}, loaded: {}, refreshing: {} })
  useBotGroupsStore.setState({
    groups: [],
    homesByGroup: {},
    refreshHome: vi.fn(async () => undefined)
  })
  useBotWorkspaceStore.setState({ bots: [SAMPLE_BOT], loaded: true })
  useAcpStore.setState({ sessionIndex: [], sessions: {}, agentConfigs: [] })
  useEditorStore.setState({ activeFilePath: null } as never)
  supportedCatalogMock.entries = [SAMPLE_READY_AGENT_ENTRY]
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
})

describe.each<WebSurfaceMode>([
  'browser-tab',
  'standalone-pwa'
])('Item #274 Slot A — %s surface', (mode) => {
  beforeEach(() => {
    setWebSurfaceMode(mode)
  })

  it('hides all 5 host file-explorer entries while preserving safe actions', async () => {
    const onOpenFolder = vi.fn()
    const onCopyPath = vi.fn()
    const onOpenInFileExplorer = vi.fn()

    // 1. BotContextMenu
    const botMenuView = render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button type="button">Bot row</button>
        </ContextMenuTrigger>
        <BotContextMenuContent
          bot={SAMPLE_BOT}
          onRestartMainChat={vi.fn()}
          onNewChat={vi.fn()}
          onToggleEnabled={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenFolder={onOpenFolder}
          onCopyPath={onCopyPath}
          onRequestDelete={vi.fn()}
        />
      </ContextMenu>
    )
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Bot row' }))
    expect(await screen.findByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Open folder' })).toBeNull()
    botMenuView.unmount()

    // 2. BotGeneralSection
    const generalView = render(
      <BotGeneralSection
        slug={SAMPLE_BOT.slug}
        name={SAMPLE_BOT.name}
        avatar={null}
        enabled
        folderPath={SAMPLE_BOT.folderPath}
        projects={[]}
        defaultWorkingDir={null}
        onChangeName={vi.fn()}
        onChangeAvatar={vi.fn()}
        onChangeDefaultWorkingDir={vi.fn()}
        onToggleEnabled={vi.fn()}
        onCopyPath={onCopyPath}
        onOpenFolder={onOpenFolder}
        onRequestDelete={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: '复制路径' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '打开目录' })).toBeNull()
    generalView.unmount()

    // 3. BotMemorySection
    const memoryView = render(<BotMemorySection botSlug={SAMPLE_BOT.slug} />)
    expect(await screen.findByTestId('bot-memory-manage-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-memory-open-file')).toBeNull()
    expect(screen.getByText('MEMORY.md')).toBeInTheDocument()
    expect(botMemoryMock.openMemoryFile).not.toHaveBeenCalled()
    memoryView.unmount()

    // 4. RailChatMenu
    const railMenuView = render(
      <RailChatMenu
        entry={{
          id: 'chat-1',
          title: 'Chat 1',
          cwd: '/repo',
          projectId: 'p1',
          agentId: 'agent-1',
          createdAt: 1,
          lastActivityAt: 2,
          messageCount: 1,
          status: 'active'
        }}
        actions={{
          onOpenInSplit: vi.fn(),
          onOpenTerminal: vi.fn(),
          onOpenInFileExplorer,
          onCopyPath,
          onCopyChatReference: vi.fn(),
          onCopyChatId: vi.fn()
        }}
        onRequestDelete={vi.fn()}
      >
        <button type="button">Rail chat row</button>
      </RailChatMenu>
    )
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Rail chat row' }))
    const railMenu = await screen.findByTestId('rail-chat-menu')
    expect(within(railMenu).getByRole('menuitem', { name: 'Copy path' })).toBeInTheDocument()
    expect(within(railMenu).queryByRole('menuitem', { name: 'Open in file explorer' })).toBeNull()
    railMenuView.unmount()

    // 5. chat-agent-prose file link popover
    const proseView = render(
      <AgentProse
        text="Inspect src/app.ts#L10-L20 now."
        streaming={false}
        reduced={false}
        filePathContext={{ cwd: '/repo' }}
      />
    )
    const fileLink = await screen.findByTestId('termul-file-path')
    fireEvent.click(fileLink)
    const popover = await screen.findByTestId('file-link-popover')
    expect(await within(popover).findByRole('button', { name: 'Open file' })).toBeInTheDocument()
    expect(within(popover).queryByRole('button', { name: 'Open in File Explorer' })).toBeNull()
    expect(filePathMock.openChatLocalTargetInFileManager).not.toHaveBeenCalled()
    proseView.unmount()

    expect(onOpenFolder).not.toHaveBeenCalled()
    expect(onOpenInFileExplorer).not.toHaveBeenCalled()
  })

  it('hides single-file Browse buttons in ManualInstallBanner and AcpAgentsSettings while keeping path inputs', async () => {
    const onBrowse = vi.fn()
    const bannerView = render(
      <ManualInstallBanner
        entry={SAMPLE_READY_AGENT_ENTRY}
        manual={{ cmd: 'custom-cli', args: ['--acp'] }}
        path="/usr/local/bin/custom-cli"
        saving={false}
        onPathChange={vi.fn()}
        onBrowse={onBrowse}
        onSave={vi.fn()}
      />
    )
    expect(screen.getByLabelText('ACP agent executable path')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Browse for ACP agent executable' })).toBeNull()
    bannerView.unmount()

    const settingsView = render(<AcpAgentsSettings />)
    const editPathButton = await screen.findByTestId('agent-path-toggle-custom-cli')
    fireEvent.click(editPathButton)
    const editor = await screen.findByTestId('agent-path-editor-custom-cli')
    expect(within(editor).getByPlaceholderText('Path to ACP binary')).toBeInTheDocument()
    expect(within(editor).queryByRole('button', { name: 'Browse' })).toBeNull()
    expect(dialogMock.selectFile).not.toHaveBeenCalled()
    settingsView.unmount()
  })

  it('yields Ctrl+1-9 to browser and scopes Ctrl+S / Ctrl+K / Ctrl+F properly', () => {
    const selectProject = vi.fn()
    const setIsCommandPaletteOpen = vi.fn()
    const saveCanvas = vi.fn().mockResolvedValue(true)
    useCanvasStore.setState({ saveCanvas })
    useKeyboardShortcutsStore.getState().setShortcuts(getDefaultKeyboardShortcuts())

    const getActiveKey = (id: string) =>
      resolveActiveShortcutKey(useKeyboardShortcutsStore.getState().shortcuts[id])

    // 1. No active save target + chat tab
    const chatView = renderHook(() =>
      useWorkspaceKeyboard({
        activeTab: { type: 'agent-chat', id: 'c1', sessionId: 's1' } as never,
        activeProjectId: 'p1',
        projects: PROJECTS,
        selectProject,
        isWorkspaceRoute: true,
        isAgentLauncherOpen: false,
        closeActiveTab: vi.fn(),
        getActiveKey,
        handleNewBrowserTab: vi.fn(),
        handleOpenThemePicker: vi.fn(),
        handleOpenAppPreferences: vi.fn(),
        setIsCommandPaletteOpen,
        setIsCommandHistoryOpen: vi.fn(),
        setIsNewProjectModalOpen: vi.fn()
      })
    )

    // Ctrl+1..9 yields to browser
    const ctrl1 = dispatchKeyDown('1', { ctrlKey: true })
    expect(ctrl1.defaultPrevented).toBe(false)
    expect(selectProject).not.toHaveBeenCalled()

    // Ctrl+S with no canvas/editor save target does NOT call preventDefault
    const ctrlSNoTarget = dispatchKeyDown('s', { ctrlKey: true })
    expect(ctrlSNoTarget.defaultPrevented).toBe(false)
    expect(saveCanvas).not.toHaveBeenCalled()

    // Ctrl+F on a chat tab yields to browser Find-in-page
    const ctrlFChat = dispatchKeyDown('f', { ctrlKey: true })
    expect(ctrlFChat.defaultPrevented).toBe(false)

    // Ctrl+K inside an input yields instead of opening Command Palette
    const input = document.createElement('input')
    document.body.appendChild(input)
    const ctrlKInInput = dispatchKeyDown('k', { ctrlKey: true }, input)
    expect(ctrlKInInput.defaultPrevented).toBe(false)
    expect(setIsCommandPaletteOpen).not.toHaveBeenCalled()
    document.body.removeChild(input)

    // Ctrl+K on workspace body opens Command Palette
    const ctrlKBody = dispatchKeyDown('k', { ctrlKey: true })
    expect(ctrlKBody.defaultPrevented).toBe(true)
    expect(setIsCommandPaletteOpen).toHaveBeenCalledWith(true)
    chatView.unmount()

    // 2. Canvas tab: Ctrl+S DOES preventDefault and saves canvas
    const canvasView = renderHook(() =>
      useWorkspaceKeyboard({
        activeTab: {
          type: 'canvas',
          id: 'canvas-p1',
          projectId: 'p1',
          docPath: '/alpha/design.figcraft'
        },
        activeProjectId: 'p1',
        projects: PROJECTS,
        selectProject,
        isWorkspaceRoute: true,
        isAgentLauncherOpen: false,
        closeActiveTab: vi.fn(),
        getActiveKey,
        handleNewBrowserTab: vi.fn(),
        handleOpenThemePicker: vi.fn(),
        handleOpenAppPreferences: vi.fn(),
        setIsCommandPaletteOpen,
        setIsCommandHistoryOpen: vi.fn(),
        setIsNewProjectModalOpen: vi.fn()
      })
    )
    const ctrlSCanvas = dispatchKeyDown('s', { ctrlKey: true })
    expect(ctrlSCanvas.defaultPrevented).toBe(true)
    expect(saveCanvas).toHaveBeenCalledWith('p1')
    canvasView.unmount()

    // 3. Terminal tab: Ctrl+F DOES preventDefault for terminal search
    const terminalView = renderHook(() =>
      useWorkspaceKeyboard({
        activeTab: { type: 'terminal', id: 't1', terminalId: 'term-1' } as never,
        activeProjectId: 'p1',
        projects: PROJECTS,
        selectProject,
        isWorkspaceRoute: true,
        isAgentLauncherOpen: false,
        closeActiveTab: vi.fn(),
        getActiveKey,
        handleNewBrowserTab: vi.fn(),
        handleOpenThemePicker: vi.fn(),
        handleOpenAppPreferences: vi.fn(),
        setIsCommandPaletteOpen,
        setIsCommandHistoryOpen: vi.fn(),
        setIsNewProjectModalOpen: vi.fn()
      })
    )
    const ctrlFTerm = dispatchKeyDown('f', { ctrlKey: true })
    expect(ctrlFTerm.defaultPrevented).toBe(true)
    terminalView.unmount()
  })

  it('bypasses browser-reserved persisted customKey on web without mutating desktop preference', async () => {
    persistenceMock.read.mockResolvedValue({
      success: true,
      data: {
        closeTab: { ...DEFAULT_KEYBOARD_SHORTCUTS.closeTab, customKey: 'ctrl+w' },
        newTerminal: { ...DEFAULT_KEYBOARD_SHORTCUTS.newTerminal, customKey: 'ctrl+t' },
        commandHistory: { ...DEFAULT_KEYBOARD_SHORTCUTS.commandHistory, customKey: 'ctrl+r' },
        sidebarToggle: { ...DEFAULT_KEYBOARD_SHORTCUTS.sidebarToggle, customKey: 'ctrl+alt+j' }
      }
    })

    renderHook(() => useKeyboardShortcutsLoader())
    await waitFor(() => expect(useKeyboardShortcutsStore.getState().isLoaded).toBe(true))

    // Persisted customKey stays intact in store (never rewritten or cleared)
    const stored = useKeyboardShortcutsStore.getState().shortcuts
    expect(stored.closeTab.customKey).toBe('ctrl+w')
    expect(stored.newTerminal.customKey).toBe('ctrl+t')
    expect(stored.commandHistory.customKey).toBe('ctrl+r')
    expect(persistenceMock.write).not.toHaveBeenCalled()
    expect(persistenceMock.writeDebounced).not.toHaveBeenCalled()

    // Web runtime resolves browser-reserved customKeys to web-safe defaults, while non-reserved customKey works
    const { result } = renderHook(() => useShortcutLabels())
    expect(result.current.getActiveKey('closeTab')).toBe('alt+w')
    expect(result.current.getActiveKey('newTerminal')).toBe('alt+t')
    expect(result.current.getActiveKey('commandHistory')).toBe('')
    expect(result.current.getActiveKey('sidebarToggle')).toBe('ctrl+alt+j')
  })

  it('disables write actions with localized read-only reason in BotHomePanel and GroupHomePanel', async () => {
    // Server capability cache is fail-closed (admitted: false)
    useBotItemsStore.setState({
      itemsBySlug: { 'ui-bot': [SAMPLE_NEEDS_YOU_ITEM] },
      loaded: { 'ui-bot': true },
      refreshing: {}
    })
    useBotGroupsStore.setState({
      groups: [SAMPLE_GROUP_HOME.group],
      homesByGroup: { g1: SAMPLE_GROUP_HOME },
      refreshHome: vi.fn(async () => undefined)
    })

    // English read-only check on BotHomePanel
    const botView = render(<BotHomePanel botSlug="ui-bot" />)
    expect(screen.getByTestId('bot-home-read-only-notice')).toHaveTextContent(
      READ_ONLY_SERVER_REASON
    )
    const approveBtn = screen.getByRole('button', { name: 'Approve' })
    expect(approveBtn).toBeDisabled()
    expect(approveBtn).toHaveAttribute('title', READ_ONLY_SERVER_REASON)
    expect(screen.getByTestId('bot-home-new-automation-trigger')).toBeDisabled()
    fireEvent.click(approveBtn)
    expect(botItemMock.answerBotItem).not.toHaveBeenCalled()
    botView.unmount()

    // Chinese (zh-CN) read-only check on GroupHomePanel
    useAppSettingsStore.setState((state) => ({
      settings: { ...state.settings, language: 'zh-CN' }
    }))
    const groupView = render(<GroupHomePanel groupId="g1" />)
    const expectedZh = '当前服务器对远程客户端为只读模式'
    expect(screen.getByTestId('bot-home-read-only-notice')).toHaveTextContent(expectedZh)
    const groupApproveBtn = screen.getByRole('button', { name: 'Approve' })
    expect(groupApproveBtn).toBeDisabled()
    expect(groupApproveBtn).toHaveAttribute('title', expectedZh)
    fireEvent.click(groupApproveBtn)
    expect(botItemMock.answerBotItem).not.toHaveBeenCalled()
    groupView.unmount()
  })
})

describe('Item #274 Slot A — desktop (Tauri) remains unaffected', () => {
  beforeEach(() => {
    setDesktopMode()
  })

  it('keeps Ctrl+1-9 project switching and persisted desktop customKeys intact on desktop', () => {
    const selectProject = vi.fn()
    useKeyboardShortcutsStore.getState().setShortcuts({
      ...getDefaultKeyboardShortcuts(),
      closeTab: { ...DEFAULT_KEYBOARD_SHORTCUTS.closeTab, customKey: 'ctrl+w' },
      newTerminal: { ...DEFAULT_KEYBOARD_SHORTCUTS.newTerminal, customKey: 'ctrl+t' }
    })

    const { result } = renderHook(() => useShortcutLabels())
    expect(result.current.getActiveKey('closeTab')).toBe('ctrl+w')
    expect(result.current.getActiveKey('newTerminal')).toBe('ctrl+t')

    renderHook(() =>
      useWorkspaceKeyboard({
        activeTab: undefined,
        activeProjectId: 'p1',
        projects: PROJECTS,
        selectProject,
        isWorkspaceRoute: true,
        isAgentLauncherOpen: false,
        closeActiveTab: vi.fn(),
        getActiveKey: result.current.getActiveKey,
        handleNewBrowserTab: vi.fn(),
        handleOpenThemePicker: vi.fn(),
        handleOpenAppPreferences: vi.fn(),
        setIsCommandPaletteOpen: vi.fn(),
        setIsCommandHistoryOpen: vi.fn(),
        setIsNewProjectModalOpen: vi.fn()
      })
    )

    const ctrl2 = dispatchKeyDown('2', { ctrlKey: true })
    expect(ctrl2.defaultPrevented).toBe(true)
    expect(selectProject).toHaveBeenCalledWith('p2')
  })
})
