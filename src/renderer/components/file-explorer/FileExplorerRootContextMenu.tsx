import { FolderOpen } from '@/components/icons'
import { ContextMenuContent, ContextMenuItem } from '@/components/ui/context-menu'

interface FileExplorerRootContextMenuProps {
  /** Live resolved file root for the workspace, or null when the context is invalid. */
  rootPath: string | null
  onOpenInFileExplorer: (rootPath: string) => void
}

/**
 * Right-click menu for the File Explorer title and blank area. Unlike the
 * node menu it is deliberately one action: open the current root directory
 * inside the system file manager (never fall back to another project when the
 * workspace context is invalid).
 */
export function FileExplorerRootContextMenuContent({
  rootPath,
  onOpenInFileExplorer
}: FileExplorerRootContextMenuProps): React.JSX.Element {
  return (
    <ContextMenuContent className="w-56" data-testid="file-explorer-root-menu">
      <ContextMenuItem
        disabled={!rootPath}
        onSelect={() => {
          if (rootPath) onOpenInFileExplorer(rootPath)
        }}
      >
        <FolderOpen className="h-3.5 w-3.5" /> Open in file explorer
      </ContextMenuItem>
    </ContextMenuContent>
  )
}
