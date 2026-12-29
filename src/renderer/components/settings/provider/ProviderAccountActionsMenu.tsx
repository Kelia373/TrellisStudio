import { MoreHorizontal } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'

/** A secondary provider-specific action in the account menu (e.g. API-key sign-in). */
export interface ProviderAccountMenuExtraItem {
  key: string
  label: string
  onSelect: () => void
}

export interface ProviderAccountActionsMenuProps {
  accountName: string
  /** Built-in accounts may only support a provider-specific clear/reset. */
  builtin?: boolean
  /** False when the host refuses to remove this account at all. */
  allowRemove?: boolean
  isDefault: boolean
  signedOut: boolean
  ready: boolean
  canManage: boolean
  busy: boolean
  /**
   * True when the row already shows the primary "Sign in" button as `side`.
   * A signed-out account must not repeat that same action inside the ⋯ menu.
   */
  primarySignInVisible?: boolean
  onSignIn: () => void
  onMakeDefault: () => void
  onRename: () => void
  /** Clear/Remove/Delete action. */
  onRemove: () => void
  /** Menu label for the destructive action ("Remove account" or "Clear"). */
  removeLabel?: string
  /** Optional sign-out action, shown while signed in (Command Code). */
  onSignOut?: () => void
  signOutLabel?: string
  /** Extra secondary items (Command Code's "Sign in with API key"). */
  extraItems?: readonly ProviderAccountMenuExtraItem[]
}

/**
 * Settings → Accounts row menu (⋯) shared by every provider. Holds every row
 * action except the primary one, and never repeats the row's exposed Sign in
 * button.
 */
export function ProviderAccountActionsMenu({
  accountName,
  builtin = false,
  allowRemove = true,
  isDefault,
  signedOut,
  ready,
  canManage,
  busy,
  primarySignInVisible = false,
  onSignIn,
  onMakeDefault,
  onRename,
  onRemove,
  removeLabel = 'Remove account',
  onSignOut,
  signOutLabel = 'Sign out',
  extraItems = []
}: ProviderAccountActionsMenuProps): React.JSX.Element {
  if (!canManage) return <span aria-hidden="true" className="size-7" />

  const showSignIn = !(signedOut && primarySignInVisible)
  const showRemove = allowRemove
  // A built-in account cannot be deleted; its Remove/Clear action already
  // signs out, so a second Sign out item would be the same action twice.
  const showSignOut = Boolean(onSignOut && !signedOut && !builtin)
  const hasSecondary = showSignIn || extraItems.length > 0 || showSignOut || canManage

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
          <DropdownMenuItem disabled={!ready} onSelect={onMakeDefault}>
            <span className="flex flex-col">
              <span>Make default</span>
              {!ready && (
                <span className="text-2xs text-muted-foreground">Sign in to it first</span>
              )}
            </span>
          </DropdownMenuItem>
        )}
        {showSignIn && (
          <DropdownMenuItem onSelect={onSignIn}>
            {signedOut ? 'Sign in' : 'Sign in again'}
          </DropdownMenuItem>
        )}
        {extraItems.map((item) => (
          <DropdownMenuItem key={item.key} onSelect={item.onSelect}>
            {item.label}
          </DropdownMenuItem>
        ))}
        {canManage && <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>}
        {showSignOut && onSignOut ? (
          <DropdownMenuItem onSelect={onSignOut}>{signOutLabel}</DropdownMenuItem>
        ) : null}
        {showRemove && (
          <>
            {hasSecondary && <DropdownMenuSeparator />}
            <DropdownMenuItem
              onSelect={onRemove}
              className="text-destructive focus:bg-destructive/10 focus:text-destructive"
            >
              {removeLabel}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
