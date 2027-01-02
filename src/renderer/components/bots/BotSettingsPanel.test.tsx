import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetServerCapabilityCache, primeServerCapability } from '@/lib/tauri-runtime'

const { api, clipboard, acpState, log, agentSkills } = vi.hoisted(() => ({
  agentSkills: {
    current: [] as Array<{ name: string; description: string; scope: string; path: string }>
  },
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
    mcpServers: [
      { id: 'mcp-1', name: 'Linear' },
      { id: 'mcp-2', name: 'GitHub' }
    ],
    agentOptionsCache: {},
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
  useAgentSkills: () => ({ skills: agentSkills.current, loading: false, reload: vi.fn() })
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

import { BotSettingsPanel } from '@/components/bots/BotSettingsPanel'
import { resetFallbackMemoryChangelogForTests } from '@/components/bots/bot-settings/bot-memory-adapter'
import { resetBotConnectorsStoreForTests } from '@/stores/bot-connectors-store'
import {
  resetBotSettingsDraftsForTests,
  useBotSettingsDraftStore
} from '@/stores/bot-settings-draft-store'
import {
  resetBotSettingsDrillForTests,
  useBotSettingsDrillStore
} from '@/stores/bot-settings-drill-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'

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
    skills: ['notes'],
    folderPath: `C:/data/bots/${slug}`,
    ...overrides
  }
}

const DEV_BOT = makeBot('dev', '开发Bot')
const ARCH_BOT = makeBot('arch', '架构Bot', {
  mcpMode: 'isolated' as const,
  mcpServerIds: ['mcp-1']
})
let savedDevName = '开发Bot'

function fileOutcome(slug: string, target: string, content?: string) {
  return {
    ok: true as const,
    data: {
      target,
      content: content ?? `# ${target} for ${slug}`,
      exists: true,
      bytes: 16,
      revision: `rev-${slug}-${target}`
    }
  }
}

function renderPanel(workspaceId: string, botSlug: string) {
  return render(<BotSettingsPanel workspaceId={workspaceId} botSlug={botSlug} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  agentSkills.current = []
  resetBotSettingsDraftsForTests()
  resetBotSettingsDrillForTests()
  resetBotConnectorsStoreForTests()
  resetFallbackMemoryChangelogForTests()
  resetShellLayoutStoreForTests()
  useShellLayoutStore.setState({
    status: 'ready',
    sidePanelVisible: false,
    sidePanelVisibleByProject: {},
    lastColumnTabByProject: { 'bot:dev': 'settings', 'bot:arch': 'settings' },
    botSettingsPageByProject: {}
  })
  savedDevName = '开发Bot'
  api.listBots.mockImplementation(async () => ({
    ok: true,
    data: [{ ...DEV_BOT, name: savedDevName }, ARCH_BOT]
  }))
  api.readBotFile.mockImplementation(async (slug: string, target: string) =>
    fileOutcome(slug, target)
  )
  api.writeBotFile.mockImplementation(async (slug: string, target: string, content: string) => ({
    ok: true,
    data: {
      target,
      content,
      exists: true,
      bytes: content.length,
      revision: `rev-next-${slug}-${target}`
    }
  }))
  api.listBotMemoryTopics.mockResolvedValue({
    ok: true,
    data: [{ name: 'decisions', bytes: 32 }]
  })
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
        guidance: '运行 gog auth login'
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
  api.previewBot.mockResolvedValue({
    ok: true,
    data: {
      instructions: '# Compiled Soul',
      skills: [],
      sources: [{ path: 'SOUL.md', bytes: 6, included: true }],
      bytes: 16
    }
  })
  api.saveBot.mockImplementation(async (input: { slug: string; name: string }) => {
    if (input.slug === 'dev') savedDevName = input.name
    return {
      ok: true,
      data: { ...(input.slug === 'dev' ? DEV_BOT : ARCH_BOT), name: input.name }
    }
  })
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
        date: '2026-12-24',
        time: '09:30',
        content,
        rawLine: `- 2026-12-24 09:30 ${content}`
      }
    })
  )
  api.deleteBotMemoryEntry.mockResolvedValue({ ok: true, data: { deleted: true } })
  useBotWorkspaceStore.setState({
    bots: [DEV_BOT, ARCH_BOT],
    loaded: true,
    busySlug: null,
    busyKind: null
  })
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  primeServerCapability()
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  __resetServerCapabilityCache()
  resetBotSettingsDraftsForTests()
  resetBotSettingsDrillForTests()
  resetBotConnectorsStoreForTests()
  resetFallbackMemoryChangelogForTests()
  resetShellLayoutStoreForTests()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, busyKind: null })
})

