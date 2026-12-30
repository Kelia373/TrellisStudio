import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, acpState } = vi.hoisted(() => ({
  api: {
    saveBot: vi.fn(),
    writeBotFile: vi.fn()
  },
  acpState: {
    agentConfigs: [
      { id: 'agent-1', name: 'Claude Code', templateId: 'claude-acp', command: 'npx' }
    ],
    agentOptionsCache: {},
    prewarmAgent: vi.fn(async () => undefined)
  }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/api-providers', () => ({
  listApiProviders: vi.fn(async () => ({ ok: true, data: [] }))
}))
vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useResolvedSupportedAcpAgents: () => []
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

import { CreateBotDialog } from './CreateBotDialog'

const CREATED_BOT = {
  slug: 'bot-1',
  name: '架构助手',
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
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/bot-1'
}

beforeEach(() => {
  api.saveBot.mockResolvedValue({ ok: true, data: CREATED_BOT })
  api.writeBotFile.mockResolvedValue({
    ok: true,
    data: { target: 'SOUL.md', content: '', exists: true, bytes: 10 }
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('CreateBotDialog', () => {
  it('omits engine-kind, vendor model names and launch-flag jargon, embeds the routing picker, and writes optional SOUL.md on create', async () => {
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<CreateBotDialog open onClose={onClose} onCreated={onCreated} />)

    expect(screen.getByTestId('bot-routing-select')).toHaveTextContent('自动路由')
    expect(screen.getByTestId('bot-routing-auto-note')).toBeInTheDocument()
    expect(screen.queryByTestId('mock-bot-model-picker')).toBeNull()
    expect(screen.queryByText('Claude Code')).toBeNull()
    expect(screen.queryByText('Runs on')).toBeNull()
    expect(screen.queryByText('Launch flags')).toBeNull()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '架构助手' } })
    fireEvent.change(screen.getByLabelText('Who is it, and what does it do? (optional)'), {
      target: { value: '负责审查架构与代码解耦。' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: '架构助手',
      permissionBias: 'same-as-chat',
      defaultWorkingDir: null,
      extraArgs: []
    })
    expect(api.saveBot.mock.calls[0][0].avatar).toMatch(/^bottts:[^:]+:[0-9a-f]{6}$/)

    await waitFor(() =>
      expect(api.writeBotFile).toHaveBeenCalledWith(
        'bot-1',
        'SOUL.md',
        '负责审查架构与代码解耦。\n'
      )
    )
    expect(onCreated).toHaveBeenCalledWith(CREATED_BOT)
    expect(onClose).toHaveBeenCalled()
  })

  it('skips writing SOUL.md when the optional description is left empty', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '架构助手' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.writeBotFile).not.toHaveBeenCalled()
  })

  it('silently prewarms the new bot in the background right after creation', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '架构Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() =>
      expect(acpState.prewarmAgent).toHaveBeenCalledWith('agent-1', CREATED_BOT.folderPath)
    )
  })
})
