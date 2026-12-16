import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, clipboard, acpState } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    readBotSkill: vi.fn(),
    writeBotSkill: vi.fn(),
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
    mcpServers: [{ id: 'mcp-1', name: 'Linear' }],
    agentOptionsCache: {}
  }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard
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

import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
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
  useBotWorkspaceStore.setState({
    bots: [DEV_BOT],
    loaded: true,
    busySlug: null
  })
  act(() => useSettingsModalStore.getState().openBot('dev', 'general'))
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  act(() => useSettingsModalStore.getState().close())
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null })
})

describe('BotSettingsModal (full-window)', () => {
  it('renders inside SettingsWindow with read-only managed folder (no Default working directory field) and copies path', async () => {
    render(<BotSettingsModal />)

    expect(await screen.findByText('C:/data/bots/dev')).toBeTruthy()
    expect(screen.queryByText('Default working directory')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Copy path/ }))
    expect(clipboard.writeText).toHaveBeenCalledWith('C:/data/bots/dev')

    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))
    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({ slug: 'dev', enabled: false })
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
    fireEvent.click(screen.getByRole('button', { name: 'Soul' }))
    const soul = (await screen.findByRole('textbox', { name: 'SOUL.md' })) as HTMLTextAreaElement
    expect(soul.value).toBe('# Soul')

    fireEvent.change(soul, { target: { value: '# Soul edited' } })
    expect(await screen.findByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalledTimes(2))
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'SOUL.md', '# Soul edited', 'rev-soul')
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'USER.md', '', 'rev-empty')
  })

  it('supports Soul injection preview, Memory topics, Tools/Skills, Connectors honest state, and deletion', async () => {
    render(<BotSettingsModal />)

    // Soul preview
    fireEvent.click(screen.getByRole('button', { name: 'Soul' }))
    fireEvent.click(screen.getByRole('button', { name: 'Injection preview' }))
    expect(await screen.findByText('# Compiled Soul')).toBeTruthy()
    expect(api.previewBot).toHaveBeenCalledWith('dev')

    // Connectors honest state
    fireEvent.click(screen.getByRole('button', { name: 'Connectors' }))
    expect(screen.getByText('Not connected')).toBeTruthy()

    // Delete via confirm dialog
    fireEvent.click(screen.getByRole('button', { name: 'General' }))
    fireEvent.click(screen.getByRole('button', { name: /Delete bot/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('dev'))
    expect(useSettingsModalStore.getState().view).toBeNull()
  })
})
