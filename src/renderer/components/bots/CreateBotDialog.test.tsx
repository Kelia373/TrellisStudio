import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, acpState, templateMocks } = vi.hoisted(() => ({
  api: {
    saveBot: vi.fn(),
    writeBotFile: vi.fn()
  },
  acpState: {
    agentConfigs: [{ id: 'agent-1', name: 'Test Agent', templateId: 'test-agent', command: 'npx' }],
    agentOptionsCache: {},
    prewarmAgent: vi.fn(async () => undefined)
  },
  templateMocks: {
    templates: [
      {
        id: 'architect',
        category: 'engineering',
        name: { en: 'Architect', zh: '架构与调度官' },
        subtitle: { en: 'Scope, delegate, and gate delivery', zh: '需求拆解与派单把关' },
        summary: {
          en: 'Turns fuzzy requests into clear tasks.',
          zh: '把模糊需求拆成清晰任务。'
        },
        modelTierHint: { en: 'Flagship reasoning', zh: '旗舰推理' },
        defaultPermissionBias: 'ask',
        collaboration: {
          upstream: { en: 'Owner', zh: '负责人' },
          downstream: { en: 'Builders', zh: '执行方' }
        },
        avatar: { style: 'bottts', seed: 'orbit' },
        soulMd: '# Role\n\nYou are the Architect.\n',
        starterPrompt: { en: 'Map this project first.', zh: '先帮我梳理这个项目。' }
      },
      {
        id: 'developer',
        category: 'engineering',
        name: { en: 'Full-stack Developer', zh: '全栈开发' },
        subtitle: { en: 'Branch-scoped builds with self-verification', zh: '独立分支交付与自验' },
        summary: {
          en: 'Takes a scoped task and verifies before handoff.',
          zh: '接单后在独立分支改代码并自验。'
        },
        modelTierHint: { en: 'Cost-effective coding', zh: '高性价比写码' },
        defaultPermissionBias: 'accept-edits',
        collaboration: {
          upstream: { en: 'Architect', zh: '架构与调度官' },
          downstream: { en: 'Reviewer', zh: '独立审查官' }
        },
        avatar: { style: 'bottts', seed: 'cobalt' },
        soulMd: '# Role\n\nYou are the Full-stack Developer.\n\n## Boundaries\n\nStay scoped.\n',
        starterPrompt: {
          en: 'Read the project instructions and run the baseline.',
          zh: '阅读项目说明并先跑一遍基线。'
        }
      },
      {
        id: 'tech-writer',
        category: 'general',
        name: { en: 'Tech Writer', zh: '文档与更新文案' },
        subtitle: { en: 'Docs grounded in real changes', zh: '基于真实变更写文档' },
        summary: {
          en: 'Writes release notes from real commits.',
          zh: '基于真实提交写发版说明。'
        },
        modelTierHint: { en: 'Documentation writing', zh: '文档写作' },
        defaultPermissionBias: 'accept-edits',
        collaboration: {
          upstream: { en: 'Real commits', zh: '真实提交' },
          downstream: { en: 'Requester', zh: '请求人' }
        },
        avatar: { style: 'pixel-art', seed: 'cosmos' },
        soulMd: '# Role\n\nYou are the Tech Writer.\n',
        starterPrompt: {
          en: 'Draft release notes from recent commits.',
          zh: '根据最近的提交记录起草更新说明。'
        }
      }
    ]
  }
}))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/bot-templates', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-templates')>('@/lib/bot-templates')
  return {
    ...actual,
    loadBotTemplates: vi.fn(async () => templateMocks.templates),
    cachedBotTemplates: () => null
  }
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
  BotModelPicker: () => <div data-testid="mock-bot-model-picker">Test Agent</div>
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() }
}))

import { CreateBotDialog } from './CreateBotDialog'

