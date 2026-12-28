import { afterEach, describe, expect, it } from 'vitest'
import type { BotGroup } from '@/lib/bot-groups-api'
import {
  clearGroupRecipientPreferences,
  containsGroupMention,
  defaultGroupRecipientPreference,
  loadGroupRecipientPreference,
  previewGroupRecipients,
  resolveGroupRecipients,
  saveGroupRecipientPreference
} from './bot-group-recipients'

const GROUP: Pick<BotGroup, 'members'> = {
  members: [
    { groupId: 'g1', botSlug: 'arch', joinedAt: 1 },
    { groupId: 'g1', botSlug: 'writer', joinedAt: 2 },
    { groupId: 'g1', botSlug: 'reviewer', joinedAt: 3 }
  ]
}
const BOTS = [
  { slug: 'arch', name: 'Architect' },
  { slug: 'writer', name: 'Writer' },
  { slug: 'reviewer', name: 'Reviewer' }
]

afterEach(() => clearGroupRecipientPreferences())

describe('group mention preview', () => {
  it('ignores examples, quotes, fences, escapes and address-like tokens', () => {
    for (const body of [
      '`@arch`',
      '> @arch\nsummary',
      '```text\n@arch\n```',
      '~~~\n@arch\n~~~',
      '    @arch',
      '\t@arch',
      'person@arch.example',
      'ask @architect',
      '\\@arch'
    ]) {
      expect(containsGroupMention(body.toLowerCase(), 'arch'), body).toBe(false)
    }
  })

  it('keeps real mentions after examples', () => {
    for (const body of [
      '@arch，请',
      '> @writer\n@arch review',
      '`@arch` and @arch',
      '```\n@arch\n```\n@arch',
      '中文 @arch 中文',
      '请@arch 中文'
    ]) {
      expect(containsGroupMention(body.toLowerCase(), 'arch'), body).toBe(true)
    }
  })

  it('resolves explicit members and body mentions for current members only', () => {
    const targets = resolveGroupRecipients(
      GROUP.members.map((member) => ({
        botSlug: member.botSlug,
        name: BOTS.find((bot) => bot.slug === member.botSlug)?.name
      })),
      'no token here but @Architect and @ghost',
      ['@writer', 'ghost', 'writer']
    )
    expect(targets).toEqual(['arch', 'writer'])
    expect(resolveGroupRecipients([], 'nothing', ['@writer'])).toEqual([])
  })

  it('previews explicit selected members without changing the selection', () => {
    const preference = { mode: 'selected' as const, selected: ['writer'] }
    const preview = previewGroupRecipients(GROUP, BOTS, 'one-off @reviewer', preference)
    expect(preview.targets).toEqual(['writer', 'reviewer'])
    expect(preview.explicitMentions).toEqual(['writer'])
    expect(preview.valid).toBe(true)
    expect(preference.selected).toEqual(['writer'])
  })

  it('blocks empty, stale and targetless sends', () => {
    expect(
      previewGroupRecipients(GROUP, BOTS, 'hello @writer', {
        mode: 'selected',
        selected: []
      }).error
    ).toContain('Choose at least one member')
    const stale = previewGroupRecipients(GROUP, BOTS, 'hello @writer', {
      mode: 'selected',
      selected: ['ghost', 'writer']
    })
    expect(stale.valid).toBe(false)
    expect(stale.invalidSelected).toEqual(['ghost'])
    expect(stale.error).toContain('@ghost')
    expect(
      previewGroupRecipients(GROUP, BOTS, 'plain message', {
        mode: 'mentions',
        selected: []
      }).error
    ).toContain('No group member would be woken')
    expect(
      previewGroupRecipients({ members: [] }, BOTS, 'plain', {
        mode: 'all',
        selected: []
      }).error
    ).toContain('no members')
  })

  it('distinguishes explicit all-members sends', () => {
    const preview = previewGroupRecipients(GROUP, BOTS, 'status update', {
      mode: 'all',
      selected: []
    })
    expect(preview.valid).toBe(true)
    expect(preview.targets).toEqual(['arch', 'writer', 'reviewer'])
    expect(preview.explicitMentions).toEqual(['arch', 'writer', 'reviewer'])
  })
})

describe('group recipient preference storage', () => {
  it('persists a per-group choice and isolates groups', () => {
    saveGroupRecipientPreference('g1', { mode: 'selected', selected: ['writer', '@writer'] })
    saveGroupRecipientPreference('g2', { mode: 'all', selected: [] })
    expect(loadGroupRecipientPreference('g1')).toEqual({
      mode: 'selected',
      selected: ['writer']
    })
    expect(loadGroupRecipientPreference('g2')).toEqual({ mode: 'all', selected: [] })
    expect(loadGroupRecipientPreference('missing')).toEqual(defaultGroupRecipientPreference())
  })
})
