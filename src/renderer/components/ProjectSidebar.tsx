import type { DetectedShells } from '@shared/types/ipc.types'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Bot, FolderKanban } from '@/components/icons'
import { QuickChatsGroup } from '@/components/shell/QuickChatsGroup'
import { RailTooltip } from '@/components/shell/rail-button'
import { suppressSidebarContextMenu } from '@/components/shell/sidebar-context-menu-guard'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { shellApi } from '@/lib/api'
import { pickFolderAsProject } from '@/lib/project-folder'
import { cn } from '@/lib/utils'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useProjectActions, useProjectStore } from '@/stores/project-store'
import type { Project, ProjectColor, ProjectGroup } from '@/types/project'
import { ColorPickerPopover } from './ColorPickerPopover'
import { ConfirmDialog } from './ConfirmDialog'
import { NewGroupModal } from './NewGroupModal'
import { NewWorktreeModal } from './NewWorktreeModal'
import { useRailCollapsed } from './shell/rail/rail-density'
import { RAIL_BLOCK_FADE_CLASS } from './shell/rail/rail-motion'
import { useOpenRailWorktreeSwitcher } from './shell/rail/worktree-switcher'
import { AddProjectMenu } from './sidebar/add-project-menu'
import { BotsSection } from './sidebar/BotsSection'
import { GroupContextMenuContent } from './sidebar/group-context-menu'
import {
  ArchivedProjectContextMenuContent,
  ProjectContextMenuContent
} from './sidebar/project-context-menu'
import { ProjectList } from './sidebar/project-list'
import { layoutRailProjects } from './sidebar/rail-project-order'
import { RAIL_SECTION_BUTTON_CLASS, type RailSectionDragProps } from './sidebar/rail-section-header'
import {
  RailSectionBlock,
  type RailSectionLayoutProps
} from './sidebar/rail-sections/RailSectionBlock'
import { RailSectionDivider } from './sidebar/rail-sections/RailSectionDivider'
import { isRailSectionId, type RailSectionId } from './sidebar/rail-sections/rail-sections-state'
import { useRailSections } from './sidebar/rail-sections/use-rail-sections'
import { SSHResizableSection } from './sidebar/ssh-section'
import type { ColorPickerState, ProjectSidebarProps } from './sidebar/types'
import { useProjectRail } from './sidebar/use-project-rail'
import { useRailImportChats } from './sidebar/use-rail-import-chats'

const RAIL_SECTION_LABELS: Record<RailSectionId, string> = {
  bots: 'Bots',
  projects: 'Projects',
  'quick-chats': 'Quick Chats'
}

export type SidebarTab = 'bots' | 'projects'

export const SIDEBAR_ACTIVE_TAB_STORAGE_KEY = 'trellis:sidebar-active-tab'

const SIDEBAR_TABS: readonly { id: SidebarTab; label: string }[] = [
  { id: 'bots', label: 'Bots' },
  { id: 'projects', label: 'Projects' }
]

function tabForWorkspaceId(activeProjectId?: string): SidebarTab | null {
  const trimmed = activeProjectId?.trim()
  if (!trimmed) return null
  const target = parseWorkspaceTarget(trimmed)
  return target.kind === 'bot' || target.kind === 'group' ? 'bots' : 'projects'
}

function readStoredSidebarTab(activeProjectId?: string): SidebarTab {
  try {
    const raw = globalThis.localStorage?.getItem(SIDEBAR_ACTIVE_TAB_STORAGE_KEY)
    if (raw === 'bots' || raw === 'projects') return raw
  } catch {
    // Restricted storage falls back to workspace context.
  }
  return tabForWorkspaceId(activeProjectId) ?? 'bots'
}

function writeStoredSidebarTab(tab: SidebarTab): void {
  try {
    globalThis.localStorage?.setItem(SIDEBAR_ACTIVE_TAB_STORAGE_KEY, tab)
  } catch {
    // Restricted storage keeps tab state in memory for this session.
  }
}

/**
 * The shell Rail's Projects section: header with one `+` menu, search, the
 * project list (diff stat on each row, no chat lists) and the SSH section. The
 * Rail container runs the worktree reconciler itself so it keeps running while
 * collapsed, and owns the footer.
 */
