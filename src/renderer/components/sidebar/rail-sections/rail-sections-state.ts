export type RailSectionId = 'bots' | 'projects' | 'quick-chats'

export const DEFAULT_RAIL_SECTION_ORDER: readonly RailSectionId[] = [
  'bots',
  'projects',
  'quick-chats'
]

export const RAIL_SECTION_MIN_SIZE = 72
const MAX_SECTION_SIZE = 4000

export const RAIL_SECTIONS_STORAGE_KEY = 'trellis:rail-sections'

export interface RailSectionsPreferences {
  order: RailSectionId[]
  collapsed: Record<RailSectionId, boolean>
  /** Relative flex weights; each section is at least {@link RAIL_SECTION_MIN_SIZE}. */
  sizes: Record<RailSectionId, number>
}

const DEFAULT_SIZES: Record<RailSectionId, number> = {
  bots: 300,
  projects: 420,
  'quick-chats': 200
}

export function isRailSectionId(value: unknown): value is RailSectionId {
  return (
    typeof value === 'string' && (DEFAULT_RAIL_SECTION_ORDER as readonly string[]).includes(value)
  )
}

export function defaultRailSectionsPreferences(): RailSectionsPreferences {
  return {
    order: [...DEFAULT_RAIL_SECTION_ORDER],
    collapsed: { bots: false, projects: false, 'quick-chats': false },
    sizes: { ...DEFAULT_SIZES }
  }
}

function sanitizeOrder(value: unknown): RailSectionId[] | null {
  if (!Array.isArray(value)) return null
  const seen = new Set<RailSectionId>()
  const order: RailSectionId[] = []
  for (const raw of value) {
    if (!isRailSectionId(raw) || seen.has(raw)) continue
    seen.add(raw)
    order.push(raw)
  }
  if (order.length === 0) return null
  for (const id of DEFAULT_RAIL_SECTION_ORDER) {
    if (!seen.has(id)) order.push(id)
  }
  return order
}

function sanitizeSize(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(MAX_SECTION_SIZE, Math.max(RAIL_SECTION_MIN_SIZE, Math.round(value)))
}

/** Parse one locally stored rail-sections record without trusting its shape. */
export function parseRailSectionsPreferences(raw: string | null): RailSectionsPreferences {
  const fallback = defaultRailSectionsPreferences()
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return fallback
    const record = parsed as Record<string, unknown>
    const order = sanitizeOrder(record.order)
    if (!order) return fallback
    const collapsedRecord =
      record.collapsed && typeof record.collapsed === 'object'
        ? (record.collapsed as Record<string, unknown>)
        : {}
    const sizeRecord =
      record.sizes && typeof record.sizes === 'object'
        ? (record.sizes as Record<string, unknown>)
        : {}
    return {
      order,
      collapsed: {
        bots: collapsedRecord.bots === true,
        projects: collapsedRecord.projects === true,
        'quick-chats': collapsedRecord['quick-chats'] === true
      },
      sizes: {
        bots: sanitizeSize(sizeRecord.bots, fallback.sizes.bots),
        projects: sanitizeSize(sizeRecord.projects, fallback.sizes.projects),
        'quick-chats': sanitizeSize(sizeRecord['quick-chats'], fallback.sizes['quick-chats'])
      }
    }
  } catch {
    return fallback
  }
}

/** Move `source` into `target`'s current slot; unknown ids leave the order unchanged. */
export function reorderRailSections(
  order: readonly RailSectionId[],
  source: RailSectionId,
  target: RailSectionId
): RailSectionId[] {
  if (source === target) return [...order]
  const from = order.indexOf(source)
  const to = order.indexOf(target)
  if (from === -1 || to === -1) return [...order]
  const next = order.filter((id) => id !== source)
  next.splice(to, 0, source)
  return next
}

/**
 * Move the divider between two adjacent sections by `delta` (positive =
 * downward = upper grows, lower shrinks). Both stay at least the minimum
 * size and their combined size is preserved.
 */
export function resizeRailSectionPair(
  sizes: Record<RailSectionId, number>,
  upper: RailSectionId,
  lower: RailSectionId,
  delta: number,
  scale = 1
): Record<RailSectionId, number> {
  if (upper === lower) return { ...sizes }
  const upperSize = sizes[upper]
  const lowerSize = sizes[lower]
  if (!Number.isFinite(upperSize) || !Number.isFinite(lowerSize)) return { ...sizes }
  const total = upperSize + lowerSize
  if (total <= RAIL_SECTION_MIN_SIZE * 2) {
    return { ...sizes, [upper]: RAIL_SECTION_MIN_SIZE, [lower]: RAIL_SECTION_MIN_SIZE }
  }
  const requested = upperSize + delta * (Number.isFinite(scale) && scale > 0 ? scale : 1)
  const nextUpper = Math.min(
    total - RAIL_SECTION_MIN_SIZE,
    Math.max(RAIL_SECTION_MIN_SIZE, Math.round(requested))
  )
  return { ...sizes, [upper]: nextUpper, [lower]: total - nextUpper }
}
