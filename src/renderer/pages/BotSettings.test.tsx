import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'

// Radix Select scrolls the active option into view; jsdom has no scrollIntoView.
window.HTMLElement.prototype.scrollIntoView = vi.fn()

const { api, clipboard, acpState } = vi.hoisted(() => ({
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
    getComposioStatus: vi.fn(),
    saveComposioKey: vi.fn(),
    deleteComposioKey: vi.fn(),
    startComposioOAuth: vi.fn(),
    previewBot: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    openBotFolder: vi.fn(),
    listBotMemoryEntries: vi.fn(),
    addBotMemoryEntry: vi.fn(),
    updateBotMemoryEntry: vi.fn(),
    deleteBotMemoryEntry: vi.fn(),
    listBotMemoryChangelog: vi.fn(),
    openBotMemoryFile: vi.fn()
  },
  clipboard: {
    writeText: vi.fn(async () => undefined)
  },
  acpState: {
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ],
    mcpServers: [{ id: 'mcp-1', name: 'Linear' }],
    agentOptionsCache: {}
  }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard,
  windowApi: {
    minimize: vi.fn(async () => undefined),
    toggleMaximize: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    isMaximized: vi.fn(async () => false),
    onMaximizeChange: vi.fn(() => () => undefined)
  }
}))
vi.mock('@/lib/tauri-traffic-lights', () => ({
  setTrafficLightsHidden: vi.fn(async () => undefined)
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
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import { useAppSettingsStore } from '@/stores/app-settings-store'
import { resetBotConnectorsStoreForTests } from '@/stores/bot-connectors-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotSettingsModal } from './BotSettings'

const DEV_BOT = {
  slug: 'dev',
  name: 'Dev',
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
  skills: ['notes'],
  folderPath: 'C:/data/bots/dev'
}

beforeEach(() => {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
  api.listBots.mockResolvedValue({ ok: true, data: [DEV_BOT] })
  api.readBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '# Soul', exists: true, bytes: 6 }
  })
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
  })
  api.listBotMemoryTopics.mockResolvedValue({ ok: true, data: [{ name: 'decisions', bytes: 32 }] })
  api.listBotSkills.mockResolvedValue({
    ok: true,
    data: [{ name: 'notes', description: 'Notes skill', bytes: 48 }]
  })
  api.readBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '# Notes' } })
  api.writeBotSkill.mockResolvedValue({ ok: true, data: { name: 'notes', content: '# Notes' } })
  api.readBotPrivateMcp.mockResolvedValue({ ok: true, data: { servers: [] } })
  api.saveBotPrivateMcp.mockResolvedValue({ ok: true, data: { servers: [] } })
  api.listConnectorStatuses.mockResolvedValue({
    ok: true,
    data: [
      {
        id: 'github',
        name: 'GitHub',
        description: 'GitHub via gh',
        state: 'connected',
        connected: true,
        available: true,
        account: 'octo',
        host: 'github.com'
      },
      {
        id: 'google',
        name: 'Google (Gmail)',
        description: 'Google via gog',
        state: 'not_connected',
        connected: false,
        available: true,
        guidance: '运行 gog auth login 后刷新探测'
      },
      {
        id: 'slack',
        name: 'Slack',
        description: 'Slack',
        state: 'coming_soon',
        connected: false,
        available: false
      },
      {
        id: 'linear',
        name: 'Linear',
        description: 'Linear',
        state: 'coming_soon',
        connected: false,
        available: false
      }
    ]
  })
  api.readBotConnectors.mockResolvedValue({
    ok: true,
    data: {
      github: { enabled: false, repos: [] },
      google: { enabled: false, account: null }
    }
  })
  api.saveBotConnectors.mockImplementation(async (_slug: string, config: unknown) => ({
    ok: true,
    data: config
  }))
  api.getComposioStatus.mockResolvedValue({ ok: true, data: { configured: false, accounts: [] } })
  api.saveComposioKey.mockResolvedValue({ ok: true, data: { configured: false, accounts: [] } })
  api.deleteComposioKey.mockResolvedValue({ ok: true, data: { configured: false, accounts: [] } })
  api.startComposioOAuth.mockResolvedValue({
    ok: true,
    data: { appSlug: 'notion', redirectUrl: 'https://auth.composio.dev/link/notion' }
  })
  resetBotConnectorsStoreForTests()
  api.previewBot.mockResolvedValue({
    ok: true,
    data: {
      instructions: '# Compiled Soul',
      skills: [],
      sources: [{ path: 'SOUL.md', bytes: 6, included: true }],
      bytes: 16
    }
  })
  api.saveBot.mockResolvedValue({ ok: true, data: DEV_BOT })
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/dev' })
  api.listBotMemoryEntries.mockResolvedValue({ ok: true, data: [] })
  api.listBotMemoryChangelog.mockResolvedValue({ ok: true, data: [] })
  api.openBotMemoryFile.mockResolvedValue({
    ok: true,
    data: { path: 'C:/data/bots/dev/MEMORY.md' }
  })
  api.addBotMemoryEntry.mockImplementation(async (_slug: string, content: string) => ({
    ok: true,
    data: {
      id: 'line-new',
      lineIndex: 0,
      date: '2026-12-25',
      time: '10:00',
      content,
      rawLine: `- 2026-12-25 10:00 ${content}`
    }
  }))
  api.updateBotMemoryEntry.mockImplementation(
    async (_slug: string, id: string, content: string) => ({
      ok: true,
      data: {
        id,
        lineIndex: 2,
        date: '2026-12-20',
        time: null,
        content,
        rawLine: `- 2026-12-20 ${content}`
      }
    })
  )
  api.deleteBotMemoryEntry.mockResolvedValue({ ok: true, data: { deleted: true } })
  useBotWorkspaceStore.setState({
    bots: [DEV_BOT],
    loaded: true,
    busySlug: null
  })
  useProjectStore.setState({ projects: [], activeProjectId: '' } as never)
  act(() => useSettingsModalStore.getState().openBot('dev', 'general'))
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
  vi.clearAllMocks()
  resetBotConnectorsStoreForTests()
  useAppSettingsStore.getState().updateSetting('language', 'en')
  act(() => useSettingsModalStore.getState().close())
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null })
})

