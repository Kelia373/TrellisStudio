import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { templateMocks } = vi.hoisted(() => ({
  templateMocks: {
    templates: [
      {
        id: 'developer',
        category: 'engineering',
        name: { en: 'Full-stack Developer', zh: '全栈开发' },
        subtitle: { en: 'Branch-scoped builds', zh: '独立分支交付' },
        summary: { en: 'Builds and verifies changes.', zh: '改代码并自验。' },
        modelTierHint: { en: 'Cost-effective coding', zh: '高性价比写码' },
        defaultPermissionBias: 'accept-edits',
        collaboration: {
          upstream: { en: 'Architect', zh: '架构与调度官' },
          downstream: { en: 'Reviewer', zh: '独立审查官' }
        },
        avatar: { style: 'bottts', seed: 'cobalt' },
        soulMd: '# Role\n\nYou are the Full-stack Developer.\n',
        starterPrompt: {
          en: 'Read the project instructions and run the baseline.',
          zh: '阅读项目说明并先跑一遍基线。'
        }
      }
    ]
  }
}))

vi.mock('@/lib/bot-templates', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-templates')>('@/lib/bot-templates')
  return {
    ...actual,
    loadBotTemplates: vi.fn(async () => templateMocks.templates),
    cachedBotTemplates: () => null
  }
})

import { useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { ChatEmptyState } from './ChatEmptyState'

const BOT = {
  slug: 'dev',
  name: 'Dev Bot',
  avatar: 'bottts:cobalt:0a0b0c',
  engineBinding: {},
  folderPath: 'C:/data/bots/dev',
  templateId: 'developer'
}

beforeEach(() => {
  useProjectStore.setState({
    projects: [{ id: 'p1', name: 'termul-new' }] as never
  })
  useAcpStore.setState((s) => ({
    sessions: {
      ...s.sessions,
      's-bot': { id: 's-bot', botSlug: 'dev', projectId: 'p1' } as never
    }
  }))
  useBotWorkspaceStore.setState({ bots: [BOT as never] })
})

afterEach(() => {
  cleanup()
  useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, language: 'en' } }))
  vi.clearAllMocks()
})

describe('ChatEmptyState starter prompt', () => {
  it('shows the template starter prompt for a template-created bot and passes it to the composer on click', async () => {
    const onPickStarter = vi.fn()
    render(<ChatEmptyState sessionId="s-bot" onPickStarter={onPickStarter} />)

    const card = await screen.findByTestId('bot-starter-prompt')
    expect(card).toHaveTextContent('Starter prompt')
    expect(card).toHaveTextContent('Read the project instructions and run the baseline.')

    fireEvent.click(card)
    expect(onPickStarter).toHaveBeenCalledTimes(1)
    expect(onPickStarter).toHaveBeenCalledWith(
      'Read the project instructions and run the baseline.'
    )
  })

  it('localizes the starter prompt for the active language', async () => {
    useAppSettingsStore.setState((s) => ({ settings: { ...s.settings, language: 'zh-CN' } }))
    const onPickStarter = vi.fn()
    render(<ChatEmptyState sessionId="s-bot" onPickStarter={onPickStarter} />)

    const card = await screen.findByTestId('bot-starter-prompt')
    expect(card).toHaveTextContent('阅读项目说明并先跑一遍基线。')

    fireEvent.click(card)
    expect(onPickStarter).toHaveBeenCalledWith('阅读项目说明并先跑一遍基线。')
  })

  it('shows no starter prompt for a blank bot without a templateId', async () => {
    useBotWorkspaceStore.setState({ bots: [{ ...BOT, templateId: null } as never] })
    render(<ChatEmptyState sessionId="s-bot" onPickStarter={vi.fn()} />)

    expect(screen.queryByTestId('bot-starter-prompt')).toBeNull()
  })
})
