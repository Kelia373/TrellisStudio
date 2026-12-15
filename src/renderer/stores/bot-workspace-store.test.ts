import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  grantFsScope: vi.fn(),
  logFrontendError: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: { grantFsScope: h.grantFsScope }
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: h.logFrontendError
}))
vi.mock('@/lib/no-project-chat', () => ({
  leaveQuickChatView: vi.fn()
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import type { BotView } from '@/lib/bots-api'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { _resetGrantedBotFoldersForTests, useBotWorkspaceStore } from './bot-workspace-store'

const BOT_A: BotView = {
  slug: 'arch',
  name: '架构助手',
  avatar: 'thumbs:orca:d8e6f8',
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'workspace-write',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 12,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

const BOT_B: BotView = {
  ...BOT_A,
  slug: 'ui',
  name: 'UI大王',
  folderPath: 'C:/data/bots/ui'
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetGrantedBotFoldersForTests()
  h.grantFsScope.mockResolvedValue({ success: true, data: { granted: [], failed: [] } })
  useWorkspaceStore.setState({ activeProjectId: 'proj-1', parkedTrees: {} })
  useProjectStore.setState({ activeProjectId: 'proj-1' })
  useBotWorkspaceStore.setState({
    bots: [BOT_A, BOT_B],
    loaded: true,
    activeBotSlug: null,
    busySlug: null
  })
})

afterEach(() => {
  useBotWorkspaceStore.setState({ bots: [], loaded: false, activeBotSlug: null, busySlug: null })
})

describe('bot-workspace-store', () => {
  it('isolates each bot in its own parked workspace tree and preserves the project tree', () => {
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_A)
    expect(useBotWorkspaceStore.getState().activeBotSlug).toBe('arch')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:arch')
    expect('proj-1' in useWorkspaceStore.getState().parkedTrees).toBe(true)

    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_B)
    expect(useBotWorkspaceStore.getState().activeBotSlug).toBe('ui')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('bot:ui')
    expect('bot:arch' in useWorkspaceStore.getState().parkedTrees).toBe(true)

    useBotWorkspaceStore.getState().removeBotWorkspace('ui')
    expect(useBotWorkspaceStore.getState().activeBotSlug).toBeNull()
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj-1')
    expect('bot:ui' in useWorkspaceStore.getState().parkedTrees).toBe(false)
  })

  it('grants Tauri fs scope for bot.folderPath when entering a bot workspace and stays non-blocking on failure', async () => {
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_A)
    expect(h.grantFsScope).toHaveBeenCalledWith([BOT_A.folderPath])

    await Promise.resolve()
    h.grantFsScope.mockResolvedValueOnce({ success: false, error: 'scope denied' })
    useBotWorkspaceStore.getState().enterBotWorkspace(BOT_B)
    expect(h.grantFsScope).toHaveBeenCalledWith([BOT_B.folderPath])
    expect(useBotWorkspaceStore.getState().activeBotSlug).toBe('ui')
    await Promise.resolve()
    expect(h.logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'BotWorkspaceStore.grantFsScope'
      })
    )
  })
})
