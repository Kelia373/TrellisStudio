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
  builtin: boolean
  isDefault: boolean
  signedIn: boolean | null
  canManage: boolean
  busy: boolean
  onMakeDefault: () => void
  onSignIn: () => void
  onRename: () => void
  onSignOut: () => void
  onRemove: () => void
}

/** Settings → Accounts row menu for one Command Code Account. */
export function CommandCodeAccountActions({
  accountName,
  builtin,
  isDefault,
  signedIn,
  canManage,
  busy,
  onMakeDefault,
  onSignIn,
  onRename,
  onSignOut,
  onRemove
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
        {!isDefault && (
          <DropdownMenuItem disabled={signedIn !== true} onSelect={onMakeDefault}>
            <span className="flex flex-col">
              <span>Make default</span>
              {signedIn !== true && (
                <span className="text-2xs text-muted-foreground">Sign in to it first</span>
              )}
            </span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={onSignIn}>
          {signedIn === false ? 'Sign in' : 'Sign in again'}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
        {signedIn !== false && <DropdownMenuItem onSelect={onSignOut}>Sign out</DropdownMenuItem>}
        {!builtin && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={onRemove}
              className="text-destructive focus:bg-destructive/10 focus:text-destructive"
            >
              Remove
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
