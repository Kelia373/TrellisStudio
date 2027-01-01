import type { ShellInfo } from '@shared/types/ipc.types'
import { Fragment, useEffect, useMemo } from 'react'
import { ConnectionStatusIndicator } from '@/components/ConnectionStatusIndicator'
import {
  Chat,
  Folder2,
  GitBranch,
  Github,
  Globe,
  Home,
  Note,
  Settings,
  type TermulIcon
} from '@/components/icons'
import { useActiveNotesChat } from '@/components/notes/note-sources'
import { RemoteAccessPopover } from '@/components/RemoteAccessPopover'
import { ServerQrPopover } from '@/components/ServerQrPopover'
import { toolStripButtonId } from '@/components/shell/column-tab-focus'
import { logShellEvent } from '@/components/shell/shell-log'
import { suppressSidebarContextMenu } from '@/components/shell/sidebar-context-menu-guard'
import { useTopRowPlatform } from '@/components/shell/top-row-context'
import { useShortcutLabel } from '@/components/shell/use-shortcut-label'
import { CountBadge, NeutralCountBadge } from '@/components/ui/count-badge'
import { needsYouCount } from '@/lib/bot-items-api'
import { resetBotSettingsPanelToRoot, resolveBotSettingsPanelView } from '@/lib/bot-settings-panel'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useWorkspaceContext } from '@/lib/workspace-context-store'
import { parseWorkspaceTarget, resolveWorkspaceCapabilities } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotSettingsDraftStore } from '@/stores/bot-settings-draft-store'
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

/** Every view in strip order; each workspace's capability list selects its own subset. */
const STRIP_VIEWS: Record<ShellLastColumnTab, StripView> = {
  explorer: { id: 'explorer', label: 'Explorer', Icon: Folder2 },
  notes: { id: 'notes', label: 'Notes', Icon: Note },
  changes: { id: 'changes', label: 'Changes', Icon: GitBranch },
  github: { id: 'github', label: 'GitHub', Icon: Github },
  home: { id: 'home', label: 'Items', Icon: Home },
  chats: { id: 'chats', label: 'Chats', Icon: Chat },
  settings: { id: 'settings', label: 'Settings', Icon: Settings }
}

