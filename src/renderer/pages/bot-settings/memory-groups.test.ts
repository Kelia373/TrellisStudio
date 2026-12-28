import { describe, expect, it } from 'vitest'
import { groupMemoryFiles, isDailyMemoryFile, memoryFileStem } from './memory-groups'

describe('memory-groups', () => {
  it('recognizes YYYY-MM-DD file stems with or without .md', () => {
    expect(isDailyMemoryFile('2026-12-22')).toBe(true)
    expect(isDailyMemoryFile('2026-12-22.md')).toBe(true)
    expect(isDailyMemoryFile('2026-02-30')).toBe(false)
    expect(isDailyMemoryFile('2026-13-01')).toBe(false)
    expect(isDailyMemoryFile('decisions')).toBe(false)
    expect(isDailyMemoryFile('2026-12-22-notes')).toBe(false)
    expect(memoryFileStem('2026-12-22.md')).toBe('2026-12-22')
  })

  it('groups daily memory newest first and keeps topic notes separate', () => {
    const grouped = groupMemoryFiles([
      { name: 'release', bytes: 5 },
      { name: '2026-11-02', bytes: 10 },
      { name: 'decisions', bytes: 32 },
      { name: '2026-12-20', bytes: 20 },
      { name: '2026-12-01.md', bytes: 15 }
    ])
    expect(grouped.daily.map((file) => file.name)).toEqual([
      '2026-12-20',
      '2026-12-01.md',
      '2026-11-02'
    ])
    expect(grouped.topics.map((file) => file.name)).toEqual(['decisions', 'release'])
  })
})
