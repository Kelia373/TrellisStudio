import { describe, expect, it } from 'vitest'
import { failedTargetsByMessage } from './bot-group-retry'

describe('persistent group failure list indexing', () => {
  it('groups failed targets by original message, deduplicating and keeping queue order', () => {
    const map = failedTargetsByMessage([
      { sourceMessageId: 'm-owner', targetBotSlugs: ['writer', 'reviewer'] },
      { sourceMessageId: 'm-owner', targetBotSlugs: ['writer', 'ui'] },
      { sourceMessageId: 'm-other', targetBotSlugs: ['writer'] },
      { sourceMessageId: 'm-empty', targetBotSlugs: [] },
      { sourceMessageId: '  ', targetBotSlugs: ['writer'] }
    ])
    expect([...map.entries()]).toEqual([
      ['m-owner', ['writer', 'reviewer', 'ui']],
      ['m-other', ['writer']]
    ])
  })

  it('tolerates missing or blank delivery fields', () => {
    expect(failedTargetsByMessage(undefined).size).toBe(0)
    expect(
      failedTargetsByMessage([
        { sourceMessageId: 'm-1', targetBotSlugs: ['  ', 'writer'] },
        { sourceMessageId: 'm-2', targetBotSlugs: [''] }
      ]).get('m-1')
    ).toEqual(['writer'])
  })
})
