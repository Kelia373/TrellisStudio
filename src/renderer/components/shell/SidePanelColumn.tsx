import { lazy, Suspense, startTransition, useEffect, useMemo, useState } from 'react'
import { BotChatsPanel } from '@/components/bots/BotChatsPanel'
import { BotConnectorsPanel } from '@/components/bots/BotConnectorsPanel'
import { BotHomePanel } from '@/components/bots/BotHomePanel'
import { GroupHomePanel } from '@/components/bots/GroupHomePanel'
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import { ShellSkeleton } from '@/layouts/workspace-layout/ShellSkeleton'
import { cn } from '@/lib/utils'
import { parseWorkspaceTarget, resolveWorkspaceCapabilities } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useProjects } from '@/stores/project-store'
import { useColumnTab } from '@/stores/shell-layout-store'
import type { Project } from '@/types/project'
import { ChangesPanel } from './ChangesPanel'
import { SidePanelHeader } from './SidePanelHeader'
import { useColumnWorkingCopy } from './use-column-working-copy'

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

/**
 * Body of the right panel for a project: the view the tool strip picked
 * (Explorer, Changes, GitHub or Notes, remembered per project, Explorer by default)
 * under its Paper panel header. The Explorer and Changes views draw that
 * header themselves (`ExplorerHeader`, `ChangesPanel`), because their actions
 * need the view's state, and so does Notes (`NotesPanel`). Mounted through `ExplorerColumn`'s `sidePanel` slot,
 * never in SSH mode.
 */
export function SidePanelColumn({ activeProject }: SidePanelColumnProps): React.JSX.Element {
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
  const { cwd } = useColumnWorkingCopy(panelProject)
  // A view that does not exist in this workspace (Git/GitHub in a bot, or a
  // bot-only view in a project) resolves to Explorer instead of a blank panel.
  const selected = useColumnTab(projectId)
  const mountedGroupProjects = useMemo(() => {
    if (!group) return []
    return group.projectIds
      .map((id) => projects.find((project) => project.id === id))
      .filter((project): project is Project => Boolean(project))
  }, [group, projects])
  const activeGroupRepoId =
    group && selectedGroupProjectId && group.projectIds.includes(selectedGroupProjectId)
      ? selectedGroupProjectId
      : (group?.projectIds[0] ?? '')

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-view={selected}>
      {selected === 'explorer' && (
        <div className="flex h-full min-h-0 w-full flex-col">
          {group ? (
            <div
              data-testid="group-project-switcher"
              className="flex shrink-0 items-center gap-2 border-b-[0.5px] border-border px-3 py-1.5"
            >
              <span className="shrink-0 text-2xs text-muted-foreground">Mounted repo</span>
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
                  mountedGroupProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))
                )}
              </select>
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            <Suspense fallback={<ShellSkeleton />}>
              <FileExplorer />
            </Suspense>
          </div>
        </div>
      )}
      {selected === 'changes' && capabilities.sideViews.includes('changes') && (
        <ChangesPanel cwd={cwd} isVisible />
      )}
      {selected === 'github' && capabilities.sideViews.includes('github') && (
        <>
          <SidePanelHeader title="GitHub" />
          <Suspense fallback={<ShellSkeleton />}>
            <GithubPanel projectId={projectId} cwd={cwd} />
          </Suspense>
        </>
      )}
      {selected === 'notes' && (
        <Suspense fallback={<ShellSkeleton />}>
          <NotesPanel projectId={projectId} />
        </Suspense>
      )}
      {selected === 'home' && botSlug && capabilities.sideViews.includes('home') && (
        <BotHomePanel botSlug={botSlug} />
      )}
      {selected === 'home' && groupId && capabilities.sideViews.includes('home') && (
        <GroupHomePanel groupId={groupId} />
      )}
      {selected === 'connectors' && botSlug && capabilities.sideViews.includes('connectors') && (
        <BotConnectorsPanel botSlug={botSlug} />
      )}
      {selected === 'chats' && botSlug && capabilities.sideViews.includes('chats') && (
        <BotChatsPanel botSlug={botSlug} />
      )}
    </div>
  )
}