describe('BotSettingsModal (full-window)', () => {
  it('renders inside SettingsWindow with read-only managed folder, a default project control, and copies path', async () => {
    render(<BotSettingsModal />)

    expect(await screen.findByText('C:/data/bots/dev')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Default project' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /复制路径/ }))
    expect(clipboard.writeText).toHaveBeenCalledWith('C:/data/bots/dev')

    fireEvent.click(screen.getByRole('switch', { name: '启用此 Bot' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', enabled: false })
  })

  it('preserves a native memory mode and custom working directory when renaming', async () => {
    const nativeBot = {
      ...DEV_BOT,
      memoryMode: 'native' as const,
      defaultWorkingDir: '/work/dev'
    }
    api.listBots.mockResolvedValue({ ok: true, data: [nativeBot] })
    useBotWorkspaceStore.setState({
      bots: [nativeBot],
      loaded: true,
      busySlug: null
    })
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')

    fireEvent.change(screen.getByLabelText('显示名称'), {
      target: { value: 'Renamed' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      name: 'Renamed',
      memoryMode: 'native',
      defaultWorkingDir: '/work/dev'
    })
  })

  it('preserves a disabled memory mode and custom working directory when toggling Enabled', async () => {
    const offBot = {
      ...DEV_BOT,
      memoryMode: 'off' as const,
      defaultWorkingDir: '/custom/workspace'
    }
    api.listBots.mockResolvedValue({ ok: true, data: [offBot] })
    useBotWorkspaceStore.setState({
      bots: [offBot],
      loaded: true,
      busySlug: null
    })
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')

    fireEvent.click(screen.getByRole('switch', { name: '启用此 Bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      enabled: false,
      memoryMode: 'off',
      defaultWorkingDir: '/custom/workspace'
    })
  })

  it('shows unsaved Markdown edits in the shared footer and sends the read revision back', async () => {
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content: target === 'SOUL.md' ? '# Soul' : '',
        exists: true,
        bytes: 6,
        revision: target === 'SOUL.md' ? 'rev-soul' : 'rev-empty'
      }
    }))
    api.writeBotFile.mockResolvedValue({
      ok: true,
      data: {
        target: 'SOUL.md',
        content: '# Soul edited',
        exists: true,
        bytes: 12,
        revision: 'rev-next'
      }
    })

    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    fireEvent.click(screen.getByRole('button', { name: '灵魂' }))
    const soul = (await screen.findByRole('textbox', { name: 'SOUL.md' })) as HTMLTextAreaElement
    expect(soul.value).toBe('# Soul')

    fireEvent.change(soul, { target: { value: '# Soul edited' } })
    expect(await screen.findByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalledTimes(2))
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'SOUL.md', '# Soul edited', 'rev-soul')
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'USER.md', '', 'rev-empty')
  })

  it('renders two-tab Memory management and opens MEMORY.md file', async () => {
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content:
          target === 'MEMORY.md' ? '# Memory\n\n- 2026-12-20 Keep replies concise\n' : '# Soul',
        exists: true,
        bytes: 48
      }
    }))
    api.listBotMemoryEntries.mockResolvedValue({
      ok: true,
      data: [
        {
          id: 'line-2',
          lineIndex: 2,
          date: '2026-12-20',
          time: null,
          content: 'Keep replies concise',
          rawLine: '- 2026-12-20 Keep replies concise'
        }
      ]
    })
    api.openBotMemoryFile.mockResolvedValue({
      ok: true,
      data: { path: 'C:/data/bots/dev/MEMORY.md' }
    })
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')

    fireEvent.click(screen.getByRole('button', { name: '记忆' }))
    expect(await screen.findByTestId('bot-memory-manage-panel')).toBeInTheDocument()
    expect(await screen.findByText('Keep replies concise')).toBeInTheDocument()
    expect(api.listBotMemoryEntries).toHaveBeenCalledWith('dev')

    fireEvent.click(screen.getByTestId('bot-memory-open-file'))
    await waitFor(() => expect(api.openBotMemoryFile).toHaveBeenCalledWith('dev'))
    expect(api.openBotFolder).not.toHaveBeenCalled()
  })

  it('configures the default project into the single defaultWorkingDir field (plain folder and Git project)', async () => {
    useProjectStore.setState({
      projects: [
        { id: 'plain', name: 'Notes', color: 'blue', path: '/work/notes', isGitRepo: false },
        { id: 'repo', name: 'Repo', color: 'green', path: '/work/repo', isGitRepo: true }
      ],
      activeProjectId: ''
    } as never)
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')

    fireEvent.click(screen.getByRole('combobox', { name: 'Default project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Notes' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      defaultWorkingDir: '/work/notes'
    })
    expect(api.saveBot.mock.calls[0][0]).not.toHaveProperty('defaultProject')

    fireEvent.click(screen.getByRole('combobox', { name: 'Default project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Repo' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(2))
    expect(api.saveBot.mock.calls[1][0]).toMatchObject({
      slug: 'dev',
      defaultWorkingDir: '/work/repo'
    })
  })

  it('clears the default project back to null through defaultWorkingDir', async () => {
    const botWithDefault = { ...DEV_BOT, defaultWorkingDir: '/work/notes' }
    api.listBots.mockResolvedValue({ ok: true, data: [botWithDefault] })
    useBotWorkspaceStore.setState({ bots: [botWithDefault], loaded: true, busySlug: null })
    useProjectStore.setState({
      projects: [{ id: 'plain', name: 'Notes', color: 'blue', path: '/work/notes' }],
      activeProjectId: ''
    } as never)
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    expect(screen.getByRole('combobox', { name: 'Default project' })).toHaveTextContent('Notes')

    fireEvent.click(screen.getByRole('button', { name: 'Clear default project' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      defaultWorkingDir: null
    })
  })

  it('switches the default project labels between English and natural zh-CN copy', async () => {
    useProjectStore.setState({
      projects: [{ id: 'notes', name: 'Notes', color: 'blue', path: '/work/notes' }],
      activeProjectId: ''
    } as never)
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    expect(screen.getByRole('combobox', { name: 'Default project' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('combobox', { name: 'Default project' }))
    expect(
      await screen.findByRole('option', { name: 'Not set (last project or Bot root)' })
    ).toBeInTheDocument()
    cleanup()

    act(() => useAppSettingsStore.getState().updateSetting('language', 'zh-CN'))
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    expect(screen.getByRole('combobox', { name: '默认项目' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('combobox', { name: '默认项目' }))
    expect(
      await screen.findByRole('option', { name: '未设置（上次项目或 Bot 根目录）' })
    ).toBeInTheDocument()
    cleanup()

    act(() => useAppSettingsStore.getState().updateSetting('language', 'en'))
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    expect(screen.getByRole('combobox', { name: 'Default project' })).toBeInTheDocument()
  })

  it('shows a stale saved defaultWorkingDir without dropping it until cleared', async () => {
    const staleBot = { ...DEV_BOT, defaultWorkingDir: '/work/removed' }
    api.listBots.mockResolvedValue({ ok: true, data: [staleBot] })
    useBotWorkspaceStore.setState({ bots: [staleBot], loaded: true, busySlug: null })
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    expect(screen.getByRole('combobox', { name: 'Default project' })).toHaveTextContent(
      'Invalid folder (/work/removed)'
    )

    fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Still Here' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Still Here',
      defaultWorkingDir: '/work/removed'
    })
  })

  it('omits Soul injection preview, uses Orca Connectors list/catalog, and supports deletion', async () => {
    render(<BotSettingsModal />)

    // Soul is pure SOUL.md without injection preview
    fireEvent.click(screen.getByRole('button', { name: '灵魂' }))
    expect(await screen.findByRole('textbox', { name: 'SOUL.md' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看编译结果' })).toBeNull()

    // Connectors Level 1 shows clean empty state with no boilerplate or fake coming-soon placeholders
    fireEvent.click(screen.getByRole('button', { name: '连接器' }))
    expect(await screen.findByTestId('bot-connectors-empty')).toBeInTheDocument()
    expect(screen.queryByText(/Slack 与 Linear 即将支持/)).toBeNull()
    expect(screen.getByTestId('bot-connectors-add')).toBeInTheDocument()

    // Delete via confirm dialog
    fireEvent.click(screen.getByRole('button', { name: '常规' }))
    fireEvent.click(screen.getByRole('button', { name: /删除 Bot/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('dev'))
    expect(useSettingsModalStore.getState().view).toBeNull()
  })

  it('adds connectors from catalog, persists scope and manual refresh from connector detail view', async () => {
    render(<BotSettingsModal />)
    await screen.findByText('C:/data/bots/dev')
    fireEvent.click(screen.getByRole('button', { name: '连接器' }))
    expect(await screen.findByTestId('bot-connectors-empty')).toBeInTheDocument()

    // Open catalog and add GitHub + Google
    fireEvent.click(screen.getByTestId('bot-connectors-add'))
    fireEvent.click(await screen.findByTestId('catalog-add-github'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenCalledWith('dev', {
        github: { enabled: true, repos: [] },
        google: { enabled: false, account: null },
        composio: { enabled: false, apps: [] }
      })
    )
    fireEvent.click(await screen.findByTestId('catalog-add-google'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenLastCalledWith('dev', {
        github: { enabled: true, repos: [] },
        google: { enabled: true, account: null },
        composio: { enabled: false, apps: [] }
      })
    )

    // Enter GitHub detail view and add repo scope + trigger refresh
    fireEvent.click(await screen.findByTestId('catalog-manage-github'))
    expect(await screen.findByTestId('connector-detail-github')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('connector-github-repo-input'), {
      target: { value: 'owner/repo, other/project' }
    })
    fireEvent.click(screen.getByTestId('connector-github-repo-add'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenLastCalledWith('dev', {
        github: { enabled: true, repos: ['owner/repo', 'other/project'] },
        google: { enabled: true, account: null },
        composio: { enabled: false, apps: [] }
      })
    )

    fireEvent.keyDown(screen.getByTestId('connector-detail-menu-trigger'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('connector-menu-refresh'))
    await waitFor(() => expect(api.listConnectorStatuses).toHaveBeenCalledWith(true))

    // Back to Level 1, enter Google detail view and save account email
    fireEvent.click(screen.getByTestId('connector-detail-back'))
    fireEvent.click(await screen.findByTestId('bot-connector-card-google'))
    const account = await screen.findByTestId('connector-google-account-input')
    fireEvent.change(account, { target: { value: 'owner@gmail.com' } })
    fireEvent.blur(account)
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenLastCalledWith('dev', {
        github: { enabled: true, repos: ['owner/repo', 'other/project'] },
        google: { enabled: true, account: 'owner@gmail.com' },
        composio: { enabled: false, apps: [] }
      })
    )
  })
})
