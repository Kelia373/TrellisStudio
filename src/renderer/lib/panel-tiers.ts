/**
 * Tiered panel mounting policy (Item #269).
 *
 * Workspace trees and chat panels are never kept mounted without bound:
 * - hot    the currently visible tree / chat is fully mounted;
 * - warm   the most recently used 1-2 background trees / chats stay mounted
 *          (hidden) so fast back-and-forth switches never flash or remount;
 * - cold   every other background tree / chat unmounts its heavy DOM and
 *          in-memory transcript snapshot, keeping only restorable state (draft,
 *          scroll position, session record/index) for lazy rehydration.
 *
 * Active work (see `panel-protection.ts` and `acp-session-protection.ts`) is
 * pinned warm and can never be forced cold.
 */

export type PanelTier = 'hot' | 'warm' | 'cold'

/** Number of recently left project trees kept warm-mounted alongside the active one. */
export const WARM_PROJECT_LIMIT = 2

/** Number of recently viewed background chat sessions kept warm-mounted per pane. */
export const WARM_CHAT_LIMIT = 2

export function projectTierOf(
  projectId: string,
  activeProjectId: string,
  recentProjectIds: readonly string[]
): PanelTier {
  if (!projectId) return 'cold'
  if (projectId === activeProjectId) return 'hot'
  const warm = recentProjectIds.filter((id) => id !== activeProjectId).slice(0, WARM_PROJECT_LIMIT)
  return warm.includes(projectId) ? 'warm' : 'cold'
}

/**
 * The mounted project ids in selection order: active first, then warm recent
 * parked projects, then parked projects pinned by protected work. Any other
 * parked tree is cold and has no host mounted.
 */
export function selectMountedProjectIds(input: {
  activeProjectId: string
  parkedIds: readonly string[]
  recentProjectIds: readonly string[]
  protectedProjectIds: ReadonlySet<string>
}): string[] {
  const liveParked = new Set(input.parkedIds.filter((id) => id !== input.activeProjectId))
  const ids: string[] = [input.activeProjectId]
  const add = (id: string | null | undefined): void => {
    if (!id || ids.includes(id)) return
    if (id !== input.activeProjectId && !liveParked.has(id)) return
    ids.push(id)
  }
  const recentParked = input.recentProjectIds.filter(
    (id) => id !== input.activeProjectId && liveParked.has(id)
  )
  for (const id of recentParked.slice(0, WARM_PROJECT_LIMIT)) add(id)
  for (const id of input.parkedIds) {
    if (input.protectedProjectIds.has(id)) add(id)
  }
  return ids
}
