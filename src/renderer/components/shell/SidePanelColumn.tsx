import { lazy, Suspense } from 'react'
import { BotChatsPanel } from '@/components/bots/BotChatsPanel'
import { BotConnectorsPanel } from '@/components/bots/BotConnectorsPanel'
import { BotHomePanel } from '@/components/bots/BotHomePanel'
import { ShellSkeleton } from '@/layouts/workspace-layout/ShellSkeleton'
import { parseWorkspaceTarget, resolveWorkspaceCapabilities } from '@/lib/workspace-target'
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
  const projectId = activeProject.id
  const target = parseWorkspaceTarget(projectId)
  const botSlug = target.kind === 'bot' ? target.slug : null
  const capabilities = resolveWorkspaceCapabilities(target, { project: activeProject })
  const { cwd } = useColumnWorkingCopy(activeProject)
  // A view that does not exist in this workspace (Git/GitHub in a bot, or a
  // bot-only view in a project) resolves to Explorer instead of a blank panel.
  const selected = useColumnTab(projectId)

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-view={selected}>
      {selected === 'explorer' && (
        <Suspense fallback={<ShellSkeleton />}>
          <FileExplorer />
        </Suspense>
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
      {selected === 'connectors' && botSlug && capabilities.sideViews.includes('connectors') && (
        <BotConnectorsPanel botSlug={botSlug} />
      )}
      {selected === 'chats' && botSlug && capabilities.sideViews.includes('chats') && (
        <BotChatsPanel botSlug={botSlug} />
      )}
    </div>
  )
}