export function ProjectSidebar({
  projects,
  activeProjectId,
  onSelectProject,
  onNewProject,
  onUpdateProject,
  onDeleteProject,
  onArchiveProject,
  onRestoreProject,
  onReorderProjects,
  onSSHConnect,
  onSelectSSHProfile,
  activeSSHProfileId,
  renderProjectContent
}: ProjectSidebarProps): React.JSX.Element {
  const collapsed = useRailCollapsed()
  const [activeTab, setActiveTab] = useState<SidebarTab>(() =>
    readStoredSidebarTab(activeProjectId)
  )
  const activeTabRef = useRef<SidebarTab>(activeTab)
  activeTabRef.current = activeTab
  const previousActiveProjectIdRef = useRef<string | undefined>(activeProjectId)
  const tabListRef = useRef<HTMLDivElement>(null)

  // Follow external workspace switches (e.g. Command Palette) to the matching
  // sidebar tab only when `activeProjectId` actually changes, so users remain
  // free to browse the other tab manually within the same workspace.
  useEffect(() => {
    if (previousActiveProjectIdRef.current === activeProjectId) return
    previousActiveProjectIdRef.current = activeProjectId
    const targetTab = tabForWorkspaceId(activeProjectId)
    if (!targetTab || activeTabRef.current === targetTab) return
    setActiveTab(targetTab)
    writeStoredSidebarTab(targetTab)
  }, [activeProjectId])
  const railSections = useRailSections()
  const {
    order: sectionOrder,
    collapsed: sectionCollapsed,
    sizes: sectionSizes,
    toggleSectionCollapsed,
    reorderSections,
    resizeSections
  } = railSections
  const [draggingSection, setDraggingSection] = useState<RailSectionId | null>(null)
  const draggingSectionRef = useRef<RailSectionId | null>(null)
  const [dropTargetSection, setDropTargetSection] = useState<RailSectionId | null>(null)
  const sectionsStackRef = useRef<HTMLDivElement>(null)
  const {
    addGroup,
    removeGroup,
    renameGroup,
    toggleGroupCollapse,
    moveProjectToGroup,
    reorderGroups,
    reorderProjectInGroup,
    updateGroup
  } = useProjectActions()
  const storeGroups = useProjectStore((state) => state.groups)
  const groups = useMemo(() => storeGroups ?? [], [storeGroups])

  // Show archived toggle state
  const [showArchived, setShowArchived] = useState(false)

  // Group management states
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editGroupName, setEditGroupName] = useState('')
  // Open when non-null; `projectIdToMove` moves that project into the new group.
  const [newGroupModal, setNewGroupModal] = useState<{ projectIdToMove?: string } | null>(null)
  const [groupDeleteConfirm, setGroupDeleteConfirm] = useState<{
    group: ProjectGroup
    deleteProjects: boolean
  } | null>(null)

  // Last right-click coordinates, captured so the `ColorPickerPopover` (a
  // Popover, not a Radix context menu) can open near the pointer after a
  // "Change Color" menu item is selected. The Radix `<ContextMenuTrigger>`
  // wrapping each row owns menu open/positioning.
  const contextMenuPosRef = useRef({ x: 0, y: 0 })

  const [activeDragOverGroupId, setActiveDragOverGroupId] = useState<string | null>(null)
  const activeDragOverGroupIdRef = useRef<string | null>(null)

  // Inline editing state
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')

  // Dialog targets: each dialog is open while its target is non-null.
  const [colorPicker, setColorPicker] = useState<ColorPickerState | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  const [worktreeProjectId, setWorktreeProjectId] = useState<string | null>(null)
  const openWorktreeSwitcher = useOpenRailWorktreeSwitcher()

  // Import chats (the `+` menu) into the open project's working copy.
  const { onImportChats, dialog: importChatsDialog } = useRailImportChats(projects, activeProjectId)

  const handleOpenColorPicker = useCallback(
    (targetId: string, targetType: 'project' | 'group'): void => {
      setColorPicker({ ...contextMenuPosRef.current, targetId, targetType })
    },
    []
  )

  const closeColorPicker = useCallback((): void => {
    setColorPicker(null)
  }, [])

  const handleColorChange = useCallback(
    (color: ProjectColor): void => {
      if (!colorPicker) return
      if (colorPicker.targetType === 'project') {
        onUpdateProject(colorPicker.targetId, { color })
      } else {
        updateGroup(colorPicker.targetId, { color })
      }
    },
    [colorPicker, onUpdateProject, updateGroup]
  )

  // Available shells state
  const [availableShells, setAvailableShells] = useState<DetectedShells | null>(null)

  // Fetch available shells on mount
  useEffect(() => {
    const fetchShells = async () => {
      try {
        const result = await shellApi.getAvailableShells()
        if (result.success) {
          setAvailableShells(result.data)
        }
      } catch {
        // Ignore errors
      }
    }
    void fetchShells()
  }, [])

  const {
    status: projectStatus,
    openProject,
    openNeedsYou
  } = useProjectRail({ activeProjectId, onSelectProject })
  const handleCreateGroupSubmit = useCallback(
    (name: string) => {
      const newGroupId = addGroup(name)
      if (newGroupModal?.projectIdToMove) {
        moveProjectToGroup(newGroupModal.projectIdToMove, newGroupId)
      }
    },
    [addGroup, moveProjectToGroup, newGroupModal]
  )

  const handleAddNewProjectToGroup = useCallback(
    async (groupId: string) => {
      try {
        const result = await pickFolderAsProject()
        if (result.kind === 'cancelled' || result.kind === 'restore-failed') return
        moveProjectToGroup(result.project.id, groupId)
        toast(
          result.kind === 'added' ? 'Project created' : 'Project moved',
          result.kind === 'added'
            ? { description: `Created project "${result.project.name}" and added to group.` }
            : {
                description: `"${result.project.name}" was already a project. Moved it to the group.`
              }
        )
      } catch (err) {
        console.error('Failed to create project:', err)
        toast.error('Error', {
          description: `Failed to create project from folder: ${err instanceof Error ? err.message : String(err)}`
        })
      }
    },
    [moveProjectToGroup]
  )

  // Shared by project and group rows.
  const handleRowContextMenu = useCallback((e: React.MouseEvent): void => {
    // F1: no preventDefault() — Radix's `<ContextMenuTrigger asChild>` composes
    // this handler ahead of its own handleOpen (checkForDefaultPrevented: true);
    // a preventDefault here would make Radix skip opening the menu. Radix's
    // own handleContextMenu already suppresses the native menu.
    e.stopPropagation()
    // Capture the pointer for the ColorPickerPopover.
    contextMenuPosRef.current = { x: e.clientX, y: e.clientY }
  }, [])

  const handleStartRenameGroup = useCallback((group: ProjectGroup): void => {
    setEditingGroupId(group.id)
    setEditGroupName(group.name)
  }, [])

  const handleConfirmDeleteGroup = useCallback(
    (group: ProjectGroup, deleteProjects: boolean): void => {
      setGroupDeleteConfirm({ group, deleteProjects })
    },
    []
  )

  const handleDeleteGroup = useCallback((): void => {
    if (groupDeleteConfirm) {
      removeGroup(groupDeleteConfirm.group.id, groupDeleteConfirm.deleteProjects)
    }
    setGroupDeleteConfirm(null)
  }, [groupDeleteConfirm, removeGroup])

  // Split active and archived projects
  const activeProjects = useMemo(() => projects.filter((p) => !p.isArchived), [projects])
  const archivedProjects = useMemo(() => projects.filter((p) => p.isArchived), [projects])

  const renderGroupContextMenu = useCallback(
    (group: ProjectGroup): React.ReactNode => (
      <GroupContextMenuContent
        group={group}
        activeProjects={activeProjects}
        onStartRename={handleStartRenameGroup}
        onOpenColorPicker={handleOpenColorPicker}
        moveProjectToGroup={moveProjectToGroup}
        onImportProject={(groupId) => void handleAddNewProjectToGroup(groupId)}
        onConfirmDelete={handleConfirmDeleteGroup}
      />
    ),
    [
      activeProjects,
      handleStartRenameGroup,
      handleOpenColorPicker,
      moveProjectToGroup,
      handleAddNewProjectToGroup,
      handleConfirmDeleteGroup
    ]
  )

  const handleStartRename = useCallback((project: Project): void => {
    setEditingId(project.id)
    setEditName(project.name)
  }, [])

  const handleSaveRename = useCallback(
    (projectId: string): void => {
      if (editName.trim()) {
        onUpdateProject(projectId, { name: editName.trim() })
      }
      setEditingId(null)
      setEditName('')
    },
    [editName, onUpdateProject]
  )

  const handleCancelRename = useCallback((): void => {
    setEditingId(null)
    setEditName('')
  }, [])

  const handleDelete = useCallback((): void => {
    if (deleteTarget) {
      onDeleteProject(deleteTarget.id)
    }
    setDeleteTarget(null)
  }, [deleteTarget, onDeleteProject])

  const renderProjectContextMenu = useCallback(
    (project: Project): React.ReactNode => (
      <ProjectContextMenuContent
        project={project}
        groups={groups}
        availableShells={availableShells}
        onStartRename={handleStartRename}
        onOpenColorPicker={handleOpenColorPicker}
        onUpdateProject={onUpdateProject}
        moveProjectToGroup={moveProjectToGroup}
        onCreateGroupForProject={(projectId) => setNewGroupModal({ projectIdToMove: projectId })}
        onNewWorktree={setWorktreeProjectId}
        onSwitchWorktree={openWorktreeSwitcher}
        onArchiveProject={onArchiveProject}
        onConfirmDelete={setDeleteTarget}
      />
    ),
    [
      availableShells,
      handleStartRename,
      handleOpenColorPicker,
      onUpdateProject,
      onArchiveProject,
      groups,
      moveProjectToGroup,
      openWorktreeSwitcher
    ]
  )

  const renderArchivedProjectContextMenu = useCallback(
    (project: Project): React.ReactNode => (
      <ArchivedProjectContextMenuContent
        project={project}
        onRestoreProject={onRestoreProject}
        onConfirmDelete={setDeleteTarget}
      />
    ),
    [onRestoreProject]
  )

  const colorPickerTarget =
    colorPicker?.targetType === 'project'
      ? projects.find((p) => p.id === colorPicker.targetId)
      : groups.find((g) => g.id === colorPicker?.targetId)

  // Groups in group order, then the ungrouped projects (both Rail densities).
  const { groups: visibleGroups, ungrouped: ungroupedActiveProjects } = useMemo(
    () => layoutRailProjects(projects, groups),
    [projects, groups]
  )

  // With groups, "Groups" and "Projects" headers sit inside the list, so the
  // sidebar's own Projects header steps aside. With no group (or nothing to
  // list) it stays, and so does its + menu, the path to the first group.
  const showProjectGroupHeaders = visibleGroups.length > 0 && projects.length > 0

  const clearSectionDrag = useCallback(() => {
    draggingSectionRef.current = null
    setDraggingSection(null)
    setDropTargetSection(null)
  }, [])

  const sectionDragProps = useCallback(
    (id: RailSectionId): RailSectionDragProps => ({
      dragging: draggingSection === id,
      dropTarget: dropTargetSection === id && draggingSection !== null && draggingSection !== id,
      onDragStart: (event) => {
        draggingSectionRef.current = id
        setDraggingSection(id)
        setDropTargetSection(null)
        const transfer = event.dataTransfer
        if (!transfer) return
        try {
          transfer.effectAllowed = 'move'
          transfer.setData('application/x-trellis-rail-section', id)
          transfer.setData('text/plain', id)
        } catch {
          // Some embedded webviews restrict DataTransfer writes.
        }
      },
      onDragOver: (event) => {
        if (!draggingSectionRef.current || draggingSectionRef.current === id) return
        event.preventDefault()
        try {
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        } catch {
          // Ignore restricted DataTransfer.
        }
        setDropTargetSection(id)
      },
      onDrop: (event) => {
        event.preventDefault()
        const transfer = event.dataTransfer
        let transferred = ''
        try {
          transferred =
            transfer?.getData('application/x-trellis-rail-section') ||
            transfer?.getData('text/plain') ||
            ''
        } catch {
          transferred = ''
        }
        const source = isRailSectionId(transferred) ? transferred : draggingSectionRef.current
        if (source && source !== id) reorderSections(source, id)
        clearSectionDrag()
      },
      onDragEnd: clearSectionDrag
    }),
    [clearSectionDrag, draggingSection, dropTargetSection, reorderSections]
  )

  const handleTabChange = useCallback((next: SidebarTab) => {
    setActiveTab(next)
    writeStoredSidebarTab(next)
  }, [])

  const handleTabListKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp'
      if (!forward && !backward) return
      event.preventDefault()
      const next: SidebarTab = activeTab === 'bots' ? 'projects' : 'bots'
      handleTabChange(next)
      tabListRef.current
        ?.querySelector<HTMLButtonElement>(`[data-testid="sidebar-tab-${next}"]`)
        ?.focus()
    },
    [activeTab, handleTabChange]
  )

  const visibleSectionOrder = useMemo(() => {
    const allowed: ReadonlySet<RailSectionId> =
      activeTab === 'bots'
        ? collapsed
          ? new Set<RailSectionId>(['quick-chats'])
          : new Set<RailSectionId>(['bots', 'quick-chats'])
        : new Set<RailSectionId>(['projects', 'quick-chats'])
    return sectionOrder.filter((id) => allowed.has(id))
  }, [activeTab, collapsed, sectionOrder])

  const openWeight = visibleSectionOrder.reduce(
    (sum, id) => sum + (sectionCollapsed[id] ? 0 : sectionSizes[id]),
    0
  )
  const stackHeight = sectionsStackRef.current?.getBoundingClientRect().height ?? 0
  const resizeScale = !collapsed && stackHeight > 0 && openWeight > 0 ? openWeight / stackHeight : 1

  const layoutFor = (id: RailSectionId): RailSectionLayoutProps => ({
    collapsed: sectionCollapsed[id],
    onToggleCollapse: () => toggleSectionCollapsed(id),
    drag: collapsed ? undefined : sectionDragProps(id),
    style: collapsed
      ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 }
      : sectionCollapsed[id]
        ? { flex: '0 0 auto' }
        : { flexGrow: sectionSizes[id], flexShrink: 1, flexBasis: 0 }
  })

  /** The nearest open section above `index` in the visible order, crossing collapsed headers. */
  const upperOpenSection = (index: number): RailSectionId | undefined => {
    if (collapsed || sectionCollapsed[visibleSectionOrder[index]]) return undefined
    for (let above = index - 1; above >= 0; above--) {
      const candidate = visibleSectionOrder[above]
      if (!sectionCollapsed[candidate]) return candidate
    }
    return undefined
  }

  const renderSection = (id: RailSectionId): React.JSX.Element | null => {
    if (id === 'bots') return <BotsSection key="bots" layout={layoutFor(id)} />
    if (id === 'projects') {
      return (
        <RailSectionBlock
          key="projects"
          id="projects"
          label="Projects"
          actions={
            <AddProjectMenu
              onNewProject={onNewProject}
              onNewGroup={() => setNewGroupModal({})}
              onImportChats={onImportChats}
              buttonClassName={RAIL_SECTION_BUTTON_CLASS}
            />
          }
          {...layoutFor(id)}
        >
          <ProjectList
            projects={projects}
            activeProjectId={activeProjectId}
            groups={groups}
            visibleGroups={visibleGroups}
            activeDragOverGroupId={activeDragOverGroupId}
            activeDragOverGroupIdRef={activeDragOverGroupIdRef}
            setActiveDragOverGroupId={setActiveDragOverGroupId}
            editingGroupId={editingGroupId}
            editGroupName={editGroupName}
            setEditGroupName={setEditGroupName}
            setEditingGroupId={setEditingGroupId}
            renameGroup={renameGroup}
            toggleGroupCollapse={toggleGroupCollapse}
            reorderGroups={reorderGroups}
            reorderProjectInGroup={reorderProjectInGroup}
            moveProjectToGroup={moveProjectToGroup}
            renderGroupContextMenu={renderGroupContextMenu}
            ungroupedActiveProjects={ungroupedActiveProjects}
            editingId={editingId}
            editName={editName}
            projectStatus={projectStatus}
            setEditName={setEditName}
            handleSaveRename={handleSaveRename}
            handleCancelRename={handleCancelRename}
            onRowContextMenu={handleRowContextMenu}
            renderProjectContextMenu={renderProjectContextMenu}
            openNeedsYou={openNeedsYou}
            openProject={openProject}
            onReorderProjects={onReorderProjects}
            archivedProjects={archivedProjects}
            showArchived={showArchived}
            setShowArchived={setShowArchived}
            renderArchivedProjectContextMenu={renderArchivedProjectContextMenu}
            railSections={showProjectGroupHeaders}
            onNewGroup={() => setNewGroupModal({})}
            renderProjectContent={renderProjectContent}
          />
        </RailSectionBlock>
      )
    }
    return <QuickChatsGroup key="quick-chats" layout={layoutFor(id)} />
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: bubble-phase guard only suppresses empty-area default context menus
    <div className="flex min-h-0 w-full flex-1 flex-col" onContextMenu={suppressSidebarContextMenu}>
      <div className={cn('shrink-0', collapsed ? 'px-1.5 pt-2 pb-1' : 'px-2 pt-2 pb-1')}>
        <div
          ref={tabListRef}
          role="tablist"
          aria-label="侧边栏视图"
          aria-orientation={collapsed ? 'vertical' : 'horizontal'}
          data-testid="sidebar-view-tabs"
          onKeyDown={handleTabListKeyDown}
          className={cn(
            'rounded-lg bg-foreground/[0.04] p-0.5 shadow-[inset_0_0_0_0.5px_oklch(var(--border))]',
            collapsed ? 'flex flex-col items-center gap-0.5' : 'grid grid-cols-2 gap-0.5'
          )}
        >
          {SIDEBAR_TABS.map((tab) => {
            const active = activeTab === tab.id
            if (collapsed) {
              const Icon = tab.id === 'bots' ? Bot : FolderKanban
              return (
                <RailTooltip key={tab.id} label={tab.label} ignoreI18n>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    aria-label={tab.label}
                    tabIndex={active ? 0 : -1}
                    data-testid={`sidebar-tab-${tab.id}`}
                    onClick={() => handleTabChange(tab.id)}
                    className={cn(
                      'flex size-7 items-center justify-center rounded-md transition-colors duration-150 ease-out',
                      FOCUS_RING_CLASS,
                      active
                        ? 'bg-card text-foreground shadow-control'
                        : 'text-muted-foreground hover:bg-foreground/[0.03] hover:text-foreground'
                    )}
                  >
                    <Icon size={14} aria-hidden="true" />
                  </button>
                </RailTooltip>
              )
            }
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                data-testid={`sidebar-tab-${tab.id}`}
                data-i18n-ignore="true"
                onClick={() => handleTabChange(tab.id)}
                className={cn(
                  'flex h-7 items-center justify-center rounded-md px-2 text-xs leading-4 transition-colors duration-150 ease-out',
                  FOCUS_RING_CLASS,
                  active
                    ? 'bg-card font-medium text-foreground shadow-control'
                    : 'text-muted-foreground hover:bg-foreground/[0.03] hover:text-foreground'
                )}
              >
                {tab.label}
              </button>
            )
          })}
        </div>
      </div>

      <div
        ref={sectionsStackRef}
        data-testid="rail-sections-stack"
        data-rail-sections-stack
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {visibleSectionOrder.map((id, index) => {
          const upperId = upperOpenSection(index)
          return (
            <Fragment key={id}>
              {upperId ? (
                <RailSectionDivider
                  upperId={upperId}
                  lowerId={id}
                  upperLabel={RAIL_SECTION_LABELS[upperId]}
                  lowerLabel={RAIL_SECTION_LABELS[id]}
                  value={sectionSizes[upperId]}
                  onResize={(delta) => resizeSections(upperId, id, delta, resizeScale)}
                />
              ) : null}
              {renderSection(id)}
            </Fragment>
          )
        })}
      </div>

      {/* SSH Connections - Resizable. Shown only on the Projects tab when expanded. */}
      {!collapsed && activeTab === 'projects' && (
        <div className={cn('flex shrink-0 flex-col', RAIL_BLOCK_FADE_CLASS)}>
          <SSHResizableSection
            onSSHConnect={onSSHConnect}
            onSelectProfile={onSelectSSHProfile}
            activeProfileId={activeSSHProfileId}
          />
        </div>
      )}

      {/* Group Delete Confirmation Dialog */}
      <ConfirmDialog
        isOpen={groupDeleteConfirm !== null}
        title="Delete Group Folder"
        message={
          groupDeleteConfirm?.deleteProjects
            ? `Are you sure you want to delete the group folder "${groupDeleteConfirm.group.name}" and all projects inside it? This action cannot be undone.`
            : `Are you sure you want to delete the group folder "${groupDeleteConfirm?.group.name ?? ''}"? Projects inside this group will be moved to the root folder list.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={handleDeleteGroup}
        onCancel={() => setGroupDeleteConfirm(null)}
      />

      {/* Color Picker Popover */}
      {colorPicker && colorPickerTarget && (
        <ColorPickerPopover
          x={colorPicker.x}
          y={colorPicker.y}
          currentColor={colorPickerTarget.color || 'blue'}
          onSelectColor={handleColorChange}
          onClose={closeColorPicker}
        />
      )}

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        isOpen={deleteTarget !== null}
        title="Delete Project"
        message={`Are you sure you want to delete "${deleteTarget?.name ?? ''}"? This action cannot be undone.`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* New Worktree Modal */}
      <NewWorktreeModal
        isOpen={worktreeProjectId !== null}
        onClose={() => setWorktreeProjectId(null)}
        projectId={worktreeProjectId ?? ''}
      />

      {importChatsDialog}

      {/* New Group Modal */}
      <NewGroupModal
        isOpen={newGroupModal !== null}
        onClose={() => setNewGroupModal(null)}
        onSubmit={handleCreateGroupSubmit}
      />
    </div>
  )
}
