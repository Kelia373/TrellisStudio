import { motion } from 'framer-motion'
import { memo, useMemo, useRef } from 'react'
import {
  useProtectedAcpSessionSignature,
  useProtectedEditorSignature,
  useProtectedTerminalSignature
} from '@/hooks/use-panel-protection'
import { parseSessionSignature } from '@/lib/acp-session-protection'
import { OVERFLOW_CLIP } from '@/lib/overflow-clip'
import { collectProtectedProjectIds, parseProtectionSignature } from '@/lib/panel-protection'
import { selectMountedProjectIds } from '@/lib/panel-tiers'
import { findPaneById, useWorkspaceStore, type WorkspaceTab } from '@/stores/workspace-store'
import { ProjectPaneContext, selectProjectTree } from '@/stores/workspace-store/pane-context'
import type { LeafNode } from '@/types/workspace.types'
import { PaneRenderer } from './PaneRenderer'

export interface ProjectTreeHostProps {
  /** Project whose tree this host renders ('' = the pre-first-commit active tree). */
  projectId: string
  /** True for the one visible tree; every warm/pinned host stays mounted hidden. */
  isActiveProject: boolean
  /** Mobile shell only: render this leaf instead of the whole tree (active host only). */
  leafOverride?: LeafNode | null
  onCloseTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  onCloseTabs?: (tabs: WorkspaceTab[]) => void
  closingTerminalIds?: string[]
}

/**
 * Hidden warm hosts keep layout (xterm needs a non-zero size to fit) but are
 * invisible, unclickable and out of the tab order / accessibility tree.
 */
const HIDDEN_HOST_CLASS = 'absolute inset-0 invisible pointer-events-none'
const HIDDEN_HOST_ATTRS = { 'aria-hidden': true, inert: '' } as const

/**
 * Project ids whose trees stay mounted (Item #269):
 * - hot: the active project (fully rendered, visible);
 * - warm: the most recently left projects (`WARM_PROJECT_LIMIT`), plus any
 *   parked project pinned by protected work (live terminal, unsaved editor,
 *   running task / approval / question / subagent, launch handoff / prewarm);
 * - cold: every other parked tree has no host at all (its store tree stays the
 *   single source of truth and remounts lazily when activated).
 *
 * Mount order is stable across switches (existing hosts never reshuffle, which
 * would reload iframes/webviews inside a tree); a newly warm/cold-returning
 * host is appended. A dropped or cold-unmounted project leaves the list.
 */
export function useMountedProjectIds(): string[] {
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId)
  const root = useWorkspaceStore((state) => state.root)
  const parkedTrees = useWorkspaceStore((state) => state.parkedTrees)
  const recentProjectIds = useWorkspaceStore((state) => state.recentProjectIds)
  const terminalSignature = useProtectedTerminalSignature()
  const editorSignature = useProtectedEditorSignature()
  const acpSignature = useProtectedAcpSessionSignature()
  const mounted = useMemo(() => {
    const protectedProjectIds = collectProtectedProjectIds(
      { activeProjectId, root, parkedTrees: parkedTrees ?? {} },
      parseProtectionSignature(terminalSignature),
      parseProtectionSignature(editorSignature),
      parseSessionSignature(acpSignature)
    )
    return selectMountedProjectIds({
      activeProjectId,
      parkedIds: Object.keys(parkedTrees ?? {}),
      recentProjectIds: recentProjectIds ?? [],
      protectedProjectIds
    })
  }, [
    activeProjectId,
    root,
    parkedTrees,
    recentProjectIds,
    terminalSignature,
    editorSignature,
    acpSignature
  ])
  const orderRef = useRef<string[]>([])
  const ordered = orderRef.current.filter((id) => mounted.includes(id))
  for (const id of mounted) if (!ordered.includes(id)) ordered.push(id)
  orderRef.current = ordered
  return ordered
}

/**
 * One project's pane tree, kept mounted across project switches (AD-13):
 * hot/warm panels inside keep their xterm instances, chat state and webviews
 * while the project is hidden. Every tree component reads this project's tree
 * through `ProjectPaneContext`, and a hidden host's panels render with
 * `isVisible=false`. Cold trees are not rendered by this host at all.
 */
function ProjectTreeHostView({
  projectId,
  isActiveProject,
  leafOverride,
  ...rendererProps
}: ProjectTreeHostProps): React.JSX.Element {
  const root = useWorkspaceStore((state) => selectProjectTree(state, projectId).root)
  const fullscreenPaneId = useWorkspaceStore(
    (state) => selectProjectTree(state, projectId).fullscreenPaneId
  )
  const fullscreenPane = useMemo(() => {
    if (!fullscreenPaneId) return null
    const pane = findPaneById(root, fullscreenPaneId)
    return pane?.type === 'leaf' ? pane : null
  }, [fullscreenPaneId, root])
  const contextValue = useMemo(() => ({ projectId, isActiveProject }), [projectId, isActiveProject])

  return (
    <ProjectPaneContext.Provider value={contextValue}>
      <div
        data-project-tree={projectId}
        data-project-tree-state={isActiveProject ? 'active' : 'hidden'}
        data-project-tree-tier={isActiveProject ? 'hot' : 'warm'}
        className={isActiveProject ? 'h-full w-full' : HIDDEN_HOST_CLASS}
        {...(isActiveProject ? {} : HIDDEN_HOST_ATTRS)}
      >
        <motion.div
          key={fullscreenPaneId ? 'fullscreen' : 'normal'}
          initial={{ opacity: 0.85, scale: 0.97 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.2, ease: 'easeOut' }}
          className={`h-full min-h-0 flex-1 ${OVERFLOW_CLIP}`}
        >
          <PaneRenderer
            key={leafOverride?.id}
            node={leafOverride ?? fullscreenPane ?? root}
            {...rendererProps}
          />
        </motion.div>
      </div>
    </ProjectPaneContext.Provider>
  )
}

/**
 * Notify gate: while a host is hidden, parent re-renders (callback identity,
 * layout state) are ignored - it re-renders only when its own tree changes
 * through the store, and takes the fresh props the moment it becomes active.
 */
export const ProjectTreeHost = memo(
  ProjectTreeHostView,
  (prev, next) =>
    !prev.isActiveProject && !next.isActiveProject && prev.projectId === next.projectId
)