const CREATED_BOT = {
  slug: 'bot-1',
  name: 'Architect Bot',
  avatar: 'bottts:orca:d8e6f8',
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
  templateId: null,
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

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Architect Bot' } })
    fireEvent.change(screen.getByLabelText('Who is it, and what does it do? (optional)'), {
      target: { value: 'Reviews architecture.' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Architect Bot',
      permissionBias: 'same-as-chat',
      templateId: null,
      defaultWorkingDir: null,
      extraArgs: []
    })
    expect(api.saveBot.mock.calls[0][0].avatar).toMatch(/^bottts:[^:]+:[0-9a-f]{6}$/)

    await waitFor(() =>
      expect(api.writeBotFile).toHaveBeenCalledWith('bot-1', 'SOUL.md', 'Reviews architecture.\n')
    )
    expect(onCreated).toHaveBeenCalledWith(CREATED_BOT)
    expect(onClose).toHaveBeenCalled()
  })

  it('skips writing SOUL.md when the optional description is left empty', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Architect Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.writeBotFile).not.toHaveBeenCalled()
  })

  it('silently prewarms the new bot in the background right after creation', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Architect Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() =>
      expect(acpState.prewarmAgent).toHaveBeenCalledWith(
        'agent-1',
        CREATED_BOT.folderPath,
        undefined,
        { slug: CREATED_BOT.slug, extraArgs: CREATED_BOT.extraArgs }
      )
    )
  })

  it('shows templates grouped by category with permission and model-tier labels', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    const engineering = await screen.findByRole('region', { name: 'Engineering' })
    const general = screen.getByRole('region', { name: 'General' })
    expect(engineering).toHaveTextContent('Architect')
    expect(engineering).toHaveTextContent('Full-stack Developer')
    expect(general).toHaveTextContent('Tech Writer')
    expect(screen.getByTestId('bot-template-developer')).toHaveTextContent('Accept edits')
    expect(screen.getByTestId('bot-template-developer')).toHaveTextContent('Cost-effective coding')
    expect(screen.getByTestId('bot-template-architect')).toHaveTextContent('Ask for approval')
    expect(screen.getByTestId('bot-template-architect')).toHaveTextContent('Flagship reasoning')
  })

  it('prefills name, avatar, permission and SOUL.md from a selected template and creates with its id', async () => {
    const onCreated = vi.fn()
    const onClose = vi.fn()
    render(<CreateBotDialog open onClose={onClose} onCreated={onCreated} />)

    const card = await screen.findByTestId('bot-template-developer')
    fireEvent.click(card)

    expect(card).toHaveAttribute('aria-pressed', 'true')
    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    expect(nameInput.value).toBe('Full-stack Developer')
    const soul = screen.getByLabelText('SOUL.md') as HTMLTextAreaElement
    expect(soul.value).toContain('You are the Full-stack Developer.')

    // Users can tweak the prefilled fields before creating.
    fireEvent.change(nameInput, { target: { value: 'Developer Bot' } })
    fireEvent.change(soul, {
      target: {
        value: '# Role\n\nYou are the Full-stack Developer.\n\n## Boundaries\n\nCustom rule.\n'
      }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Developer Bot',
      permissionBias: 'accept-edits',
      templateId: 'developer',
      engineBinding: {
        kind: 'acp',
        agentId: 'agent-1',
        providerId: null,
        model: null
      }
    })
    expect(api.saveBot.mock.calls[0][0].avatar).toMatch(/^bottts:cobalt:[0-9a-f]{6}$/)
    await waitFor(() =>
      expect(api.writeBotFile).toHaveBeenCalledWith(
        'bot-1',
        'SOUL.md',
        '# Role\n\nYou are the Full-stack Developer.\n\n## Boundaries\n\nCustom rule.\n'
      )
    )
    expect(onCreated).toHaveBeenCalledWith(CREATED_BOT)
    expect(onClose).toHaveBeenCalled()
  })

  it('keeps the host-written template SOUL.md when the user does not edit it', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.click(await screen.findByTestId('bot-template-architect'))
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Architect',
      permissionBias: 'ask',
      templateId: 'architect'
    })
    expect(api.writeBotFile).not.toHaveBeenCalled()
  })

  it('opens directly on the blank flow when the New bot entry chose blank', () => {
    render(<CreateBotDialog open initialMode="blank" onClose={vi.fn()} onCreated={vi.fn()} />)

    expect(screen.getByRole('tab', { name: 'Blank bot' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'From template' })).toHaveAttribute(
      'aria-selected',
      'false'
    )
    expect(screen.queryByTestId('bot-template-picker')).toBeNull()
    expect(screen.getByLabelText('Who is it, and what does it do? (optional)')).toBeInTheDocument()
  })

  it('switches back to a blank bot, clearing template prefill and dropping templateId', async () => {
    render(<CreateBotDialog open onClose={vi.fn()} onCreated={vi.fn()} />)

    fireEvent.click(await screen.findByTestId('bot-template-developer'))
    expect((screen.getByLabelText('SOUL.md') as HTMLTextAreaElement).value).toContain(
      'Full-stack Developer'
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Blank bot' }))
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('')
    const soul = screen.getByLabelText(
      'Who is it, and what does it do? (optional)'
    ) as HTMLTextAreaElement
    expect(soul.value).toBe('')
    expect(screen.queryByTestId('bot-template-picker')).toBeNull()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Blank Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create bot' }))

    await waitFor(() => expect(api.saveBot).toHaveBeenCalledTimes(1))
    expect(api.saveBot.mock.calls[0][0]).toMatchObject({
      name: 'Blank Bot',
      permissionBias: 'same-as-chat',
      templateId: null
    })
    expect(api.writeBotFile).not.toHaveBeenCalled()
  })
})
