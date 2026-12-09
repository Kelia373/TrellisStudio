import type { CommandCodeAccountView } from '@shared/types/commandcode-accounts.types'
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
import { AccountAvatar, DefaultPill } from './ClaudeAccountRow'
import { CommandCodeAccountActions } from './CommandCodeAccountActions'
import { ProviderGroup } from './ProviderGroupHeader'

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function statusOf(
  account: CommandCodeAccountView,
  signingInId: string | null
): {
  tone: AccountTone
  text: string
} {
  if (signingInId === account.id) return { tone: 'waiting', text: 'Waiting for the browser…' }
  if (account.signedIn === true) return { tone: 'ok', text: 'Signed in' }
  if (account.signedIn === false) return { tone: 'signed-out', text: 'Signed out' }
  return { tone: 'unknown', text: 'Could not check sign-in' }
}

/**
 * Settings → Accounts: the Command Code group. Each Account signs in through
 * the CLI's own login window; the selected Account's key is what the CLI runs
 * on.
 */
export function CommandCodeProviderSettings(): React.JSX.Element {
  const canManage = useServerAdmitsRemoteWrites()
  const {
    snapshot,
    loading,
    error,
    signingInId,
    reload,
    startLogin,
    add,
    rename,
    setDefault,
    remove,
    logout
  } = useCommandCodeAccounts()
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<CommandCodeAccountView | null>(null)
  const [removing, setRemoving] = useState<CommandCodeAccountView | null>(null)
  const [signingOut, setSigningOut] = useState<CommandCodeAccountView | null>(null)
  const [busy, setBusy] = useState(false)
  const accounts = snapshot?.accounts ?? []
  const defaultId = snapshot?.defaultAccountId ?? 'default'
  const failed = !loading && (error !== null || !snapshot)

  const addAccount = async (name: string): Promise<void> => {
    const account = await add(name)
    await startLogin(account.id)
  }

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return
    const account = removing
    setBusy(true)
    try {
      await remove(account.id)
      setRemoving(null)
      toast.success(`${account.name} was removed`)
    } catch (err) {
      toast.error(`Could not remove ${account.name}: ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  const confirmSignOut = async (): Promise<void> => {
    if (!signingOut) return
    const account = signingOut
    setBusy(true)
    try {
      await logout(account.id)
      setSigningOut(null)
      toast.success(`${account.name} is signed out`)
    } catch (err) {
      toast.error(`Could not sign out ${account.name}: ${errorText(err)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ProviderGroup
      data-testid="commandcode-provider-settings"
      iconKey="acp:command-code-acp"
      name="Command Code"
      count={
        snapshot && !failed
          ? accounts.length === 1
            ? '1 account'
            : `${accounts.length} accounts`
          : undefined
      }
      lastChecked={null}
      refreshing={false}
      action={
        canManage &&
        !failed && (
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            Add account
          </Button>
        )
      }
    >
      {loading && (
        <div className="py-4 text-xs text-muted-foreground" aria-busy="true">
          Loading Command Code accounts…
        </div>
      )}

      {failed && (
        <div className="flex items-center gap-3 py-4">
          <WifiOff size={16} className="shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              Command Code accounts are not available right now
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

      {!loading && !failed && snapshot && (
        <div className={cn(SETTINGS_CARD_CLASS, 'px-4')}>
          {accounts.map((account) => {
            const status = statusOf(account, signingInId)
            const isDefault = account.id === defaultId
            return (
              <div
                key={account.id}
                data-testid={`commandcode-account-${account.id}`}
                className="flex items-start gap-2.5 border-b border-border/60 py-3.5 last:border-b-0"
              >
                <AccountAvatar name={account.name} />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                    <span className="truncate">{account.name}</span>
                    {isDefault && <DefaultPill accountName={account.name} />}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <StatusDot tone={status.tone} />
                    <span className="truncate text-2xs text-muted-foreground">{status.text}</span>
                  </span>
                </div>
                <CommandCodeAccountActions
                  accountName={account.name}
                  builtin={account.builtin}
                  isDefault={isDefault}
                  signedIn={account.signedIn}
                  canManage={canManage}
                  busy={signingInId === account.id}
                  onMakeDefault={() => void setDefault(account.id).catch(() => undefined)}
                  onSignIn={() => void startLogin(account.id).catch(() => undefined)}
                  onRename={() => setRenaming(account)}
                  onSignOut={() => setSigningOut(account)}
                  onRemove={() => setRemoving(account)}
                />
              </div>
            )
          })}
        </div>
      )}

      <p className="pt-2 text-2xs text-muted-foreground">
        Sign in opens the Command Code CLI's login window and your browser. The selected account is
        the one the Command Code CLI runs on.
      </p>

      {canManage && (
        <>
          <AccountNameDialog
            open={adding}
            title="Add Command Code account"
            description="Give it a short name. Sign in opens the CLI login window."
            onOpenChange={setAdding}
            onSubmit={addAccount}
          />
          <AccountNameDialog
            open={renaming !== null}
            initialName={renaming?.name ?? ''}
            onOpenChange={(open) => !open && setRenaming(null)}
            onSubmit={async (name) => {
              if (!renaming) return
              await rename(renaming.id, name)
            }}
          />
          <ConfirmDialog
            isOpen={removing !== null}
            title={removing ? `Remove ${removing.name}?` : 'Remove account?'}
            message="Command Code signs out of this account on this computer. Its chat history stays."
            confirmLabel="Remove"
            variant="danger"
            isLoading={busy}
            onConfirm={() => void confirmRemove()}
            onCancel={() => setRemoving(null)}
          />
          <ConfirmDialog
            isOpen={signingOut !== null}
            title={signingOut ? `Sign out of ${signingOut.name}?` : 'Sign out?'}
            message="Command Code signs out of this account on this computer. Its chat history stays."
            confirmLabel="Sign out"
            variant="danger"
            isLoading={busy}
            onConfirm={() => void confirmSignOut()}
            onCancel={() => setSigningOut(null)}
          />
        </>
      )}
    </ProviderGroup>
  )
}
