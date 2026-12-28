import { useCallback, useState } from 'react'
import {
  parseRailSectionsPreferences,
  RAIL_SECTIONS_STORAGE_KEY,
  type RailSectionId,
  type RailSectionsPreferences,
  reorderRailSections,
  resizeRailSectionPair
} from './rail-sections-state'

function readStoredPreferences(): RailSectionsPreferences {
  try {
    return parseRailSectionsPreferences(
      globalThis.localStorage?.getItem(RAIL_SECTIONS_STORAGE_KEY) ?? null
    )
  } catch {
    return parseRailSectionsPreferences(null)
  }
}

function writeStoredPreferences(preferences: RailSectionsPreferences): void {
  try {
    globalThis.localStorage?.setItem(RAIL_SECTIONS_STORAGE_KEY, JSON.stringify(preferences))
  } catch {
    // Restricted storage keeps the layout in memory for this session.
  }
}

export interface RailSectionsController extends RailSectionsPreferences {
  toggleSectionCollapsed: (id: RailSectionId) => void
  setSectionCollapsed: (id: RailSectionId, collapsed: boolean) => void
  reorderSections: (source: RailSectionId, target: RailSectionId) => void
  resizeSections: (
    upper: RailSectionId,
    lower: RailSectionId,
    delta: number,
    scale?: number
  ) => void
}

/** Local-device memory for section order, collapse arrows and divider sizes. */
export function useRailSections(): RailSectionsController {
  const [preferences, setPreferences] = useState<RailSectionsPreferences>(readStoredPreferences)

  const update = useCallback(
    (updater: (current: RailSectionsPreferences) => RailSectionsPreferences) => {
      setPreferences((current) => {
        const next = updater(current)
        writeStoredPreferences(next)
        return next
      })
    },
    []
  )

  const setSectionCollapsed = useCallback(
    (id: RailSectionId, collapsed: boolean) => {
      update((current) => {
        if (current.collapsed[id] === collapsed) return current
        return { ...current, collapsed: { ...current.collapsed, [id]: collapsed } }
      })
    },
    [update]
  )

  const toggleSectionCollapsed = useCallback(
    (id: RailSectionId) => {
      update((current) => ({
        ...current,
        collapsed: { ...current.collapsed, [id]: !current.collapsed[id] }
      }))
    },
    [update]
  )

  const reorderSections = useCallback(
    (source: RailSectionId, target: RailSectionId) => {
      update((current) => {
        const order = reorderRailSections(current.order, source, target)
        return order.every((id, index) => id === current.order[index])
          ? current
          : { ...current, order }
      })
    },
    [update]
  )

  const resizeSections = useCallback(
    (upper: RailSectionId, lower: RailSectionId, delta: number, scale = 1) => {
      update((current) => {
        if (!Number.isFinite(delta) || delta === 0) return current
        return {
          ...current,
          sizes: resizeRailSectionPair(current.sizes, upper, lower, delta, scale)
        }
      })
    },
    [update]
  )

  return {
    ...preferences,
    toggleSectionCollapsed,
    setSectionCollapsed,
    reorderSections,
    resizeSections
  }
}
