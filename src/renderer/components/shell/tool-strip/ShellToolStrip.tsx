import type { ShellInfo } from '@shared/types/ipc.types'
import { useEffect } from 'react'
import { ConnectionStatusIndicator } from '@/components/ConnectionStatusIndicator'
import {
  Chat,
  Folder2,
  GitBranch,
  Github,
  Globe,
  Home,
  Note,
  Plug,
  type TermulIcon
} from '@/components/icons'
import { useActiveNotesChat } from '@/components/notes/note-sources'
import { RemoteAccessPopover } from '@/components/RemoteAccessPopover'
import { ServerQrPopover } from '@/components/ServerQrPopover'
import { toolStripButtonId } from '@/components/shell/column-tab-focus'
import { logShellEvent } from '@/components/shell/shell-log'
import { useTopRowPlatform } from '@/components/shell/top-row-context'
import { useColumnWorkingCopy } from '@/components/shell/use-column-working-copy'
import { useShortcutLabel } from '@/components/shell/use-shortcut-label'
import { CountBadge, NeutralCountBadge } from '@/components/ui/count-badge'
import { useUpdatePanelVisibility } from '@/hooks/use-app-settings'
import { isTauriContext } from '@/lib/tauri-runtime'
import { parseWorkspaceTarget, resolveWorkspaceCapabilities } from '@/lib/workspace-target'
import { useFileExplorerVisible } from '@/stores/file-explorer-store'
import { selectChangedFileCount, useGitStatusStore } from '@/stores/git-status-store'
import { useQuickChatOpen } from '@/stores/quick-chat-store'
import {
  type ShellLastColumnTab,
  useColumnTab,
  useShellLayoutStore
} from '@/stores/shell-layout-store'
import { useThreadNotes } from '@/stores/thread-notes-store'
import type { Project } from '@/types/project'
import { TerminalStripButton } from './TerminalStripButton'
import { ToolStrip } from './ToolStrip'

interface StripView {
  id: ShellLastColumnTab
  label: string
  Icon: TermulIcon
}

/** Project view, in strip order: files, notes, Git, GitHub. */
const PROJECT_VIEWS: ReadonlyArray<StripView> = [
  { id: 'explorer', label: 'Explorer', Icon: Folder2 },
  { id: 'notes', label: 'Notes', Icon: Note },
  { id: 'changes', label: 'Changes', Icon: GitBranch },
  { id: 'github', label: 'GitHub', Icon: Github }
]

/** Bot view: files (the bot folder), notes, Home, Connectors, Chats — no Git/GitHub. */
const BOT_VIEWS: ReadonlyArray<StripView> = [
  { id: 'explorer', label: 'Explorer', Icon: Folder2 },
  { id: 'notes', label: 'Notes', Icon: Note },
  { id: 'home', label: 'Home', Icon: Home },
  { id: 'connectors', label: 'Connectors', Icon: Plug },
  { id: 'chats', label: 'Chats', Icon: Chat }
]

interface ShellToolStripProps {
  activeProject: Project | undefined
  /** The SSH workspace is open: Explorer toggles the remote file browser, the git views are off. */
  sshOpen: boolean
  /** Opens a new terminal tab in the active pane: the default shell, or `shell`. */
  onNewTerminal: (shell?: ShellInfo) => void
  /** Opens a new browser tab in the active pane. */
  onNewBrowserTab: () => void
}

/**
 * The shell's right edge strip (Paper "Tool strip"). Top: Explorer, Changes
 * (with the changed-file count), GitHub and Notes (with the shown chat's
 * note count, neutral: notes are not work waiting on the user), each showing the right panel on
 * that view, or hiding it when that view is already open; the open view is
 * raised. Bottom: a new Terminal tab (right-click: pick the shell) and a new
 * Browser tab on every click, and Remote access (desktop only; the web
 * client shows its connection lamp there instead).
 */
