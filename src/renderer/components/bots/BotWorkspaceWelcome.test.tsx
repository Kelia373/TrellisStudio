import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  launcher: null as Record<string, unknown> | null,
  readBotFile: vi.fn(),
  templates: [
    {
      id: 'architect',
      category: 'engineering',
      name: { en: 'Architect', zh: '架构与调度官' },
      subtitle: { en: 'Scope, delegate, and gate delivery', zh: '需求拆解与派单把关' },
      summary: { en: 'Turns fuzzy requests into clear tasks.', zh: '把模糊需求拆成清晰任务。' },
      modelTierHint: { en: 'Flagship reasoning', zh: '旗舰推理' },
      defaultPermissionBias: 'ask',
      collaboration: {
        upstream: { en: 'Owner', zh: '负责人' },
        downstream: { en: 'Builders', zh: '执行方' }
      },
      avatar: { style: 'bottts', seed: 'orbit' },
      soulMd: '# Role\n\nYou are the Architect.\n',
      starterPrompt: {
        en: 'Map this project first: read AGENTS.md and the directory layout.',
        zh: '先帮我梳理这个项目：阅读 AGENTS.md 和目录结构。'
      }
    }
  ]
}))

vi.mock('@/hooks/use-bot-templates', () => ({
  useBotTemplates: () => ({ templates: h.templates, loading: false, failed: false })
}))

vi.mock('@/components/agents/AgentLauncher', () => ({
  AgentLauncher: (props: Record<string, unknown>) => {
    h.launcher = props
    return <div data-testid="agent-launcher">{props.hero as React.ReactNode}</div>
  }
}))

vi.mock('@/lib/bots-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bots-api')>()
  return { ...actual, readBotFile: h.readBotFile }
})

import type { BotView } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { BotWorkspaceWelcome, soulExcerpt } from './BotWorkspaceWelcome'

const BOT: BotView = {
  slug: 'arch',
  name: '架构Bot',
  avatar: 'thumbs:orca:d8e6f8',
  engineBinding: {
    kind: 'acp',
    agentId: 'agent-1',
    providerId: null,
    model: 'claude-sonnet-4',
    thoughtLevel: 'high'
  },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 10,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

beforeEach(() => {
  h.launcher = null
  h.readBotFile.mockReset().mockResolvedValue({
    ok: true,
    data: {
      target: 'SOUL.md',
      content: '# Role\nFocus on crisp typography.',
      exists: true,
      bytes: 39
    }
  })
  useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, busySlug: null, draftHomeByBot: {} })
  useAcpStore.setState({ sessionIndex: [] })
})

afterEach(() => {
  cleanup()
  useBotWorkspaceStore.setState({ bots: [], loaded: false, busySlug: null, draftHomeByBot: {} })
})

describe('soulExcerpt', () => {
  it('ignores template headings, HTML comments, and default placeholder copy', () => {
    const template = [
      '<!-- You own this file. It is the only place that says how 架构Bot works. -->',
      '',
      '## Role',
      'What this bot is for, in a sentence or two.',
      '',
      '## Working style',
      'How it should approach a task: what it reads first, when it asks, what it says when done.',
      '',
      '## Boundaries',
      'What it should never do.'
    ].join('\n')
    expect(soulExcerpt(template)).toBeNull()
  })

  it('ignores multi-line HTML comments and returns the first real sentence', () => {
    const content = [
      '# 架构Bot',
      '<!--',
      '  multi-line template note',
      '-->',
      '## Role',
      'Focus on crisp visual hierarchy, spacing, and subtle motion.'
    ].join('\n')
    expect(soulExcerpt(content)).toBe(
      'Focus on crisp visual hierarchy, spacing, and subtle motion.'
    )
  })

  it('truncates lines longer than 140 characters with an ellipsis', () => {
    const longLine = 'A'.repeat(160)
    const excerpt = soulExcerpt(longLine)
    expect(excerpt).toBe(`${'A'.repeat(140)}…`)
  })
})

