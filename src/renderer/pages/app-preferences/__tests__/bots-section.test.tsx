import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { api, confirmRef } = vi.hoisted(() => ({
  api: {
    listBots: vi.fn(),
    saveBot: vi.fn(),
    deleteBot: vi.fn(),
    duplicateBot: vi.fn(),
    readBotFile: vi.fn(),
    writeBotFile: vi.fn(),
    previewBot: vi.fn()
  },
  confirmRef: { value: true }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})

vi.mock('@/lib/api-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')
  return {
    ...actual,
    listApiProviders: vi.fn(async () => ({ ok: true, data: [] }))
  }
})

vi.mock('@/lib/tauri-dialog', () => ({
  confirm: vi.fn(async () => confirmRef.value)
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { BotsSection, draftToInput } from '../bots-section'

const DEV = {
  slug: 'dev',
  name: 'Dev',
  engineBinding: { kind: 'acp' as const, agentId: null, providerId: null, model: null },
  memoryMode: 'trellis' as const,
  includeUserMd: true,
  mcpMode: 'inherit' as const,
  mcpServerIds: [],
  skillMode: 'inherit' as const,
  skillNames: [],
  permissionBias: 'same-as-chat' as const,
  soulBytes: 120,
  memoryLines: 3,
  skills: ['notes']
}

describe('BotsSection', () => {
  afterEach(() => {
    vi.clearAllMocks()
    confirmRef.value = true
  })

  it('offers the empty state when the host has no bots', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [] })

    render(<BotsSection />)

    expect(await screen.findByText('No bots yet')).toBeTruthy()
    expect(screen.getByRole('button', { name: /New bot/ })).toBeTruthy()
  })

  it('lists a bot with where it runs, its memory and its skills', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })

    render(<BotsSection />)

    expect(await screen.findByText('Dev')).toBeTruthy()
    expect(screen.getByText('ACP agent · 3 memory lines · 1 skill')).toBeTruthy()
  })

  it('creates a bot from a name and nothing else', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [] })
    api.saveBot.mockResolvedValue({ ok: true, data: DEV })

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: /New bot/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Dev' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      slug: undefined,
      name: 'Dev',
      engineBinding: { kind: 'acp' },
      memoryMode: 'trellis',
      includeUserMd: true
    })
  })

  it('saves SOUL.md and MEMORY.md together', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content: target === 'SOUL.md' ? '# Role\n\nMine.' : '2026-12-13 a fact',
        exists: true,
        bytes: 10
      }
    }))
    api.writeBotFile.mockResolvedValue({
      ok: true,
      data: { target: 'SOUL.md', content: '', exists: true, bytes: 0 }
    })

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Dev files' }))
    const soul = (await screen.findByLabelText('SOUL.md')) as HTMLTextAreaElement
    expect(soul.value).toBe('# Role\n\nMine.')
    fireEvent.change(soul, { target: { value: '# Role\n\nEdited.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalledTimes(2))
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'SOUL.md', '# Role\n\nEdited.')
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'MEMORY.md', '2026-12-13 a fact')
  })

  it('passes each file revision back when saving SOUL.md and MEMORY.md', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    api.readBotFile.mockImplementation(async (_slug: string, target: string) => ({
      ok: true,
      data: {
        target,
        content: target === 'SOUL.md' ? '# Role' : '2026-12-13 a fact',
        exists: true,
        bytes: 10,
        revision: target === 'SOUL.md' ? 'rev-soul' : 'rev-memory'
      }
    }))
    api.writeBotFile.mockResolvedValue({
      ok: true,
      data: { target: 'SOUL.md', content: '', exists: true, bytes: 0, revision: 'rev-next' }
    })

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Dev files' }))
    const soul = (await screen.findByLabelText('SOUL.md')) as HTMLTextAreaElement
    fireEvent.change(soul, { target: { value: '# Role\n\nEdited.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.writeBotFile).toHaveBeenCalledTimes(2))
    expect(api.writeBotFile).toHaveBeenCalledWith('dev', 'SOUL.md', '# Role\n\nEdited.', 'rev-soul')
    expect(api.writeBotFile).toHaveBeenCalledWith(
      'dev',
      'MEMORY.md',
      '2026-12-13 a fact',
      'rev-memory'
    )
  })

  it('shows the compiled package as the session would carry it', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    api.previewBot.mockResolvedValue({
      ok: true,
      data: {
        instructions: '# How you work\n\nKeep the docs true.',
        skills: [{ directory: 'notes', name: 'Notes', description: 'Writes notes.' }],
        sources: [{ path: 'SOUL.md', bytes: 10, included: true }],
        bytes: 128
      }
    })

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Dev' }))

    expect(await screen.findByText(/128 bytes/)).toBeTruthy()
    expect(screen.getByText(/Keep the docs true\./)).toBeTruthy()
    expect(screen.getByText(/Notes/)).toBeTruthy()
  })

  it('asks before deleting, and does nothing when the answer is no', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [DEV] })
    confirmRef.value = false

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Dev' }))

    await waitFor(() => expect(api.deleteBot).not.toHaveBeenCalled())
  })

  it('deletes the bot once confirmed', async () => {
    api.listBots
      .mockResolvedValueOnce({ ok: true, data: [DEV] })
      .mockResolvedValueOnce({ ok: true, data: [] })
    api.deleteBot.mockResolvedValue({ ok: true, data: true })

    render(<BotsSection />)
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Dev' }))

    await waitFor(() => expect(api.deleteBot).toHaveBeenCalledWith('dev'))
    expect(await screen.findByText('No bots yet')).toBeTruthy()
  })
})

