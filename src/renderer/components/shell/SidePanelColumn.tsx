import { lazy, Suspense, startTransition, useEffect, useMemo, useState } from 'react'
import { BotChatsPanel } from '@/components/bots/BotChatsPanel'
import { BotHomePanel } from '@/components/bots/BotHomePanel'
import { BotSettingsPanel } from '@/components/bots/BotSettingsPanel'
import { GroupHomePanel } from '@/components/bots/GroupHomePanel'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import { ShellSkeleton } from '@/layouts/workspace-layout/ShellSkeleton'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget, resolveWorkspaceCapabilities } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useProjects } from '@/stores/project-store'
import { useColumnTab } from '@/stores/shell-layout-store'
import type { Project } from '@/types/project'
import { ChangesPanel } from './ChangesPanel'
import { SidePanelHeader } from './SidePanelHeader'
import { suppressSidebarContextMenu } from './sidebar-context-menu-guard'

const FileExplorer = lazy(() =>
  import('@/components/file-explorer/FileExplorer').then((m) => ({ default: m.FileExplorer }))
)

const NotesPanel = lazy(() =>
  import('@/components/notes/NotesPanel').then((m) => ({ default: m.NotesPanel }))
)

const GithubPanel = lazy(() =>
  import('@/components/github/GithubPanel').then((m) => ({ default: m.GithubPanel }))
)

interface SidePanelColumnProps {
  activeProject: Project
}

function contextEmptyMessage(
  targetKind: 'project' | 'bot' | 'group',
  state: string,
  reason: string | null
): string {
  if (targetKind === 'group') {
    if (reason === 'no-selected-group-project')
      return 'Select a mounted project to browse its files.'
    return 'This group has no valid mounted project selected.'
  }
  if (targetKind === 'bot') {
    if (state === 'unresolved' || reason === 'unresolved-worktree') {
      return 'The associated worktree is no longer available.'
    }
    return 'No associated project is available for this session.'
  }
  return 'No project is available for this workspace.'
}

/**
 * Body of the right panel for a project / Bot / group workspace (#106): the
 * resolved workspace context supplies the actual directory and branch for
 * Explorer, Changes and GitHub. A Bot's active session associates a project
 * only when owned by that Bot; a group only uses its explicitly selected
 * mounted project. Invalid/ambiguous contexts show a clear fallback-free state
 * instead of another project's files or Git.
 */
