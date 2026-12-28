import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBotAvatar } from '@/lib/bot-avatar'
import type { BotView } from '@/lib/bots-api'
import { BotGroupAvatarStack } from './BotGroupAvatarStack'

afterEach(() => cleanup())

const VIEW = {
  slug: 'writer',
  name: 'Writer',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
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
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/writer'
} satisfies BotView

function bot(slug: string, name = slug): BotView {
  return { ...VIEW, slug, name, folderPath: `C:/data/bots/${slug}` }
}

function renderStack(slugs: string[], bots = slugs.map((slug) => bot(slug)), groupId = 'g1') {
  return render(
    <BotGroupAvatarStack
      groupId={groupId}
      groupName="Review crew"
      memberSlugs={slugs}
      botsBySlug={new Map(bots.map((entry) => [entry.slug, entry]))}
    />
  )
}

describe('BotGroupAvatarStack', () => {
  it('falls back to the group monogram when a group has no members', () => {
    const { container } = renderStack([])
    const stack = screen.getByTestId('group-avatar-stack-g1')
    expect(stack).toHaveAttribute('data-avatar-layout', 'empty')
    expect(stack).toHaveTextContent('R')
    expect(container.querySelectorAll('[data-testid="bot-avatar"]')).toHaveLength(0)
  })

  it('renders one member avatar at a readable size', () => {
    const { container } = renderStack(['writer'])
    expect(screen.getByTestId('group-avatar-stack-g1')).toHaveAttribute(
      'data-avatar-layout',
      'single'
    )
    expect(container.querySelectorAll('[data-testid="bot-avatar"]')).toHaveLength(1)
  })

  it('overlaps two member avatars diagonally', () => {
    renderStack(['writer', 'artist'])
    const stack = screen.getByTestId('group-avatar-stack-g1')
    expect(stack).toHaveAttribute('data-avatar-layout', 'diagonal')
    const avatars = stack.querySelectorAll('[data-avatar-slot]')
    expect(avatars).toHaveLength(2)
    expect(avatars[0]).toHaveClass('left-0', 'top-0')
    expect(avatars[1]).toHaveClass('right-0', 'bottom-0')
  })

  it('arranges three member avatars in a triangle without an overflow badge', () => {
    renderStack(['writer', 'artist', 'planner'])
    const stack = screen.getByTestId('group-avatar-stack-g1')
    expect(stack).toHaveAttribute('data-avatar-layout', 'triangle')
    const avatars = stack.querySelectorAll('[data-avatar-slot]')
    expect(avatars).toHaveLength(3)
    expect(avatars[0]).toHaveClass('left-1/2', 'top-0', '-translate-x-1/2')
    expect(avatars[1]).toHaveClass('left-0', 'bottom-0')
    expect(avatars[2]).toHaveClass('right-0', 'bottom-0')
    expect(stack.querySelector('[data-testid="group-avatar-overflow"]')).toBeNull()
  })

  it('keeps three avatars and shows the total member count in the bottom-right corner from four members', () => {
    const stack = renderStack(['writer', 'artist', 'planner', 'reviewer', 'tester'])
    const root = stack.getByTestId('group-avatar-stack-g1')
    expect(root).toHaveAttribute('data-avatar-layout', 'overflow')
    expect(root.querySelectorAll('[data-testid="bot-avatar"]')).toHaveLength(3)
    const overflow = stack.getByTestId('group-avatar-overflow')
    expect(overflow).toHaveTextContent('+5')
    expect(overflow).toHaveClass('right-0', 'bottom-0')
  })

  it('uses each member bot avatar when present and falls back to the slug seed otherwise', () => {
    const writer = {
      ...bot('writer'),
      avatar: encodeBotAvatar({ style: 'bottts', seed: 'mochi', bg: '#fad1dc' })
    }
    const legacy = {
      ...bot('legacy'),
      avatar: 'thumbs:orca:d8e6f8'
    }
    const stack = renderStack(['writer', 'legacy', 'ghost'], [writer, legacy])
    const avatars = stack.container.querySelectorAll('[data-testid="bot-avatar"]')
    expect(avatars[0]).toHaveAttribute('data-avatar-style', 'bottts')
    expect(avatars[0]).toHaveAttribute('data-avatar-seed', 'mochi')
    expect(avatars[1]).toHaveAttribute('data-avatar-style', 'bottts')
    expect(avatars[1]).toHaveAttribute('data-avatar-seed', 'orca')
    expect(avatars[2]).toHaveAttribute('data-avatar-seed', 'ghost')
  })
})
