import { describe, expect, it } from 'bun:test'
import { soulExcerpt } from './BotWorkspaceWelcome'

describe('soulExcerpt', () => {
  it('ignores template headings, HTML comments, and default placeholder copy', () => {
    const template = [
      '<!-- You own this file. It is the only place that says how UI大王 works. -->',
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
      '# UI大王',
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