export function SidePanelColumn({ activeProject }: SidePanelColumnProps): React.JSX.Element {
  const t = useT()
  // The right panel is off the first screen: commit workspace switches on the
  // urgent main-canvas path first and let this panel's state update in a
  // transition, so switching projects / bots / groups stays responsive.
  const [panelProject, setPanelProject] = useState(activeProject)
  useEffect(() => {
    if (panelProject === activeProject) return
    startTransition(() => setPanelProject(activeProject))
  }, [activeProject, panelProject])
  const projectId = panelProject.id
  const target = parseWorkspaceTarget(projectId)
  const botSlug = target.kind === 'bot' ? target.slug : null
  const groupId = target.kind === 'group' ? target.groupId : null
  const group = useBotGroupsStore((state) =>
    groupId
      ? (state.groups.find((item) => item.id === groupId) ?? state.homesByGroup[groupId]?.group)
      : undefined
  )
  const selectedGroupProjectId = useBotGroupsStore((state) =>
    groupId ? state.selectedProjectByGroup[groupId] : undefined
  )
  const selectGroupProject = useBotGroupsStore((state) => state.selectGroupProject)
  const projects = useProjects()
  const capabilities = resolveWorkspaceCapabilities(target, {
    project: panelProject,
    group
  })
  const context = useWorkspaceContext(target, panelProject)
  // A view that does not exist in this workspace (Git/GitHub in a bot, or a
  // view without an associated project) resolves to Explorer instead of a
  // blank panel.
  const selected = useColumnTab(projectId)
  const showChanges =
    capabilities.sideViews.includes('changes') &&
    context.canViewChanges &&
    context.state === 'resolved' &&
    Boolean(context.directory)
  const resolvedSelected =
    selected === 'changes' && !showChanges
      ? 'explorer'
      : !capabilities.sideViews.includes(selected)
        ? 'explorer'
        : selected
  const effectiveSelected = resolvedSelected
  const mountedGroupProjects = useMemo(() => {
    if (!group) return []
    return group.projectIds
      .map((id) => projects.find((project) => project.id === id))
      .filter((project): project is Project => Boolean(project))
  }, [group, projects])
  const activeGroupRepoId =
    group &&
    selectedGroupProjectId &&
    group.projectIds.includes(selectedGroupProjectId) &&
    mountedGroupProjects.some((project) => project.id === selectedGroupProjectId)
      ? selectedGroupProjectId
      : ''
  const showContextEmpty =
    target.kind !== 'project' &&
    effectiveSelected === 'explorer' &&
    (context.state === 'none' ||
      context.state === 'invalid' ||
      context.state === 'ambiguous' ||
      context.state === 'unresolved')
  const groupRepoSwitcher = group ? (
    <div
      data-testid="group-project-switcher"
      className={cn(
        'flex shrink-0 items-center gap-2 border-border bg-background px-3 py-1.5',
        showContextEmpty ? 'border-b-[0.5px]' : 'border-t-[0.5px]'
      )}
    >
      <span className="shrink-0 whitespace-nowrap text-2xs text-muted-foreground">
        Mounted repo
      </span>
      <select
        aria-label="Mounted project repository"
        value={activeGroupRepoId}
        onChange={(event) => selectGroupProject(group.id, event.target.value)}
        disabled={mountedGroupProjects.length === 0}
        className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2')}
      >
        {mountedGroupProjects.length === 0 ? (
          <option value="">No mounted projects</option>
        ) : (
          <>
            {activeGroupRepoId === '' ? (
              <option value="" disabled>
                Select a mounted project
              </option>
            ) : null}
            {mountedGroupProjects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </>
        )}
      </select>
    </div>
  ) : null

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: bubble-phase guard only suppresses empty-area default context menus
    <div
      className="flex h-full min-h-0 w-full min-w-0 flex-col"
      data-view={effectiveSelected}
      onContextMenu={suppressSidebarContextMenu}
    >
      {context.worktreeFallback ? (
        <div
          role="status"
          data-testid="worktree-fallback-notice"
          className="flex shrink-0 items-center gap-1.5 border-b-[0.5px] border-border bg-background px-3 py-1.5 text-2xs text-muted-foreground"
        >
          {t('Worktree removed · showing main project')}
        </div>
      ) : null}
      {effectiveSelected === 'explorer' && (
        <div className="flex h-full min-h-0 w-full flex-col">
          {showContextEmpty ? (
            <>
              <SidePanelHeader title="Explorer" />
              {groupRepoSwitcher}
              <div
                data-testid="workspace-context-empty"
                className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 py-10 text-center"
              >
                <p className="text-xs font-medium text-foreground">No associated project</p>
                <p className="text-2xs text-muted-foreground">
                  {contextEmptyMessage(target.kind, context.state, context.reason)}
                </p>
              </div>
            </>
          ) : (
            <>
              <div className="min-h-0 flex-1">
                <Suspense fallback={<ShellSkeleton />}>
                  <FileExplorer />
                </Suspense>
              </div>
              {groupRepoSwitcher}
            </>
          )}
        </div>
      )}
      {effectiveSelected === 'changes' && showChanges && (
        <ChangesPanel cwd={context.directory as string} contextBranch={context.branch} isVisible />
      )}
      {effectiveSelected === 'github' && capabilities.sideViews.includes('github') && (
        <>
          <SidePanelHeader title="GitHub" />
          <Suspense fallback={<ShellSkeleton />}>
            <GithubPanel
              projectId={context.projectId ?? (target.kind === 'project' ? target.projectId : '')}
              cwd={context.state === 'resolved' ? (context.directory ?? '') : ''}
            />
          </Suspense>
        </>
      )}
      {effectiveSelected === 'notes' && (
        <Suspense fallback={<ShellSkeleton />}>
          <NotesPanel projectId={projectId} />
        </Suspense>
      )}
      {effectiveSelected === 'home' && botSlug && capabilities.sideViews.includes('home') && (
        <BotHomePanel botSlug={botSlug} />
      )}
      {effectiveSelected === 'home' && groupId && capabilities.sideViews.includes('home') && (
        <GroupHomePanel key={groupId} groupId={groupId} />
      )}
      {effectiveSelected === 'chats' && botSlug && capabilities.sideViews.includes('chats') && (
        <BotChatsPanel botSlug={botSlug} />
      )}
      {effectiveSelected === 'settings' &&
        botSlug &&
        capabilities.sideViews.includes('settings') && (
          <BotSettingsPanel workspaceId={projectId} botSlug={botSlug} />
        )}
    </div>
  )
}
