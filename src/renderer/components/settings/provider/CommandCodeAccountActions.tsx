import { MoreHorizontal } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'

interface CommandCodeAccountActionsProps {
  accountName: string
  canManage: boolean
  busy: boolean
  onRename: () => void
  onSignOut: () => void
}

/** Settings → Accounts row menu for the one Command Code login. */
export function CommandCodeAccountActions({
  accountName,
  canManage,
  busy,
  onRename,
  onSignOut
}: CommandCodeAccountActionsProps): React.JSX.Element {
  if (!canManage) return <span aria-hidden="true" className="size-7" />
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={`Actions for ${accountName}`}
          disabled={busy}
          className="text-muted-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground"
        >
          <MoreHorizontal size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={onSignOut}
          className="text-destructive focus:bg-destructive/10 focus:text-destructive"
        >
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
