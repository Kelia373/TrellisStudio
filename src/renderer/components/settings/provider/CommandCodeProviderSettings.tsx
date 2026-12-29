import type {
  CommandCodeAccountUsage,
  CommandCodeAccountView
} from '@shared/types/commandcode-accounts.types'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Plus } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { planLabel } from '@/lib/commandcode-usage-format'
import {
  isLocalWindowsTauriHost,
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE,
  useLocalWindowsTauriHost
} from '@/lib/local-desktop-host'
import { AccountNameDialog } from './AccountNameDialog'
import { toastAccountChoiceError } from './account-choice-error'
import type { AccountTone } from './account-status'
import { CommandCodeApiKeyDialog } from './CommandCodeApiKeyDialog'
import { CommandCodeUsageMeters } from './CommandCodeUsageMeters'
import { ProviderAccountActionsMenu } from './ProviderAccountActionsMenu'
import { ProviderAccountRow } from './ProviderAccountRow'
import { oldestCheck, ProviderGroup } from './ProviderGroupHeader'
import {
  ProviderAccountsCard,
  ProviderCardSkeleton,
  ProviderErrorCard
} from './ProviderSectionChrome'

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function statusOf(
  account: CommandCodeAccountView,
  read: CommandCodeAccountUsage | undefined,
  signingInId: string | null
): {
  tone: AccountTone
  text: string
} {
  if (signingInId === account.id) return { tone: 'waiting', text: 'Waiting for the browser…' }
  if (account.signedIn === true) {
    return { tone: 'ok', text: planLabel(read?.planType ?? null) ?? 'Signed in' }
  }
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
  const canUseApiKey = useLocalWindowsTauriHost()
  const {
    snapshot,
    usage,
    loading,
    error,
    refreshingUsage,
    signingInId,
    reload,
    refreshUsage,
    startLogin,
    add,
    rename,
    setDefault,
    remove,
    logout
  } = useCommandCodeAccounts({ usage: true })
  const [adding, setAdding] = useState(false)
  const [apiKeyAccount, setApiKeyAccount] = useState<CommandCodeAccountView | null>(null)
  useEffect(() => {
    if (!canUseApiKey) setApiKeyAccount(null)
  }, [canUseApiKey])
  const [renaming, setRenaming] = useState<CommandCodeAccountView | null>(null)
  const [removing, setRemoving] = useState<CommandCodeAccountView | null>(null)
  const [signingOut, setSigningOut] = useState<CommandCodeAccountView | null>(null)
  const [busy, setBusy] = useState(false)
  const accounts = snapshot?.accounts ?? []
  const defaultId = snapshot?.defaultAccountId ?? 'default'
  const failed = !loading && (error !== null || !snapshot)

  const signInAccount = async (account: CommandCodeAccountView): Promise<void> => {
    try {
      await startLogin(account.id)
    } catch (err) {
      toast.error(`Could not open the sign-in for ${account.name}: ${errorText(err)}`)
    }
  }

  const openApiKeySignIn = (account: CommandCodeAccountView): void => {
    if (!canManage || !isLocalWindowsTauriHost()) return
    setApiKeyAccount(account)
  }

  const signInWithApiKey = async (
    account: CommandCodeAccountView,
    apiKey: string
  ): Promise<void> => {
    if (!canManage || !isLocalWindowsTauriHost()) {
      throw new Error(LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE)
    }
    await startLogin(account.id, apiKey)
    await reload()
    setApiKeyAccount(null)
    toast.success(`${account.name} is signed in`)
  }

  // The account is already stored even if the CLI login window cannot open:
  // the dialog closes so the row stays visible and Sign in can retry it.
  const addAccount = async (name: string): Promise<void> => {
    const account = await add(name)
    await signInAccount(account)
  }

  const confirmRemove = async (): Promise<void> => {
    if (!removing) return
    const account = removing
    setBusy(true)
    try {
      // The host refuses a hard delete for the built-in placeholder, but its
      // stored login can be cleared through the real logout command.
      if (account.builtin) {
        await logout(account.id)
        toast.success(`${account.name} was signed out`)
      } else {
        await remove(account.id)
        toast.success(`${account.name} was removed`)
      }
      setRemoving(null)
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

  const makeDefault = async (account: CommandCodeAccountView): Promise<void> => {
    try {
      await setDefault(account.id)
      toast.success(`${account.name} is now the default account`)
    } catch (err) {
      toastAccountChoiceError(err, 'Could not change the default account')
      await reload()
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
      action={
        canManage &&
        !failed && (
          <Button type="button" size="xs" variant="outline" onClick={() => setAdding(true)}>
            <Plus />
            Add account
          </Button>
        )
      }
    >
      {loading && <ProviderCardSkeleton rows={1} label="Loading Command Code accounts…" />}

      {failed && (
        <ProviderErrorCard
          title="Command Code accounts are not available right now"
          description={`${error ? `${error}. ` : ''}Chats keep using the account they started with.`}
          onRetry={() => void reload()}
        />
      )}

      {!loading && !failed && snapshot && (
        <ProviderAccountsCard
          lastChecked={oldestCheck(usage)}
          refreshing={refreshingUsage}
          onRefresh={() => void refreshUsage(true)}
          refreshLabel="Refresh Command Code usage"
        >
          {accounts.map((account) => {
            const read = usage[account.id]
            const status = statusOf(account, read, signingInId)
            const isDefault = account.id === defaultId
            const signedOut = account.signedIn === false
            const isSigningIn = signingInId === account.id
            const signInVisible = canManage && signedOut && signingInId === null
            const windows = read?.status === 'ok' ? read.windows : []
            const extraItems =
              canManage && canUseApiKey
                ? [
                    {
                      key: 'api-key',
                      label: 'Sign in with API key',
                      onSelect: () => openApiKeySignIn(account)
                    }
                  ]
                : []
            const hasBody =
              windows.length > 0 || read?.status === 'error' || read?.status === 'unavailable'
            return (
              <ProviderAccountRow
                key={account.id}
                testId={`commandcode-account-${account.id}`}
                accountName={account.name}
                isDefault={isDefault}
                tone={status.tone}
                meta={status.text}
                body={
                  hasBody ? (
                    <div className="flex flex-col gap-1.5">
                      <CommandCodeUsageMeters windows={windows} />
                      {read?.status === 'error' && (
                        <p className="text-xs leading-4 text-muted-foreground">
                          Usage is not available right now.
                        </p>
                      )}
                      {read?.status === 'unavailable' && (
                        <p className="text-xs leading-4 text-muted-foreground">
                          This login has no plan limits to show.
                        </p>
                      )}
                    </div>
                  ) : null
                }
                side={
                  signInVisible ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void signInAccount(account)}
                    >
                      Sign in
                    </Button>
                  ) : null
                }
                menu={
                  <ProviderAccountActionsMenu
                    accountName={account.name}
                    builtin={account.builtin}
                    isDefault={isDefault}
                    signedOut={signedOut}
                    ready={account.signedIn === true}
                    canManage={canManage}
                    busy={isSigningIn}
                    primarySignInVisible={signInVisible}
                    onSignIn={() => void signInAccount(account)}
                    onMakeDefault={() => void makeDefault(account)}
                    extraItems={extraItems}
                    onRename={() => setRenaming(account)}
                    onSignOut={account.builtin ? undefined : () => setSigningOut(account)}
                    onRemove={() => setRemoving(account)}
                  />
                }
              />
            )
          })}
        </ProviderAccountsCard>
      )}

      {canManage && (
        <>
          {canUseApiKey && (
            <CommandCodeApiKeyDialog
              account={apiKeyAccount}
              onClose={() => setApiKeyAccount(null)}
              onSubmit={async (apiKey) => {
                if (!apiKeyAccount) return
                await signInWithApiKey(apiKeyAccount, apiKey)
              }}
            />
          )}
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
            title={
              removing
                ? removing.builtin
                  ? `Remove and sign out of ${removing.name}?`
                  : `Remove ${removing.name}?`
                : 'Remove account?'
            }
            message={
              removing?.builtin
                ? 'This clears the built-in Command Code login stored on this computer. Its chat history stays.'
                : 'Command Code signs out of this account on this computer. Its chat history stays.'
            }
            confirmLabel={removing?.builtin ? 'Sign out' : 'Remove'}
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
