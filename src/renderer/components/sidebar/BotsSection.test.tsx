import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { api, chat, workspace, rail } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    openBotFolder: vi.fn()
  },
  chat: { startChat: vi.fn() },
  workspace: { addAgentChatTab: vi.fn() },
  rail: { collapsed: false }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: { getState: () => chat }
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => workspace }
}))
vi.mock('@/components/shell/rail/rail-density', () => ({
  useRailCollapsed: () => rail.collapsed
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { BotsSection } from './BotsSection'

const DEV = {
  slug: 'dev',
  name: 'Dev',
  avatar: null,
  engineBinding: { kind: 'acp' as const, agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis' as const,
  includeUserMd: true,
  mcpMode: 'inherit' as const,
  mcpServerIds: [],
  skillMode: 'inherit' as const,
  skillNames: [],
  permissionBias: 'workspace-write' as const,
  extraArgs: [],
  defaultWorkingDir: null as string | null,
  soulBytes: 10,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/dev'
}

describe('BotsSection', () => {
  afterEach(() => {
    vi.clearAllMocks()
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)
    act(() => useSettingsModalStore.getState().close())
    rail.collapsed = false
  })

  it('renders nothing while the bot experiment is off', () => {
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)

    render(<BotsSection />)

    expect(screen.queryByText('Bots')).toBeNull()
    expect(screen.queryByText('No bots yet.')).toBeNull()
  })

  it('renders nothing in the collapsed Rail', () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)
    rail.collapsed = true

    render(<BotsSection />)

    expect(screen.queryByText('Bots')).toBeNull()
  })

  it('lists the bots when the experiment is on', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)

    render(<BotsSection />)

    expect(await screen.findByText('Bots')).toBeTruthy()
    expect(await screen.findByText('Dev')).toBeTruthy()
    expect(screen.getByText('ACP')).toBeTruthy()
  })

  it('starts a chat in the bot folder and opens its tab', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    chat.startChat.mockResolvedValue('session-1')
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)

    render(<BotsSection />)
    fireEvent.click(await screen.findByText('Dev'))

    await waitFor(() => expect(chat.startChat).toHaveBeenCalledTimes(1))
    expect(chat.startChat).toHaveBeenCalledWith('agent-1', 'C:/data/bots/dev', undefined, '', {
      botSlug: 'dev'
    })
    expect(workspace.addAgentChatTab).toHaveBeenCalledWith('session-1')
  })

  it('prefers the bot default working directory over its folder', async () => {
    api.listBots.mockResolvedValue({
      ok: true,
      data: [{ ...DEV, defaultWorkingDir: 'C:/work/dev' }]
    })
    chat.startChat.mockResolvedValue('session-2')
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)

    render(<BotsSection />)
    fireEvent.click(await screen.findByText('Dev'))

    await waitFor(() =>
      expect(chat.startChat).toHaveBeenCalledWith('agent-1', 'C:/work/dev', undefined, '', {
        botSlug: 'dev'
      })
    )
  })

  it('reloads the list when the settings modal closes', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)

    render(<BotsSection />)
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(1))

    act(() => useSettingsModalStore.getState().openApp())
    expect(api.listBots).toHaveBeenCalledTimes(1)

    useSettingsModalStore.getState().close()
    await waitFor(() => expect(api.listBots).toHaveBeenCalledTimes(2))
  })

  it('opens the bot folder and its settings from the row', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    api.openBotFolder.mockResolvedValue({ ok: true, data: 'C:/data/bots/dev' })
    useAppSettingsStore.getState().updateSetting('experimentalBot', true)

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open Dev folder' }))
    await waitFor(() => expect(api.openBotFolder).toHaveBeenCalledWith('dev'))

    fireEvent.click(screen.getByRole('button', { name: 'Dev settings' }))
    expect(useSettingsModalStore.getState().view).toBe('app')
  })
})
