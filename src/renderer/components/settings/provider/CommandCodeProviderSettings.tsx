import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { RotateCcw, WifiOff } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { cn } from '@/lib/utils'
import { SETTINGS_CARD_CLASS } from '../SettingsGroup'
import { AccountNameDialog } from './AccountNameDialog'
import { type AccountTone, StatusDot } from './account-status'
import { AccountAvatar } from './ClaudeAccountRow'
import { CommandCodeAccountActions } from './CommandCodeAccountActions'
import { ProviderGroup } from './ProviderGroupHeader'

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Settings → Accounts: the Command Code group. Command Code keeps a single
 * login on the host, inside its own CLI. Signing in opens that CLI's login
 * window, which opens the browser; the group polls until it lands.
 */
export function CommandCodeProviderSettings(): React.JSX.Element {
  const canManage = useServerAdmitsRemoteWrites()
  const { snapshot, loading, error, signingIn, reload, startLogin, rename, logout } =
    useCommandCodeAccounts()
  const [renaming, setRenaming] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutBusy, setSignOutBusy] = useState(false)
  const account = snapshot?.accounts[0] ?? null
  const failed = !loading && (error !== null || !snapshot)
  const signedIn = account?.signedIn ?? null
  const tone: AccountTone = signingIn
    ? 'waiting'
    : signedIn === true
      ? 'ok'
      : signedIn === false
        ? 'signed-out'
        : 'unknown'
  const status = signingIn
    ? 'Waiting for the browser…'
    : signedIn === true
      ? 'Signed in'
      : signedIn === false
        ? 'Signed out'
        : 'Could not check sign-in'

  const confirmSignOut = async (): Promise<void> => {
    if (!account) return
    setSignOutBusy(true)
    try {
      await logout()
      setSigningOut(false)
      toast.success(`${account.name} is signed out`)
    } catch (err) {
      toast.error(`Could not sign out ${account.name}: ${errorText(err)}`)
    } finally {
      setSignOutBusy(false)
    }
  }

  return (
    <ProviderGroup
      data-testid="commandcode-provider-settings"
      iconKey="acp:command-code-acp"
      name="Command Code"
      count={account ? '1 account' : undefined}
      lastChecked={null}
      refreshing={false}
      action={
        canManage &&
        !failed && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={signingIn}
            onClick={() => void startLogin().catch(() => undefined)}
          >
            {signedIn && !signingIn ? 'Sign in again' : 'Sign in'}
          </Button>
        )
      }
    >
      {loading && (
        <div className="py-4 text-xs text-muted-foreground" aria-busy="true">
          Loading Command Code account…
        </div>
      )}

      {failed && (
        <div className="flex items-center gap-3 py-4">
          <WifiOff size={16} className="shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              The Command Code account is not available right now
            </span>
            <span className="text-2xs text-muted-foreground">
              {error ? `${error}. ` : ''}Chats keep using the account they started with.
            </span>
          </div>
          <Button type="button" size="xs" variant="outline" onClick={() => void reload()}>
            <RotateCcw />
            Try again
          </Button>
        </div>
      )}

      {!loading && !failed && account && (
        <div className={cn(SETTINGS_CARD_CLASS, 'px-4')}>
          <div data-testid="commandcode-account" className="flex items-start gap-2.5 py-3.5">
            <AccountAvatar name={account.name} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="truncate text-xs font-medium text-foreground">{account.name}</span>
              <span className="flex min-w-0 items-center gap-1.5">
                <StatusDot tone={tone} />
                <span className="truncate text-2xs text-muted-foreground">{status}</span>
              </span>
            </div>
            <CommandCodeAccountActions
              accountName={account.name}
              canManage={canManage}
              busy={signingIn}
              onRename={() => setRenaming(true)}
              onSignOut={() => setSigningOut(true)}
            />
          </div>
        </div>
      )}

      <p className="pt-2 text-2xs text-muted-foreground">
        Sign in opens the Command Code CLI's login window and your browser. Troupe updates the
        status when it finishes.
      </p>

      {canManage && account && (
        <>
          <AccountNameDialog
            open={renaming}
            initialName={account.name}
            onOpenChange={setRenaming}
            onSubmit={(name) => rename(name)}
          />
          <ConfirmDialog
            isOpen={signingOut}
            title={`Sign out of ${account.name}?`}
            message="Command Code signs out of this account on this computer. Its chat history stays."
            confirmLabel="Sign out"
            variant="danger"
            isLoading={signOutBusy}
            onConfirm={() => void confirmSignOut()}
            onCancel={() => setSigningOut(false)}
          />
        </>
      )}
    </ProviderGroup>
  )
}