describe('BotSettingsPanel (Orca drill-down sidebar)', () => {
  it('renders Level 1 grouped settings list without 5 sub-tabs or fake controls, and drills into subpages cleanly', async () => {
    render(
      <div>
        <main data-testid="canvas">canvas stays visible</main>
        <BotSettingsPanel workspaceId="bot:dev" botSlug="dev" />
      </div>
    )

    expect(await screen.findByTestId('bot-settings-home-list')).toBeInTheDocument()
    expect(screen.getByTestId('canvas')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Bot settings' })).toBeNull()
    expect(screen.queryByTestId('settings-window')).toBeNull()
    expect(screen.queryByTestId('bot-settings-nav')).toBeNull()
    expect(screen.getByTestId('bot-settings-panel')).toHaveAttribute('data-bot', 'dev')

    // Real entries with live summaries (including promoted 共享画像)
    expect(screen.getByTestId('bot-settings-row-general')).toHaveTextContent('开发Bot')
    expect(screen.getByTestId('bot-settings-row-agent')).toHaveTextContent('自动路由')
    expect(screen.getByTestId('bot-settings-row-agent')).not.toHaveTextContent('Claude Code')
    expect(screen.getByTestId('bot-settings-row-permission')).toHaveTextContent('与聊天相同')
    expect(screen.getByRole('switch', { name: '已启用' })).toHaveAttribute('data-state', 'checked')
    expect(screen.getByTestId('bot-settings-row-soul')).toHaveTextContent('SOUL.md')
    expect(screen.getByTestId('bot-settings-row-user')).toHaveTextContent('已启用')
    expect(screen.getByTestId('bot-settings-row-memory')).toHaveTextContent('2 条')
    expect(screen.getByTestId('bot-settings-row-connectors')).toHaveTextContent('连接器')
    expect(screen.getByTestId('bot-settings-row-tools')).toHaveTextContent('工具')
    expect(screen.getByTestId('bot-settings-row-skills')).toHaveTextContent('技能')
    expect(screen.getByTestId('bot-settings-row-tools')).toHaveTextContent('2')
    expect(screen.getByTestId('bot-settings-delete')).toHaveTextContent('删除 Bot…')

    // Zero fake buttons from the Orca reference image
    expect(screen.queryByText('电脑')).toBeNull()
    expect(screen.queryByText('工具（MCP）')).toBeNull()
    expect(screen.queryByText('谁可以提问')).toBeNull()
    expect(screen.queryByText('分享')).toBeNull()
    expect(screen.queryByText('通知')).toBeNull()
    expect(screen.queryByText('多久算长期无活动')).toBeNull()

    // Drill into General subpage
    fireEvent.click(screen.getByTestId('bot-settings-row-general'))
    expect(await screen.findByText('C:/data/bots/dev')).toBeInTheDocument()
    expect(screen.getByTestId('bot-settings-back')).toHaveTextContent('开发Bot/设置')
    expect(screen.getByTestId('bot-settings-subpage-title')).toHaveTextContent('常规')

    // Return to Level 1 and drill into MCP subpage
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    expect(await screen.findByTestId('bot-settings-home-list')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('bot-settings-row-tools'))
    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    expect(screen.queryByText(/（MCP）|\(MCP\)/)).toBeNull()
    expect(screen.queryByText('私有 MCP 服务器')).toBeNull()
    expect(screen.queryByRole('button', { name: '添加私有 MCP' })).toBeNull()
    expect(useShellLayoutStore.getState().botSettingsPageByProject['bot:dev']).toBe('tools')
    expect(screen.getByTestId('bot-settings-subpage-title')).toHaveTextContent('工具')
    expect(screen.getByTestId('bot-settings-subpage-title')).not.toHaveTextContent('MCP')
  })

  it('reuses the MCP server selection form and keeps the selected page per workspace', async () => {
    useShellLayoutStore.setState({
      botSettingsPageByProject: { 'bot:arch': 'tools' }
    })
    renderPanel('bot:arch', 'arch')

    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    expect(screen.getByText('Linear')).toBeInTheDocument()
    expect(screen.getByText('GitHub')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Linear' })).toHaveAttribute('data-state', 'checked')
    expect(screen.getByRole('switch', { name: 'GitHub' })).toHaveAttribute(
      'data-state',
      'unchecked'
    )
    expect(useShellLayoutStore.getState().botSettingsPageByProject['bot:arch']).toBe('tools')
  })

  it('keeps unsaved edits per workspace and restores them when switching back', async () => {
    const view = renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const nameInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('开发Bot'))
    fireEvent.change(nameInput, { target: { value: '开发Bot 已改' } })
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-soul'))
    const soul = (await screen.findByRole('textbox', { name: 'SOUL.md' })) as HTMLTextAreaElement
    await waitFor(() => expect(soul.value).toBe('# SOUL.md for dev'))
    fireEvent.change(soul, { target: { value: '# Dev edited soul' } })
    expect(useShellLayoutStore.getState().botSettingsPageByProject['bot:dev']).toBe('soul')

    view.unmount()
    const other = renderPanel('bot:arch', 'arch')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const archInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(archInput.value).toBe('架构Bot'))
    expect(screen.queryByText('有未保存的更改')).toBeNull()
    fireEvent.change(archInput, { target: { value: '架构Bot 已改' } })
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-tools'))
    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    expect(useShellLayoutStore.getState().botSettingsPageByProject['bot:arch']).toBe('tools')

    other.unmount()
    const backToDev = renderPanel('bot:dev', 'dev')
    const backSoul = (await screen.findByRole('textbox', {
      name: 'SOUL.md'
    })) as HTMLTextAreaElement
    expect(backSoul.value).toBe('# Dev edited soul')
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    expect(((await screen.findByLabelText('显示名称')) as HTMLInputElement).value).toBe(
      '开发Bot 已改'
    )

    backToDev.unmount()
    renderPanel('bot:arch', 'arch')
    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    expect(((await screen.findByLabelText('显示名称')) as HTMLInputElement).value).toBe(
      '架构Bot 已改'
    )
  })

  it('returns to root without letting an old persisted page revive after back', async () => {
    useShellLayoutStore.setState({ botSettingsPageByProject: { 'bot:dev': 'tools' } })
    const view = renderPanel('bot:dev', 'dev')
    expect(await screen.findByTestId('bot-settings-subpage-tools')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('bot-settings-back'))

    expect(await screen.findByTestId('bot-settings-home-list')).toBeInTheDocument()
    expect(useShellLayoutStore.getState().botSettingsPageByProject['bot:dev']).toBeUndefined()
    expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:dev']).toBe('root')
    view.unmount()

    // Simulate a fresh in-memory drill store: only the old persisted page could revive.
    resetBotSettingsDrillForTests()
    renderPanel('bot:dev', 'dev')
    expect(await screen.findByTestId('bot-settings-home-list')).toBeInTheDocument()
  })

  it('keeps the unsaved-changes footer and draft after returning to root', async () => {
    renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const nameInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('开发Bot'))
    fireEvent.change(nameInput, { target: { value: '开发Bot 根页草稿' } })
    expect(await screen.findByTestId('bot-settings-footer')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('bot-settings-back'))

    expect(await screen.findByTestId('bot-settings-home-list')).toBeInTheDocument()
    expect(screen.getByTestId('bot-settings-footer')).toBeInTheDocument()
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:dev']).toBe('root')
    const scope = useBotSettingsDraftStore.getState().scopes['bot:dev']
    expect(scope?.draft?.name).toBe('开发Bot 根页草稿')
    expect(scope?.hasManifestChanges).toBe(true)
  })

  it('ignores a late Bot file load from the workspace that was left', async () => {
    type Deferred = {
      target: string
      resolve: (value: ReturnType<typeof fileOutcome>) => void
    }
    const pending: Record<string, Deferred[]> = { dev: [], arch: [] }
    api.readBotFile.mockImplementation(
      (slug: string, target: string) =>
        new Promise((resolve) => {
          pending[slug].push({ target, resolve })
        })
    )
    useShellLayoutStore.setState({
      botSettingsPageByProject: { 'bot:dev': 'soul', 'bot:arch': 'soul' }
    })

    const first = renderPanel('bot:dev', 'dev')
    await waitFor(() =>
      expect(pending.dev.filter((entry) => entry.target === 'SOUL.md')).toHaveLength(1)
    )
    const devSoul = pending.dev.find((entry) => entry.target === 'SOUL.md')
    expect(devSoul).toBeDefined()
    first.unmount()

    renderPanel('bot:arch', 'arch')
    await waitFor(() =>
      expect(pending.arch.find((entry) => entry.target === 'SOUL.md')).toBeDefined()
    )
    for (const entry of pending.arch) {
      entry.resolve(fileOutcome('arch', entry.target, `# arch ${entry.target}`))
    }
    const archSoul = (await screen.findByRole('textbox', {
      name: 'SOUL.md'
    })) as HTMLTextAreaElement
    await waitFor(() => expect(archSoul.value).toBe('# arch SOUL.md'))

    await act(async () => {
      for (const entry of pending.dev) {
        entry.resolve(fileOutcome('dev', entry.target, `# stale dev ${entry.target}`))
      }
      await Promise.resolve()
    })
    expect(archSoul.value).toBe('# arch SOUL.md')
    expect(screen.queryByText('# stale dev SOUL.md')).toBeNull()
  })

  it('does not let a late save from one bot overwrite another bot', async () => {
    let resolveSave!: (value: unknown) => void
    api.saveBot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        })
    )

    const view = renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const nameInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('开发Bot'))
    fireEvent.change(nameInput, { target: { value: '开发Bot 待存' } })
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', name: '开发Bot 待存' })
    view.unmount()

    renderPanel('bot:arch', 'arch')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const archInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(archInput.value).toBe('架构Bot'))
    fireEvent.change(archInput, { target: { value: '架构Bot 本地' } })

    await act(async () => {
      resolveSave({ ok: true, data: { ...DEV_BOT, name: '开发Bot 待存' } })
      await Promise.resolve()
    })

    expect(archInput.value).toBe('架构Bot 本地')
    expect(screen.getByText('有未保存的更改')).toBeInTheDocument()
    expect(api.saveBot).toHaveBeenCalledTimes(1)
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev' })
  })

  it('saves and discards the draft through the shared form footer', async () => {
    renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-general'))
    const nameInput = (await screen.findByLabelText('显示名称')) as HTMLInputElement
    await waitFor(() => expect(nameInput.value).toBe('开发Bot'))
    fireEvent.change(nameInput, { target: { value: '开发Bot 已保存' } })
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存更改' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', name: '开发Bot 已保存' })
    await waitFor(() => expect(screen.queryByText('有未保存的更改')).toBeNull())
    expect(nameInput.value).toBe('开发Bot 已保存')

    fireEvent.change(nameInput, { target: { value: '开发Bot 丢弃' } })
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '放弃' }))
    await waitFor(() => expect(nameInput.value).toBe('开发Bot 已保存'))
    expect(screen.queryByText('有未保存的更改')).toBeNull()
    expect(useBotWorkspaceStore.getState().bots.find((bot) => bot.slug === 'dev')).toBeDefined()
  })

  it('toggles enabled directly on Level 1 and triggers delete confirmation from bottom danger row', async () => {
    renderPanel('bot:dev', 'dev')
    const toggle = await screen.findByRole('switch', { name: '已启用' })
    fireEvent.click(toggle)
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', enabled: false })

    fireEvent.click(screen.getByTestId('bot-settings-delete'))
    expect(await screen.findByText('删除 Bot')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('dev'))
  })

  it('renders vertical 3-option permission cards, pure SOUL.md without preview, and dedicated 共享画像 subpage', async () => {
    renderPanel('bot:dev', 'dev')

    // Permission vertical 3-option radio cards
    fireEvent.click(await screen.findByTestId('bot-settings-row-permission'))
    const permList = await screen.findByTestId('bot-settings-permission-list')
    expect(permList.className).toContain('flex-col')
    expect(screen.getByTestId('bot-permission-option-same-as-chat')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    fireEvent.click(screen.getByTestId('bot-permission-option-full-access'))
    expect(screen.getByTestId('bot-permission-option-full-access')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()

    // Soul subpage: pure SOUL.md only, no USER.md and no injection preview
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-soul'))
    expect(await screen.findByRole('textbox', { name: 'SOUL.md' })).toBeInTheDocument()
    expect(screen.queryByText('查看编译结果')).toBeNull()
    expect(screen.queryByText('注入预览')).toBeNull()
    expect(screen.queryByLabelText('USER.md')).toBeNull()

    // Shared Profile (USER.md) promoted to Level 1
    fireEvent.click(screen.getByTestId('bot-settings-back'))
    fireEvent.click(await screen.findByTestId('bot-settings-row-user'))
    expect(screen.getByTestId('bot-settings-subpage-title')).toHaveTextContent('共享画像')
    expect(await screen.findByRole('textbox', { name: 'USER.md' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '注入共享画像' })).toHaveAttribute(
      'data-state',
      'checked'
    )
  })

  it('renders redesigned two-tab Memory subpage with card CRUD, double-click edit, MEMORY.md link and date-grouped history', async () => {
    let entries = [
      {
        id: 'line-2',
        lineIndex: 2,
        date: '2026-12-24',
        time: '09:30',
        content: 'Prefer OKLCH semantic tokens',
        rawLine: '- 2026-12-24 09:30 Prefer OKLCH semantic tokens'
      }
    ]
    let changelog: Array<{
      id: string
      op: 'add' | 'forget' | 'edit'
      content: string
      previousContent?: string | null
      actor: 'bot' | 'owner'
      createdAt: number
      date: string
    }> = []
    let nextId = 3
    let clock = 1_800_000_000_000
    api.listBotMemoryEntries.mockImplementation(async () => ({
      ok: true as const,
      data: [...entries]
    }))
    api.listBotMemoryChangelog.mockImplementation(async () => ({
      ok: true as const,
      data: [...changelog]
    }))
    api.addBotMemoryEntry.mockImplementation(async (_slug: string, content: string) => {
      const entry = {
        id: `line-${nextId++}`,
        lineIndex: entries.length + 2,
        date: '2026-12-25',
        time: '10:00',
        content,
        rawLine: `- 2026-12-25 10:00 ${content}`
      }
      entries = [...entries, entry]
      changelog = [
        {
          id: `chg-${nextId++}`,
          op: 'add',
          content,
          actor: 'owner',
          createdAt: clock++,
          date: entry.date
        },
        ...changelog
      ]
      return { ok: true as const, data: entry }
    })
    api.updateBotMemoryEntry.mockImplementation(
      async (_slug: string, id: string, content: string) => {
        const previous = entries.find((entry) => entry.id === id)
        const base = previous ?? entries[0]!
        const updated = {
          ...base,
          id,
          content,
          rawLine: `- ${base.date} ${base.time} ${content}`
        }
        entries = entries.map((entry) => (entry.id === id ? updated : entry))
        changelog = [
          {
            id: `chg-${nextId++}`,
            op: 'edit',
            content,
            previousContent: previous?.content ?? null,
            actor: 'owner',
            createdAt: clock++,
            date: updated.date
          },
          ...changelog
        ]
        return { ok: true as const, data: updated }
      }
    )
    api.deleteBotMemoryEntry.mockImplementation(async (_slug: string, id: string) => {
      const removed = entries.find((entry) => entry.id === id)
      entries = entries.filter((entry) => entry.id !== id)
      if (removed) {
        changelog = [
          {
            id: `chg-${nextId++}`,
            op: 'forget',
            content: removed.content,
            actor: 'owner',
            createdAt: clock++,
            date: removed.date
          },
          ...changelog
        ]
      }
      return { ok: true as const, data: { deleted: Boolean(removed) } }
    })
    api.openBotMemoryFile.mockResolvedValue({
      ok: true as const,
      data: { path: 'C:/data/bots/dev/MEMORY.md' }
    })

    renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-memory'))

    // Tab 1: 记忆管理 (no legacy textarea / path input / daily list)
    expect(await screen.findByTestId('bot-memory-manage-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-memory-folder-path')).toBeNull()
    expect(screen.queryByTestId('bot-memory-daily')).toBeNull()
    expect(screen.getByTestId('bot-memory-card-line-2')).toHaveTextContent(
      'Prefer OKLCH semantic tokens'
    )
    expect(screen.getByTestId('bot-memory-card-line-2')).toHaveTextContent('2026-12-24 09:30')

    // Click MEMORY.md file link
    fireEvent.click(screen.getByTestId('bot-memory-open-file'))
    await waitFor(() => expect(api.openBotMemoryFile).toHaveBeenCalledWith('dev'))
    expect(api.openBotFolder).not.toHaveBeenCalled()

    // Double-click card enters inline edit & saves
    fireEvent.doubleClick(screen.getByTestId('bot-memory-card-line-2'))
    const editBox = await screen.findByLabelText('编辑记忆内容')
    fireEvent.change(editBox, { target: { value: 'Always use OKLCH semantic tokens' } })
    fireEvent.click(screen.getByTestId('bot-memory-save-line-2'))
    await waitFor(() =>
      expect(api.updateBotMemoryEntry).toHaveBeenCalledWith(
        'dev',
        'line-2',
        'Always use OKLCH semantic tokens'
      )
    )
    await waitFor(() =>
      expect(screen.getByTestId('bot-memory-card-line-2')).toHaveTextContent(
        'Always use OKLCH semantic tokens'
      )
    )

    // Add a new memory card
    fireEvent.click(screen.getByTestId('bot-memory-add-trigger'))
    fireEvent.change(await screen.findByLabelText('新增记忆内容'), {
      target: { value: 'Zero fake buttons in UI' }
    })
    fireEvent.click(screen.getByTestId('bot-memory-add-submit'))
    await waitFor(() =>
      expect(api.addBotMemoryEntry).toHaveBeenCalledWith('dev', 'Zero fake buttons in UI')
    )
    await waitFor(() => expect(screen.getByText('Zero fake buttons in UI')).toBeInTheDocument())

    // Delete the newly added card
    fireEvent.click(screen.getByLabelText('删除记忆 Zero fake buttons in UI'))
    await waitFor(() =>
      expect(api.deleteBotMemoryEntry).toHaveBeenCalledWith('dev', expect.stringMatching(/^line-/))
    )
    await waitFor(() => expect(screen.queryByText('Zero fake buttons in UI')).toBeNull())

    // Switch to Tab 2: 历史记忆 (shows date-grouped add/edit/forget records)
    fireEvent.click(screen.getByTestId('bot-memory-tab-history'))
    const historyPanel = await screen.findByTestId('bot-memory-history-panel')
    expect(screen.queryByTestId('bot-memory-manage-panel')).toBeNull()
    expect(historyPanel).toHaveTextContent('忘记了')
    expect(historyPanel).toHaveTextContent('记住了')
    expect(historyPanel).toHaveTextContent('修改了')
  })

  it('splits 能力 into 连接器 / 工具 / 技能 in order with no (MCP) title and no private MCP editor', async () => {
    renderPanel('bot:dev', 'dev')
    await screen.findByTestId('bot-settings-home-list')

    const connectorsRow = screen.getByTestId('bot-settings-row-connectors')
    const toolsRow = screen.getByTestId('bot-settings-row-tools')
    const skillsRow = screen.getByTestId('bot-settings-row-skills')
    expect(connectorsRow.textContent).toContain('连接器')
    expect(toolsRow.textContent).toContain('工具')
    expect(skillsRow.textContent).toContain('技能')
    expect(toolsRow.textContent).not.toContain('MCP')
    expect(
      connectorsRow.compareDocumentPosition(toolsRow) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      toolsRow.compareDocumentPosition(skillsRow) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    fireEvent.click(toolsRow)
    expect(await screen.findByText('MCP 服务器')).toBeInTheDocument()
    expect(screen.queryByText('全局 MCP 服务器')).toBeNull()
    expect(screen.getByTestId('bot-settings-subpage-title')).toHaveTextContent('工具')
    expect(screen.getByTestId('bot-settings-subpage-title').textContent).not.toContain('MCP')
    expect(screen.queryByText(/（MCP）|\(MCP\)/)).toBeNull()
    expect(screen.queryByText('私有 MCP 服务器')).toBeNull()
    expect(screen.queryByText(/bot-tools\.json/)).toBeNull()
    expect(screen.queryByRole('button', { name: '添加私有 MCP' })).toBeNull()
    // Only two policy choices: 继承全局 / 仅自选
    expect(screen.getByRole('radiogroup', { name: 'MCP 策略' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
      '继承全局',
      '仅自选'
    ])
    expect(screen.getByTestId('bot-tools-manage-link')).toHaveTextContent(
      '前往软件设置 → MCP 管理服务器详情'
    )
    fireEvent.click(screen.getByRole('radio', { name: '仅自选' }))
    expect(screen.getByRole('switch', { name: 'Linear' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'GitHub' })).toBeInTheDocument()
  })

  it('keeps 技能 as its own page: no 新建技能/打开目录, no 全局 capsule tags, inherit/isolated switches', async () => {
    agentSkills.current = [
      {
        name: 'design-review',
        description: 'UI review guide',
        scope: 'global',
        path: '/skills/design-review/SKILL.md'
      },
      {
        name: 'project-notes',
        description: 'Project notes',
        scope: 'project',
        path: '/project/.agents/skills/project-notes/SKILL.md'
      }
    ]
    renderPanel('bot:dev', 'dev')
    fireEvent.click(await screen.findByTestId('bot-settings-row-skills'))
    expect(await screen.findByRole('heading', { name: '技能' })).toBeInTheDocument()
    expect(screen.queryByText('全局技能')).toBeNull()
    expect(screen.queryByText('全局技能列表')).toBeNull()
    expect(screen.getByTestId('bot-settings-subpage-title')).toHaveTextContent('技能')
    expect(screen.queryByRole('button', { name: '新建技能' })).toBeNull()
    expect(screen.queryByRole('button', { name: '打开目录' })).toBeNull()
    expect(screen.queryByText(/打开目录/)).toBeNull()
    expect(screen.queryByText(/新建技能/)).toBeNull()
    expect(screen.queryByText(/私有技能/)).toBeNull()
    expect(screen.queryByText(/\(Skills\)|（Skills）/)).toBeNull()
    expect(screen.getByRole('radiogroup', { name: '技能策略' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
      '继承全局',
      '仅自选'
    ])
    expect(screen.getByTestId('bot-skills-manage-link')).toHaveTextContent(
      '前往软件设置 → 智能体 → 技能查看技能详情'
    )
    // Inherit does not show a per-skill selection list.
    expect(screen.queryByTestId('bot-skills-selection-list')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: '仅自选' }))
    const list = await screen.findByTestId('bot-skills-selection-list')
    expect(list).toBeInTheDocument()
    expect(screen.getByText('design-review')).toBeInTheDocument()
    expect(screen.getByText('project-notes')).toBeInTheDocument()
    // No redundant "全局" or "项目" pill badges after skill names.
    expect(list.textContent).not.toContain('全局')
    expect(list.textContent).not.toContain('项目')
    const designSwitch = screen.getByRole('switch', { name: '启用技能 design-review' })
    expect(designSwitch).toHaveAttribute('data-state', 'unchecked')
    fireEvent.click(designSwitch)
    expect(designSwitch).toHaveAttribute('data-state', 'checked')
    expect(await screen.findByText('有未保存的更改')).toBeInTheDocument()
  })
})