describe('BotWorkspaceWelcome', () => {
  it('reuses the home AgentLauncher with the bot header and a bot-targeted composer', async () => {
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    expect(await screen.findByText('Focus on crisp typography.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '架构Bot' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Bot settings' })).toBeNull()

    const props = h.launcher as {
      target: Record<string, unknown>
      hero: unknown
    }
    expect(props.hero).toBeTruthy()
    expect(props.target).toEqual({
      kind: 'bot',
      paneId: 'pane-1',
      slug: 'arch',
      name: '架构Bot',
      folderPath: 'C:/data/bots/arch',
      defaultWorkingDir: null,
      home: true,
      binding: BOT.engineBinding,
      permissionBias: 'same-as-chat'
    })
  })

  it('passes the Bot default project into the launcher target', async () => {
    useBotWorkspaceStore.setState({
      bots: [{ ...BOT, defaultWorkingDir: 'C:/work/notes' }],
      loaded: true,
      busySlug: null,
      draftHomeByBot: {}
    })
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const props = h.launcher as { target: Record<string, unknown> }
    expect(props.target.defaultWorkingDir).toBe('C:/work/notes')
  })

  it('forwards a draft session seed and clears it when the draft is left', async () => {
    const seed = { projectId: 'p1', cwd: '/work/one' }
    useBotWorkspaceStore.setState({
      bots: [BOT],
      loaded: true,
      busySlug: null,
      draftHomeByBot: {},
      draftSeedByBot: { arch: seed }
    })
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const props = h.launcher as { target: Record<string, unknown> }
    expect(props.target.seedSession).toEqual({ ...seed, botSlug: 'arch' })

    cleanup()
    expect(useBotWorkspaceStore.getState().draftSeedByBot.arch).toBeUndefined()
  })

  it('does not mark the first send as home when the bot already has a home chat', async () => {
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-home',
          title: 'Home',
          botSlug: 'arch',
          botHome: true,
          lastActivityAt: 5
        } as never
      ]
    })
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const props = h.launcher as { target: Record<string, unknown> }
    expect(props.target.home).toBe(false)
  })

  it('marks a fresh home draft as home even with an old home, and clears the marker on unmount', async () => {
    useAcpStore.setState({
      sessionIndex: [
        {
          id: 's-home',
          title: 'Home',
          botSlug: 'arch',
          botHome: true,
          lastActivityAt: 5
        } as never
      ]
    })
    useBotWorkspaceStore.setState({ draftHomeByBot: { arch: true } })
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const props = h.launcher as { target: Record<string, unknown> }
    expect(props.target.home).toBe(true)

    cleanup()
    expect(useBotWorkspaceStore.getState().draftHomeByBot.arch).toBeUndefined()
  })

  it('shows the template starter prompt in the empty Bot workspace and seeds the launcher composer on click', async () => {
    useBotWorkspaceStore.setState({
      bots: [{ ...BOT, templateId: 'architect' }],
      loaded: true,
      busySlug: null,
      draftHomeByBot: {}
    })
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const starter = await screen.findByTestId('bot-starter-prompt')
    expect(starter).toHaveTextContent('AGENTS.md')
    fireEvent.click(starter)
    const props = h.launcher as { seedText?: string; seedNonce?: number }
    expect(props.seedText).toContain('AGENTS.md')
    expect(typeof props.seedNonce).toBe('number')
    cleanup()
    useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, busySlug: null, draftHomeByBot: {} })
  })

  it('restarting the main chat inherits the latest saved Bot model and reasoning effort', async () => {
    // Saving Bot settings updates the store's bot; a fresh home draft must
    // read the newest binding (model + thought level), not a stale snapshot.
    const updated: BotView = {
      ...BOT,
      engineBinding: {
        kind: 'acp',
        agentId: 'agent-1',
        providerId: null,
        model: 'claude-opus-4',
        thoughtLevel: 'max'
      }
    }
    useBotWorkspaceStore.setState((state) => ({
      bots: state.bots.map((bot) => (bot.slug === 'arch' ? updated : bot)),
      draftHomeByBot: { arch: true }
    }))
    render(<BotWorkspaceWelcome botSlug="arch" paneId="pane-1" />)
    expect(await screen.findByTestId('agent-launcher')).toBeInTheDocument()
    const props = h.launcher as { target: Record<string, unknown> }
    expect(props.target.home).toBe(true)
    expect(props.target.binding).toEqual(updated.engineBinding)
  })
})
