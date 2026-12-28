import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, clipboard, acpState, log } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    readBotSkill: vi.fn(),
    writeBotSkill: vi.fn(),
    readBotPrivateMcp: vi.fn(),
    saveBotPrivateMcp: vi.fn(),
    listConnectorStatuses: vi.fn(),
    readBotConnectors: vi.fn(),
    saveBotConnectors: vi.fn(),
    previewBot: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    openBotFolder: vi.fn()
  },
  clipboard: {
    writeText: vi.fn(async () => undefined)
  },
  acpState: {
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ],
    mcpServers: [
      { id: 'mcp-1', name: 'Linear' },
      { id: 'mcp-2', name: 'GitHub' }
    ],
    agentOptionsCache: {},
    sessions: {},
    sessionIndex: []
  },
  log: vi.fn(async () => undefined)
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard,
  filesystemApi: {
    grantFsScope: vi.fn(async () => ({ success: true, data: { granted: [], failed: [] } }))
  },
  persistenceApi: {
    read: vi.fn(),
    write: vi.fn(async () => ({ success: true, data: undefined })),
    writeDebounced: vi.fn(async () => ({ success: true, data: undefined })),
    delete: vi.fn(async () => ({ success: true, data: undefined }))
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: log }))
vi.mock('@/hooks/use-agent-skills', () => ({
  useAgentSkills: () => ({ skills: [], loading: false, reload: vi.fn() })
}))
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: Object.assign(
    (selector: (state: typeof acpState) => unknown) => selector(acpState),
    {
      getState: () => acpState
    }
  )
}))
vi.mock('@/components/bots/BotModelPicker', () => ({
  BotModelPicker: () => <div data-testid="mock-bot-model-picker">Claude Code</div>
}))
vi.mock('@/components/file-explorer/FileExplorer', () => ({
  FileExplorer: () => <div data-testid="file-explorer" />
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import { SidePanelColumn } from '@/components/shell/SidePanelColumn'
import { botToVirtualProject, parseWorkspaceTarget } from '@/lib/workspace-target'
import { resetBotSettingsDrillForTests } from '@/pages/bot-settings/bot-settings-drill-store'
import { resetBotConnectorsStoreForTests } from '@/stores/bot-connectors-store'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { resetBotSettingsDraftsForTests } from '@/stores/bot-settings-draft-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import {
  resetShellLayoutStoreForTests,
  useShellLayoutStore,
  useSidePanelVisible
} from '@/stores/shell-layout-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

function makeBot(slug: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    slug,
    name,
    avatar: 'thumbs:orca:d8e6f8',
    engineBinding: { kind: 'acp' as const, agentId: 'agent-1', providerId: null, model: null },
    memoryMode: 'trellis' as const,
    includeUserMd: true,
    mcpMode: 'inherit' as const,
    mcpServerIds: [],
    skillMode: 'inherit' as const,
    skillNames: [],
    permissionBias: 'same-as-chat' as const,
    enabled: true,
    extraArgs: [],
    defaultWorkingDir: null,
    soulBytes: 24,
    memoryLines: 2,
    skills: [],
    folderPath: `C:/data/bots/${slug}`,
    ...overrides
  }
}

const ARCH_BOT = makeBot('arch', 'Arch', {
  mcpMode: 'isolated' as const,
  mcpServerIds: ['mcp-1']
})
const UI_BOT = makeBot('ui', 'UI Bot')

function leaf(paneId: string, sessionId: string) {
  return {
    type: 'leaf' as const,
    id: paneId,
    tabs: [{ type: 'agent-chat' as const, id: `chat-${sessionId}`, sessionId }],
    activeTabId: `chat-${sessionId}`
  }
}

function tree(paneId: string, sessionId: string) {
  return {
    root: leaf(paneId, sessionId),
    activePaneId: paneId,
    fullscreenPaneId: null,
    agentLauncherPaneId: null,
    agentBrowserPaneId: null
  }
}

function WorkspaceHarness(): React.JSX.Element {
  const activeId = useWorkspaceStore((state) => state.activeProjectId)
  const root = useWorkspaceStore((state) => state.root)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const target = parseWorkspaceTarget(activeId)
  const bot =
    target.kind === 'bot' ? bots.find((candidate) => candidate.slug === target.slug) : undefined
  const visible = useSidePanelVisible(activeId)
  const activeLeaf = root.type === 'leaf' ? root : null
  const activeTab = activeLeaf?.tabs.find((tab) => tab.id === activeLeaf.activeTabId)
  return (
    <div>
      <main data-testid="chat-canvas">
        {activeTab && activeTab.type === 'agent-chat' ? activeTab.sessionId : 'no-chat'}
      </main>
      {bot && visible ? <SidePanelColumn activeProject={botToVirtualProject(bot)} /> : null}
    </div>
  )
}

function fileOutcome(slug: string, target: string) {
  return {
    ok: true as const,
    data: {
      target,
      content: `# ${target} for ${slug}`,
      exists: true,
      bytes: 16,
      revision: `rev-${slug}-${target}`
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  resetBotSettingsDraftsForTests()
  resetBotSettingsDrillForTests()
  resetBotConnectorsStoreForTests()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'ready',
    sidePanelVisible: false,
    sidePanelVisibleByProject: { 'bot:arch': true, 'bot:ui': true },
    lastColumnTabByProject: { 'bot:arch': 'settings', 'bot:ui': 'settings' },
    botSettingsPageByProject: { 'bot:arch': 'tools', 'bot:ui': 'general' }
  })
  useProjectStore.setState({ projects: [], activeProjectId: '' })
  useBotGroupsStore.setState({ groups: [], homesByGroup: {}, selectedProjectByGroup: {} })
  useBotWorkspaceStore.setState({
    bots: [ARCH_BOT, UI_BOT],
    loaded: true,
    busySlug: null,
    busyKind: null
  })
  useWorkspaceStore.setState({
    activeProjectId: 'bot:arch',
    parkedTrees: { 'bot:ui': tree('pane-ui', 'chat-ui') },
    ...tree('pane-arch', 'chat-arch')
  } as never)
  api.listBots.mockResolvedValue({ ok: true, data: [ARCH_BOT, UI_BOT] })
  api.readBotFile.mockImplementation(async (slug: string, target: string) =>
    fileOutcome(slug, target)
  )
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  api.listBotMemoryTopics.mockResolvedValue({ ok: true, data: [] })
  api.listBotSkills.mockResolvedValue({ ok: true, data: [] })
  api.readBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '' } })
  api.writeBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '' } })
  api.readBotPrivateMcp.mockResolvedValue({ ok: true, data: { servers: [] } })
  api.saveBotPrivateMcp.mockResolvedValue({ ok: true, data: { servers: [] } })
  api.listConnectorStatuses.mockResolvedValue({ ok: true, data: [] })
  api.readBotConnectors.mockResolvedValue({
    ok: true,
    data: { github: { enabled: false, repos: [] }, google: { enabled: false, account: null } }
  })
  api.previewBot.mockResolvedValue({
    ok: true,
    data: { instructions: '', skills: [], sources: [], bytes: 0 }
  })
  api.saveBot.mockImplementation(async (input: { slug: string; name: string }) => ({
    ok: true,
    data: { ...(input.slug === 'arch' ? ARCH_BOT : UI_BOT), name: input.name }
  }))
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/arch' })
})