export function ShellToolStrip({
  activeProject,
  sshOpen,
  onNewTerminal,
  onNewBrowserTab
}: ShellToolStripProps): React.JSX.Element {
  const desktop = isTauriContext()
  const quickChatOpen = useQuickChatOpen()
  const platform = useTopRowPlatform()
  const dragRegion = platform.dragRegions ? true : undefined
  const projectId = activeProject?.id ?? ''
  const target = parseWorkspaceTarget(projectId)
  const capabilities = resolveWorkspaceCapabilities(target, { project: activeProject })
  const views = (capabilities.persistEditorState ? PROJECT_VIEWS : BOT_VIEWS).filter((view) =>
    capabilities.sideViews.includes(view.id)
  )
  const panelVisible = useFileExplorerVisible()
  const updatePanelVisibility = useUpdatePanelVisibility()
  const selected = useColumnTab(projectId)
  const { cwd } = useColumnWorkingCopy(activeProject)
  const changedCount = useGitStatusStore(
    selectChangedFileCount(capabilities.persistEditorState ? cwd : '')
  )
  const terminalShortcut = useShortcutLabel('worktreeOpenTerminal')
  const browserShortcut = useShortcutLabel('newBrowserTab')
  const notesCount = useThreadNotes(useActiveNotesChat(projectId)).length

  // The Changes count needs the working copy tracked even while the panel is hidden.
  const trackedPath =
    !capabilities.persistEditorState || activeProject?.isGitRepo === false || sshOpen ? '' : cwd
  useEffect(() => {
    if (trackedPath) void useGitStatusStore.getState().refreshWorkingCopy(trackedPath)
  }, [trackedPath])

  const hasRoot = Boolean(capabilities.cwd)
  // In SSH mode only Explorer works: it shows the remote file browser.
  const viewEnabled = (view: ShellLastColumnTab): boolean =>
    sshOpen
      ? view === 'explorer'
      : (view === 'home' || hasRoot) && capabilities.sideViews.includes(view)
  const viewOpen = (view: ShellLastColumnTab): boolean =>
    panelVisible && (sshOpen ? view === 'explorer' : selected === view)

  const handleView = (view: ShellLastColumnTab): void => {
    const hide = viewOpen(view)
    if (!hide && !sshOpen) useShellLayoutStore.getState().setLastColumnTab(projectId, view)
    if (hide || !panelVisible) {
      void updatePanelVisibility('fileExplorerVisible', !hide).catch((error: unknown) => {
        logShellEvent(
          `right panel toggle failed: ${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
      })
    }
    logShellEvent(`right panel ${hide ? 'hidden' : `shows ${view}`} via strip`)
  }

  const tabsEnabled = capabilities.canOpenTerminal && !sshOpen
  const browserEnabled = capabilities.canOpenBrowser && !sshOpen

  return (
    <ToolStrip
      aria-label="Tools"
      data-testid="tool-strip"
      data-tauri-drag-region={dragRegion}
      // Windows/Linux: the strip starts below the window controls (44px row).
      className={platform.windowControls ? 'pt-[50px]' : undefined}
    >
      {/* A quick chat has no project: no project views. New terminal and
          New browser tab stay; they close the quick chat first. */}
      {!quickChatOpen && (
        <ToolStrip.Group>
          {views.map(({ id, label, Icon }) => {
            const open = viewOpen(id)
            return (
              <ToolStrip.Button
                key={id}
                id={toolStripButtonId(id)}
                label={label}
                active={open}
                aria-pressed={open}
                disabled={!viewEnabled(id)}
                onClick={() => handleView(id)}
                icon={<Icon size={14} aria-hidden />}
                badge={
                  id === 'changes' && changedCount > 0 && !sshOpen ? (
                    <CountBadge
                      count={changedCount}
                      max={99}
                      data-testid="tool-strip-changes-badge"
                      className="absolute -top-[3px] -right-1 h-4 min-w-4 text-4xs"
                    />
                  ) : id === 'notes' && notesCount > 0 && !sshOpen ? (
                    <NeutralCountBadge
                      count={notesCount}
                      max={99}
                      data-testid="tool-strip-notes-badge"
                      className="absolute -top-[3px] -right-1 h-4 min-w-4 text-4xs"
                    />
                  ) : undefined
                }
              />
            )
          })}
        </ToolStrip.Group>
      )}
      <ToolStrip.Spacer data-tauri-drag-region={dragRegion} />
      <ToolStrip.Group className="pb-2">
        <TerminalStripButton
          projectShell={activeProject?.defaultShell}
          shortcut={terminalShortcut}
          disabled={!tabsEnabled}
          onNewTerminal={onNewTerminal}
        />
        {/* Browser tabs are native webviews: desktop only. */}
        {desktop && (
          <ToolStrip.Button
            label="New browser tab"
            shortcut={browserShortcut}
            disabled={!browserEnabled}
            onClick={() => {
              logShellEvent('strip opens a browser tab')
              onNewBrowserTab()
            }}
            icon={<Globe size={14} aria-hidden />}
          />
        )}
        {/* The shared-live host is desktop only; a web client shows the
            standalone server QR popover (when applicable) and its connection
            health in that slot. */}
        {desktop ? (
          <RemoteAccessPopover />
        ) : (
          <>
            <ServerQrPopover />
            <div className="flex size-8 items-center justify-center">
              <ConnectionStatusIndicator />
            </div>
          </>
        )}
      </ToolStrip.Group>
    </ToolStrip>
  )
}