describe('draftToInput', () => {
  it('sends only the binding fields the chosen engine uses', () => {
    const input = draftToInput({
      name: ' Dev ',
      engineKind: 'opencode-api',
      agentId: 'leftover',
      providerId: 'apip-1',
      model: 'gpt-5',
      memoryMode: 'native',
      includeUserMd: false,
      permissionBias: 'ask'
    })

    expect(input).toMatchObject({
      name: 'Dev',
      engineBinding: { kind: 'opencode-api', agentId: null, providerId: 'apip-1', model: 'gpt-5' },
      memoryMode: 'trellis',
      includeUserMd: false,
      permissionBias: 'ask'
    })
  })

  it('clears the provider fields for an ACP bot', () => {
    const input = draftToInput({
      name: 'Dev',
      engineKind: 'acp',
      agentId: 'agent-1',
      providerId: 'apip-1',
      model: 'gpt-5',
      memoryMode: 'trellis',
      includeUserMd: true,
      permissionBias: 'same-as-chat'
    })

    expect(input.engineBinding).toEqual({
      kind: 'acp',
      agentId: 'agent-1',
      providerId: null,
      model: null
    })
  })

  it('carries the bot assembly choices into the manifest', () => {
    const input = draftToInput({
      name: 'Dev',
      engineKind: 'acp',
      agentId: '',
      providerId: '',
      model: '',
      memoryMode: 'trellis',
      includeUserMd: true,
      permissionBias: 'same-as-chat',
      skills: ['notes'],
      mcpMode: 'isolated',
      mcpServerIds: ['s1', 's2'],
      skillMode: 'isolated',
      skillNames: ['notes']
    } as never)

    expect(input).toMatchObject({
      mcpMode: 'isolated',
      mcpServerIds: ['s1', 's2'],
      skillMode: 'isolated',
      skillNames: ['notes']
    })
  })

  it('offers the bot in the Rail unless the draft pauses it', () => {
    const base = {
      name: 'Dev',
      engineKind: 'acp' as const,
      agentId: '',
      providerId: '',
      model: '',
      memoryMode: 'trellis' as const,
      includeUserMd: true,
      permissionBias: 'same-as-chat' as const
    }

    expect(draftToInput(base as never).enabled).toBe(true)
    expect(draftToInput({ ...base, enabled: false } as never).enabled).toBe(false)
  })
})

describe('a paused bot', () => {
  it('is listed here, where it can be turned back on', async () => {
    api.listBots.mockResolvedValue({ ok: true, data: [{ ...DEV, enabled: false }] })

    render(<BotsSection />)

    expect(await screen.findByText('Paused')).toBeTruthy()
  })
})
