import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, store, confirmRef } = vi.hoisted(() => ({
  api: {
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    listBotMemoryTopics: vi.fn(),
    listBotSkills: vi.fn(),
    readBotSkill: vi.fn(),
    writeBotSkill: vi.fn(),
    previewBot: vi.fn(),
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
    mcpServers: [] as { id?: string; name: string }[],
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ] as { id: string; name: string; templateId?: string; command?: string }[]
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
vi.mock('@/lib/api-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')
  return {
    ...actual,
    listApiProviders: vi.fn(async () => ({
      ok: true,
      data: [
        {
          id: 'apip-1',
          name: 'Work relay',
          kind: 'openai-compatible',
          baseUrl: 'https://relay.example/v1',
          models: ['gpt-5'],
          enabled: true,
          hasApiKey: true
        }
      ]
    }))
  }
})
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
  api.readBotSkill.mockResolvedValue({
    ok: true,
    data: { name: 'notes', content: '# Notes\n\nHow to write them.' }
  })
  api.writeBotSkill.mockResolvedValue({
    ok: true,
    data: { name: 'notes', content: '# Notes' }
  })
  api.previewBot.mockResolvedValue({
    ok: true,
    data: {
      instructions: '# How you work\n\nKeep the docs true.',
      skills: [{ directory: 'notes', name: 'Notes', description: 'Writes notes.' }],
      sources: [{ path: 'SOUL.md', bytes: 12, included: true }],
      bytes: 128
    }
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
    expect(api.saveBot.mock.calls[0][0].avatar).toMatch(/^thumbs:[^:]+:[0-9a-f]{6}$/)
    expect(onSaved).toHaveBeenCalled()
  })

  it('saves an updated DiceBear avatar immediately when customized on an existing bot', async () => {
    const onSaved = vi.fn()
    show({ onSaved })

    fireEvent.click(await screen.findByRole('button', { name: 'Customize bot avatar' }))
    fireEvent.click(screen.getByRole('button', { name: 'Background Mint' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: 'dev',
      avatar: 'thumbs:dev:d3ede1'
    })
    expect(onSaved).toHaveBeenCalled()
  })
})

describe('the bot’s choices, files and preview', () => {
  it('names the configured agent instead of showing its id', async () => {
    show({ initialPage: 'settings' })

    // The settings row and the panel both read as the agent's name.
    expect((await screen.findAllByText('Claude Code')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: /^Agent/ }))

    const trigger = await screen.findByRole('combobox', { name: 'Agent' })
    expect(trigger.textContent).toContain('Claude Code')
  })

  it('offers the configured API providers for a custom-API bot', async () => {
    show({
      initialPage: 'settings',
      bot: {
        ...DEV,
        engineBinding: { kind: 'opencode-api', agentId: null, providerId: 'apip-1', model: 'gpt-5' }
      }
    })

    expect(await screen.findByText('Work relay')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Agent/ }))

    const trigger = await screen.findByRole('combobox', { name: 'API provider' })
    expect(trigger.textContent).toContain('Work relay')
  })

  it('opens one memory topic, edits it and saves it back', async () => {
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content: target === 'memory/decisions.md' ? 'one decision' : '',
        exists: true,
        bytes: 12
      }
    }))

    show({ initialPage: 'settings' })
    fireEvent.click(await screen.findByText('Memory'))

    // The list is the only place the topic name is drawn: the old read-only
    // line above the editor is gone.
    expect(await screen.findAllByText('decisions')).toHaveLength(1)
    fireEvent.click(screen.getByText('decisions'))
    const body = (await screen.findByLabelText('Topic file')) as HTMLTextAreaElement
    expect(body.value).toBe('one decision')

    fireEvent.change(body, { target: { value: 'two decisions' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save topic' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalled())
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'memory/decisions.md', 'two decisions')
  })

  it('creates a topic from a name and its text', async () => {
    show({ initialPage: 'settings' })
    fireEvent.click(await screen.findByText('Memory'))
    fireEvent.click(screen.getByRole('button', { name: 'New topic' }))
    fireEvent.change(screen.getByLabelText('Topic name'), { target: { value: 'followups' } })
    fireEvent.change(screen.getByLabelText('Topic file'), { target: { value: 'Ask on Monday.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save topic' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalled())
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'memory/followups.md', 'Ask on Monday.')
  })

  it('opens a skill file, edits it and saves it back', async () => {
    show({ initialPage: 'settings' })
    fireEvent.click(await screen.findByText('Skills'))

    fireEvent.click(await screen.findByRole('button', { name: 'notes' }))
    const body = (await screen.findByLabelText('SKILL.md')) as HTMLTextAreaElement
    expect(body.value).toBe('# Notes\n\nHow to write them.')

    fireEvent.change(body, { target: { value: '# Notes\n\nShorter.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save skill' }))

    await waitFor(() => expect(api.writeBotSkill).toHaveBeenCalled())
    expect(api.writeBotSkill).toHaveBeenCalledWith('dev', 'notes', '# Notes\n\nShorter.')
  })

  it('opens the topic editor from the Files page', async () => {
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content: target === 'memory/decisions.md' ? 'one decision' : '',
        exists: true,
        bytes: 12
      }
    }))

    show()
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }))
    fireEvent.click(await screen.findByText('memory/decisions.md'))

    const body = (await screen.findByLabelText('Topic file')) as HTMLTextAreaElement
    expect(body.value).toBe('one decision')
    expect((screen.getByLabelText('Topic name') as HTMLInputElement).value).toBe('decisions')
  })

  it('shows the compiled instructions only when the preview is asked for', async () => {
    show({ initialPage: 'settings' })
    fireEvent.click(await screen.findByText('Soul'))

    expect(api.previewBot).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Injection preview' }))

    expect(await screen.findByText(/Keep the docs true\./)).toBeTruthy()
    expect(api.previewBot).toHaveBeenCalledWith('dev')
    expect(screen.getByText(/128 B/)).toBeTruthy()
  })
})