const BOT_SECTION_START: ShellLastColumnTab = 'home'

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
 * The shell's right edge strip (Paper "Tool strip"). Single unified navigation
 * for all right-panel views across project, Bot and group workspaces. Top:
 * workspace views (Explorer, Notes, Changes, GitHub) and, for Bot/group
 * workspaces, a crisp hairline divider followed by Bot views (Items, Chats,
 * Settings) with live status badges. Connectors and tools live inside Bot
 * Settings, not as a separate strip shortcut. Bottom: new Terminal, Browser tab
 * and Remote access / server QR.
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
  const botSlug = target.kind === 'bot' ? target.slug : null
  const groupId = target.kind === 'group' ? target.groupId : null
  const capabilities = resolveWorkspaceCapabilities(target, { project: activeProject })
  const context = useWorkspaceContext(target, activeProject ?? null)
  const changesAvailable =
    context.state === 'resolved' && context.canViewChanges && Boolean(context.directory)
  const nonGitProject =
    context.project?.isGitRepo === false ||
    (target.kind === 'project' && activeProject?.isGitRepo === false)
  const views = capabilities.sideViews
    .map((id) => STRIP_VIEWS[id])
    .filter((view): view is StripView => {
      if (!view) return false
      // A non-Git working copy has no Changes entry; Bot/group Changes only
      // exists while an associated Git project/worktree resolves.
      if (
        view.id === 'changes' &&
        (nonGitProject || (target.kind !== 'project' && !changesAvailable))
      )
        return false
      return true
    })
  const panelVisible = useFileExplorerVisible(projectId)
  const rawSelected = useColumnTab(projectId)
  const selected = rawSelected === 'changes' && !changesAvailable ? 'explorer' : rawSelected
  const changesCwd = changesAvailable ? (context.directory ?? '') : ''
  const changedCount = useGitStatusStore(selectChangedFileCount(changesCwd))
  const terminalShortcut = useShortcutLabel('worktreeOpenTerminal')
  const browserShortcut = useShortcutLabel('newBrowserTab')
  const notesCount = useThreadNotes(useActiveNotesChat(projectId)).length
  const botItems = useBotItemsStore((state) => (botSlug ? state.itemsBySlug[botSlug] : undefined))
  const groupItems = useBotGroupsStore((state) =>
    groupId ? state.homesByGroup[groupId]?.items : undefined
  )
  const draftScope = useBotSettingsDraftStore((state) =>
    botSlug ? state.scopes[projectId] : undefined
  )
  const pendingAttention = useMemo(() => {
    if (botSlug) return needsYouCount(botItems)
    if (groupId) return needsYouCount(groupItems)
    return 0
  }, [botSlug, botItems, groupId, groupItems])
  const hasUnsavedSettings = Boolean(
    botSlug &&
      draftScope &&
      draftScope.botSlug === botSlug &&
      (draftScope.hasManifestChanges ||
        draftScope.soulDirty ||
        draftScope.userDirty ||
        draftScope.memoryDirty ||
        draftScope.topicDirty ||
        draftScope.skillDirty)
  )

  // The Changes count needs a resolved Git working copy tracked even while
  // the panel is hidden. Non-Git workspaces never trigger a status refresh.
  const trackedPath = sshOpen || !changesAvailable ? '' : changesCwd
  useEffect(() => {
    if (trackedPath) void useGitStatusStore.getState().refreshWorkingCopy(trackedPath)
  }, [trackedPath])

  const hasRoot = Boolean(capabilities.cwd)
  // In SSH mode only Explorer works: it shows the remote file browser.
  const viewEnabled = (view: ShellLastColumnTab): boolean => {
    if (sshOpen) return view === 'explorer'
    if (!capabilities.sideViews.includes(view)) return false
    if (view === 'home' || view === 'settings') return true
    if (view === 'explorer') return hasRoot || target.kind === 'group'
    if (view === 'changes') return changesAvailable
    return hasRoot
  }
  const viewOpen = (view: ShellLastColumnTab): boolean =>
    panelVisible && (sshOpen ? view === 'explorer' : selected === view)

  const handleView = (view: ShellLastColumnTab): void => {
    const open = viewOpen(view)
    // A visible Settings subpage returns to the level-1 root instead of closing.
    const settingsSubpageOpen =
      view === 'settings' && open && resolveBotSettingsPanelView(projectId) !== 'root'
    const hide = open && !settingsSubpageOpen
    const layout = useShellLayoutStore.getState()
    if (!hide && !sshOpen) layout.setLastColumnTab(projectId, view)
    if (view === 'settings' && !hide) resetBotSettingsPanelToRoot(projectId)
    if (hide || !panelVisible) {
      layout.setSidePanelVisible(!hide, projectId || undefined)
    }
    logShellEvent(`right panel ${hide ? 'hidden' : `shows ${view}`} via strip`)
  }

  const tabsEnabled = capabilities.canOpenTerminal && !sshOpen
  const browserEnabled = capabilities.canOpenBrowser && !sshOpen

  return (
    <ToolStrip
      aria-label="Tools"
      data-testid="tool-strip"
      onContextMenu={suppressSidebarContextMenu}
      data-tauri-drag-region={dragRegion}
      // Windows/Linux: the strip starts below the window controls (44px row).
      className={platform.windowControls ? 'pt-[50px]' : undefined}
    >
      {/* A quick chat has no project: no project views. New terminal and
          New browser tab stay; they close the quick chat first. */}
      {!quickChatOpen && (
        <ToolStrip.Group>
          {views.map(({ id, label, Icon }, index) => {
            const open = viewOpen(id)
            const showDivider = index > 0 && id === BOT_SECTION_START
            return (
              <Fragment key={id}>
                {showDivider ? (
                  <div aria-hidden="true" className="my-1 h-[0.5px] w-4 self-center bg-border" />
                ) : null}
                <ToolStrip.Button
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
                    ) : id === 'home' && pendingAttention > 0 && !sshOpen ? (
                      <CountBadge
                        count={pendingAttention}
                        max={99}
                        data-testid="tool-strip-needs-you-badge"
                        className="absolute -top-[3px] -right-1 h-4 min-w-4 text-4xs"
                      />
                    ) : id === 'settings' && hasUnsavedSettings && !sshOpen ? (
                      <span
                        data-testid="tool-strip-settings-dirty-dot"
                        aria-hidden="true"
                        className="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
                      />
                    ) : undefined
                  }
                />
              </Fragment>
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
