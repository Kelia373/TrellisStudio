import { ChevronsDownUp, FilePlus, FolderPlus, MoreHorizontal, RefreshCw } from '@/components/icons'
import { SidePanelHeader } from '@/components/shell/SidePanelHeader'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { FOCUS_RING_CLASS, PANEL_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import type { ExplorerBrowseMode } from '@/lib/workspace-context'

const ICON_BUTTON_CLASS = `${PANEL_ICON_BUTTON_CLASS} disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground`

const SCOPE_BUTTON_CLASS = cn(
  'flex-1 rounded-md px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground',
  FOCUS_RING_CLASS
)

interface ExplorerHeaderProps {
  /** No project, or the root failed to load. */
  actionsDisabled: boolean
  onNewFile: () => void
  onNewFolder: () => void
  onCollapseAll: () => void
  onRefresh: () => void
  /** Bot workspaces with an associated job directory can switch the browse root. */
  scopeSwitch?: {
    mode: ExplorerBrowseMode
    onSelect: (mode: ExplorerBrowseMode) => void
  } | null
}

/**
 * Explorer view of the right panel: the panel header (Paper "Panel header")
 * with New file, New folder, Collapse all and a More menu with Refresh,
 * then Close. Bot workspaces with a job directory also get a slim top row
 * switching the Explorer between that directory and the Bot's own folder.
 */
export function ExplorerHeader({
  actionsDisabled,
  onNewFile,
  onNewFolder,
  onCollapseAll,
  onRefresh,
  scopeSwitch = null
}: ExplorerHeaderProps): React.JSX.Element {
  return (
    <>
      <SidePanelHeader title="Explorer">
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={onNewFile}
            disabled={actionsDisabled}
            className={ICON_BUTTON_CLASS}
            title="New File"
            aria-label="New File"
          >
            <FilePlus size={14} />
          </button>
          <button
            type="button"
            onClick={onNewFolder}
            disabled={actionsDisabled}
            className={ICON_BUTTON_CLASS}
            title="New Folder"
            aria-label="New Folder"
          >
            <FolderPlus size={14} />
          </button>
          <button
            type="button"
            onClick={onCollapseAll}
            disabled={actionsDisabled}
            className={ICON_BUTTON_CLASS}
            title="Collapse All"
            aria-label="Collapse All"
          >
            <ChevronsDownUp size={14} />
          </button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={actionsDisabled}
                className={ICON_BUTTON_CLASS}
                title="More actions"
                aria-label="More explorer actions"
              >
                <MoreHorizontal size={14} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={onRefresh} disabled={actionsDisabled}>
                <RefreshCw className="h-3.5 w-3.5" /> Refresh
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </SidePanelHeader>
      {scopeSwitch ? (
        <div
          data-testid="explorer-scope-switch"
          role="group"
          aria-label="Explorer root"
          className="flex shrink-0 items-center gap-1 border-b-[0.5px] border-border bg-background px-2 py-1"
        >
          <button
            type="button"
            aria-pressed={scopeSwitch.mode === 'workspace'}
            title="Browse the current job directory"
            onClick={() => scopeSwitch.onSelect('workspace')}
            className={cn(
              SCOPE_BUTTON_CLASS,
              scopeSwitch.mode === 'workspace' && 'bg-foreground/[0.06] text-foreground'
            )}
          >
            Workspace
          </button>
          <button
            type="button"
            aria-pressed={scopeSwitch.mode === 'bot'}
            title="Browse the Bot files"
            onClick={() => scopeSwitch.onSelect('bot')}
            className={cn(
              SCOPE_BUTTON_CLASS,
              scopeSwitch.mode === 'bot' && 'bg-foreground/[0.06] text-foreground'
            )}
          >
            Bot files
          </button>
        </div>
      ) : null}
    </>
  )
}
