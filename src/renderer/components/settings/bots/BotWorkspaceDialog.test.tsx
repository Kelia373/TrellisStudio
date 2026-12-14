import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, store, confirmRef } = vi.hoisted(() => ({
  api: {
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn()
  },
  store: {
    sessionIndex: [] as {
      id: string
      title: string
      botSlug?: string
      botHome?: boolean
      lastActivityAt: number
    }[],
    mcpServers: [] as { id?: string; name: string }[]
  },
  confirmRef: { value: true }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: (selector: (state: typeof store) => unknown) => selector(store)
}))
vi.mock('@/lib/tauri-dialog', () => ({ confirm: vi.fn(async () => confirmRef.value) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { BotWorkspaceDialog } from './BotWorkspaceDialog'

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
  enabled: true,
  extraArgs: ['--fast'],
  defaultWorkingDir: null as string | null,
  soulBytes: 12,
  memoryLines: 2,
  skills: ['notes'],
  folderPath: 'C:/data/bots/dev'
}

const NOW = Date.now()

function show(
  overrides: Partial<Parameters<typeof BotWorkspaceDialog>[0]> = {}
): ReturnType<typeof render> {
  return render(
    <BotWorkspaceDialog
      bot={DEV}
      open
      onClose={vi.fn()}
      onSaved={vi.fn()}
      onStartChat={vi.fn()}
      onOpenChat={vi.fn()}
      onOpenFolder={vi.fn()}
      {...overrides}
    />
  )
}

beforeEach(() => {
  api.readBotFile.mockResolvedValue({ ok: true, data: { content: '', exists: true, bytes: 0 } })
  api.writeBotFile.mockResolvedValue({ ok: true, data: { content: '', exists: true, bytes: 0 } })
  api.listBotMemoryTopics.mockResolvedValue({
    ok: true,
    data: [{ name: 'decisions', bytes: 40 }]
  })
  api.listBotSkills.mockResolvedValue({
    ok: true,
    data: [{ name: 'notes', description: 'Writes notes.', bytes: 64 }]
  })
  api.saveBot.mockResolvedValue({ ok: true, data: DEV })
  api.deleteBot.mockResolvedValue({ ok: true, data: true })
  store.sessionIndex = []
  store.mcpServers = []
  confirmRef.value = true
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('one bot’s page', () => {
  it('opens on Home with the bot, its folder and its main chat', async () => {
    store.sessionIndex = [
      { id: 's-home', title: 'Dev notes', botSlug: 'dev', botHome: true, lastActivityAt: NOW }
    ]

    show()

    expect(await screen.findByText('ACP agent · 2 memory lines · 1 skill')).toBeTruthy()
    expect(screen.getByText('C:/data/bots/dev')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Home' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Main chat')).toBeTruthy()
  })

  it('starts the main chat when the bot has none', () => {
    const onStartChat = vi.fn()
    show({ onStartChat })

    fireEvent.click(screen.getByText('Main chat'))

    expect(onStartChat).toHaveBeenCalledWith(true)
  })

  it('lists the chats it owns, the main chat first', () => {
    store.sessionIndex = [
      { id: 's-2', title: 'Fix the build', botSlug: 'dev', lastActivityAt: NOW - 3_600_000 },
      { id: 's-home', title: 'Dev notes', botSlug: 'dev', botHome: true, lastActivityAt: NOW },
      { id: 's-3', title: 'Not this bot', botSlug: 'writer', lastActivityAt: NOW }
    ]
    const onOpenChat = vi.fn()
    show({ onOpenChat })

    fireEvent.click(screen.getByRole('tab', { name: 'Chats' }))
    fireEvent.click(screen.getByText('Fix the build'))

    expect(onOpenChat).toHaveBeenCalledWith('s-2')
    expect(screen.queryByText('Not this bot')).toBeNull()
  })

  it('says connectors are not connected, and offers no switch', () => {
    show()

    fireEvent.click(screen.getByRole('tab', { name: 'Connectors' }))

    expect(screen.getByText('Not connected')).toBeTruthy()
    expect(screen.getAllByText(/A registry of connectors is coming/)).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('lists every file the bot owns, and opens the page that edits it', async () => {
    show()

    fireEvent.click(screen.getByRole('tab', { name: 'Files' }))

    expect(screen.getByText('SOUL.md')).toBeTruthy()
    expect(screen.getByText('MEMORY.md')).toBeTruthy()
    expect(await screen.findByText('memory/decisions.md')).toBeTruthy()
    expect(await screen.findByText('skills/notes/SKILL.md')).toBeTruthy()

    fireEvent.click(screen.getByText('memory/decisions.md'))
    expect(await screen.findByLabelText('MEMORY.md')).toBeTruthy()
    expect(screen.getByLabelText('Memory')).toBeTruthy()
  })

  it('shows the manifest as a drill-down list, and pauses a bot from its switch', async () => {
    show({ initialPage: 'settings' })

    expect(await screen.findByText('Soul and memory')).toBeTruthy()
    expect(screen.getByText('Access')).toBeTruthy()
    expect(screen.getByText('Permission')).toBeTruthy()
    expect(screen.getByText('Write in the project')).toBeTruthy()
    expect(screen.getAllByText('1 file').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      name: 'Dev',
      enabled: false,
      extraArgs: ['--fast']
    })
  })

  it('asks before deleting, then deletes the bot', async () => {
    const onClose = vi.fn()
    const onSaved = vi.fn()
    show({ initialPage: 'settings', onClose, onSaved })

    fireEvent.click(await screen.findByRole('button', { name: /Delete bot/ }))

    await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('dev'))
    expect(onSaved).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps the bot when the delete is refused', async () => {
    confirmRef.value = false
    show({ initialPage: 'settings' })

    fireEvent.click(await screen.findByRole('button', { name: /Delete bot/ }))

    await waitFor(() => expect(api.deleteBot).not.toHaveBeenCalled())
  })
})

describe('a new bot', () => {
  it('asks for a name and creates the bot from the manifest', async () => {
    const onSaved = vi.fn()
    render(
      <BotWorkspaceDialog
        bot={null}
        open
        onClose={vi.fn()}
        onSaved={onSaved}
        onStartChat={vi.fn()}
        onOpenChat={vi.fn()}
        onOpenFolder={vi.fn()}
      />
    )

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Release notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: undefined,
      name: 'Release notes',
      enabled: true,
      engineBinding: { kind: 'acp' },
      memoryMode: 'trellis'
    })
    expect(onSaved).toHaveBeenCalled()
  })
})