afterEach(() => {
  cleanup()
  resetBotSettingsDraftsForTests()
  resetBotSettingsDrillForTests()
  resetBotConnectorsStoreForTests()
  resetShellLayoutStoreForTests()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
  useWorkspaceStore.setState({
    activeProjectId: '',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
    activePaneId: 'pane-1'
  } as never)
})

describe('Bot settings workspace switch (#144)', () => {
  it('restores A chat + MCP, B settings and each draft through A chat+MCP → B settings → A → B', async () => {
    render(<WorkspaceHarness />)

    expect(screen.getByTestId('chat-canvas')).toHaveTextContent('chat-arch')
    expect(await screen.findByText('Linear')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Linear' })).toHaveAttribute('data-state', 'checked')

    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const archName = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(archName.value).toBe('Arch'))
    fireEvent.change(archName, { target: { value: 'Arch draft' } })
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-tools'))
    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()

    act(() => useWorkspaceStore.getState().activateProject('bot:ui'))

    expect(screen.getByTestId('chat-canvas')).toHaveTextContent('chat-ui')
    const uiName = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(uiName.value).toBe('UI Bot'))
    expect(screen.queryByText('Linear')).toBeNull()
    expect(screen.queryByText('有未保存的更改')).toBeNull()
    fireEvent.change(uiName, { target: { value: 'UI draft' } })
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()

    act(() => useWorkspaceStore.getState().activateProject('bot:arch'))

    expect(screen.getByTestId('chat-canvas')).toHaveTextContent('chat-arch')
    expect(await screen.findByText('Linear')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Linear' })).toHaveAttribute('data-state', 'checked')
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    expect(((await screen.findByLabelText('显示名称')) as HTMLInputElement).value).toBe(
      'Arch draft'
    )

    act(() => useWorkspaceStore.getState().activateProject('bot:ui'))

    expect(screen.getByTestId('chat-canvas')).toHaveTextContent('chat-ui')
    expect(((await screen.findByLabelText('显示名称')) as HTMLInputElement).value).toBe('UI draft')
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    expect(useShellLayoutStore.getState().lastColumnTabByProject).toEqual({
      'bot:arch': 'settings',
      'bot:ui': 'settings'
    })
    expect(useShellLayoutStore.getState().botSettingsPageByProject).toEqual({
      'bot:arch': 'general',
      'bot:ui': 'general'
    })
    expect(useShellLayoutStore.getState().sidePanelVisible).toBe(false)
  })
})
