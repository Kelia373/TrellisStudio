import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RAIL_SECTION_ORDER,
  defaultRailSectionsPreferences,
  parseRailSectionsPreferences,
  RAIL_SECTION_MIN_SIZE,
  RAIL_SECTIONS_STORAGE_KEY,
  reorderRailSections,
  resizeRailSectionPair
} from './rail-sections-state'

describe('rail sections state', () => {
  it('starts with Bots, Projects, Quick Chats in order and remembers the local key', () => {
    expect(DEFAULT_RAIL_SECTION_ORDER).toEqual(['bots', 'projects', 'quick-chats'])
    expect(RAIL_SECTIONS_STORAGE_KEY).toBe('trellis:rail-sections')
    const initial = defaultRailSectionsPreferences()
    expect(initial.order).toEqual(['bots', 'projects', 'quick-chats'])
    expect(initial.collapsed).toEqual({ bots: false, projects: false, 'quick-chats': false })
    for (const id of DEFAULT_RAIL_SECTION_ORDER) {
      expect(initial.sizes[id]).toBeGreaterThanOrEqual(RAIL_SECTION_MIN_SIZE)
    }
  })

  it('sanitizes stored order, collapse flags and sizes', () => {
    const parsed = parseRailSectionsPreferences(
      JSON.stringify({
        order: ['quick-chats', 'bots', 'bots'],
        collapsed: { projects: true },
        sizes: { bots: 500, projects: 10, 'quick-chats': 200 }
      })
    )
    expect(parsed.order).toEqual(['quick-chats', 'bots', 'projects'])
    expect(parsed.collapsed).toEqual({ bots: false, projects: true, 'quick-chats': false })
    expect(parsed.sizes).toEqual({ bots: 500, projects: RAIL_SECTION_MIN_SIZE, 'quick-chats': 200 })
  })

  it('falls back to defaults for missing or unreadable records', () => {
    expect(parseRailSectionsPreferences(null)).toEqual(defaultRailSectionsPreferences())
    expect(parseRailSectionsPreferences('{not-json')).toEqual(defaultRailSectionsPreferences())
    expect(parseRailSectionsPreferences(JSON.stringify({ order: 'nope' }))).toEqual(
      defaultRailSectionsPreferences()
    )
  })

  it('reorders by moving the dragged section into the dropped section slot', () => {
    const order = [...DEFAULT_RAIL_SECTION_ORDER]
    expect(reorderRailSections(order, 'bots', 'quick-chats')).toEqual([
      'projects',
      'quick-chats',
      'bots'
    ])
    expect(reorderRailSections(order, 'quick-chats', 'bots')).toEqual([
      'quick-chats',
      'bots',
      'projects'
    ])
    expect(reorderRailSections(order, 'projects', 'projects')).toEqual(order)
    expect(reorderRailSections(order, 'projects', 'missing' as never)).toEqual(order)
  })

  it('resizes adjacent sections while keeping their combined size and minimum height', () => {
    const sizes = { bots: 300, projects: 420, 'quick-chats': 200 }
    expect(resizeRailSectionPair(sizes, 'bots', 'projects', 40)).toEqual({
      bots: 340,
      projects: 380,
      'quick-chats': 200
    })
    expect(resizeRailSectionPair(sizes, 'bots', 'projects', 20, 2)).toEqual({
      bots: 340,
      projects: 380,
      'quick-chats': 200
    })
    expect(resizeRailSectionPair(sizes, 'bots', 'projects', 999)).toEqual({
      bots: 648,
      projects: RAIL_SECTION_MIN_SIZE,
      'quick-chats': 200
    })
    expect(resizeRailSectionPair(sizes, 'bots', 'projects', -999)).toEqual({
      bots: RAIL_SECTION_MIN_SIZE,
      projects: 648,
      'quick-chats': 200
    })
  })
})
