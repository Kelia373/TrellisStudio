import type { AntigravityAccountView } from '@shared/types/antigravity-accounts.types'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Plus } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useAntigravityAccounts } from '@/hooks/use-antigravity-accounts'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { notifyAntigravityAccountListChanged } from '@/lib/antigravity-account-list'
import { antigravityAccountsApi } from '@/lib/antigravity-accounts-api'
import { planLabel } from '@/lib/antigravity-usage-format'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { applyRemovedAntigravityAccount } from '@/stores/antigravity-account-switch'
import { useProjectStore } from '@/stores/project-store'
import type { ProjectColor } from '@/types/project'
import { AccountGroupFooter } from './AccountGroupFooter'
import { AccountNameDialog } from './AccountNameDialog'
import { AntigravityAddAccountDialog } from './AntigravityAddAccountDialog'
import { AntigravitySignInDialog } from './AntigravitySignInDialog'
import { AntigravityUsageMeters } from './AntigravityUsageMeters'
import { toastAccountChoiceError } from './account-choice-error'
import {
  ANTIGRAVITY_NOT_READY_REASON,
  ANTIGRAVITY_STATUS_TONE,
  antigravityAccountReadiness
} from './antigravity-account-status'
import { ProviderAccountActionsMenu } from './ProviderAccountActionsMenu'
import { ProviderAccountRow } from './ProviderAccountRow'
import { oldestCheck, ProviderGroup } from './ProviderGroupHeader'
import {
  MovedProjectsList,
  ProviderAccountsCard,
  ProviderCardSkeleton,
  ProviderErrorCard,
  ProviderHostCommand,
  ProviderReadOnlyHint
} from './ProviderSectionChrome'

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Settings → Accounts: the Antigravity accounts of this host. A writable
 * connection can add, rename, remove and sign in accounts with Google.
 */
export function AntigravityProviderSettings(): React.JSX.Element {
  const {
    snapshot,
    usage,
    loading,
    error,
    reload,
    refreshUsage,
    refreshingUsage,
    checkingAccountIds,
    checkUsage
  } = useAntigravityAccounts({ usage: true })
  const canManage = useServerAdmitsRemoteWrites()
  const projects = useProjectStore((s) => s.projects)
  const [addOpen, setAddOpen] = useState(false)
  const [renaming, setRenaming] = useState<AntigravityAccountView | null>(null)
  const [removing, setRemoving] = useState<AntigravityAccountView | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [signingIn, setSigningIn] = useState<AntigravityAccountView | null>(null)
  const [savingAutoSwitch, setSavingAutoSwitch] = useState(false)

  const projectsByAccount = useMemo(() => {
    const byAccount: Record<string, { id: string; name: string; color: ProjectColor }[]> = {}
    for (const [projectId, accountId] of Object.entries(snapshot?.projectAccounts ?? {})) {
      const project = projects.find((p) => p.id === projectId)
      if (!project) continue
      byAccount[accountId] ??= []
      byAccount[accountId].push({ id: project.id, name: project.name, color: project.color })
    }
    return byAccount
  }, [snapshot, projects])

  // The chosen default Account leads the list; the rest keep their order.
  const accounts = useMemo(() => {
    const list = snapshot?.accounts ?? []
    const defaultId = snapshot?.defaultAccountId
    const index = defaultId ? list.findIndex((account) => account.id === defaultId) : -1
    if (index <= 0) return list
    return [list[index], ...list.slice(0, index), ...list.slice(index + 1)]
  }, [snapshot])
  const defaultAccount = accounts.find((a) => a.id === snapshot?.defaultAccountId) ?? null
  const failed = !loading && (error !== null || !snapshot)

  const makeDefault = async (account: AntigravityAccountView): Promise<void> => {
    try {
      await antigravityAccountsApi.setDefault(account.id)
      await reload()
      toast.success(`${account.name} is now the default account`)
    } catch (err) {
      toastAccountChoiceError(err, 'Could not change the default account')
      await reload()
    }
  }

  const setAutoSwitch = async (enabled: boolean): Promise<void> => {
    setSavingAutoSwitch(true)
    try {
      await antigravityAccountsApi.setAutoSwitch(enabled)
    } catch (err) {
      toast.error(`Could not change automatic switching: ${errorText(err)}`)
    } finally {
      await reload()
      setSavingAutoSwitch(false)
    }
  }

  const confirmRemove = async (): Promise<void> => {
    if (!removing || !snapshot) return
    const account = removing
    const isDefault = account.id === snapshot.defaultAccountId
    setRemoveBusy(true)
    try {
      const removed = await antigravityAccountsApi.remove(account.id)
      // The default Account is only cleared: its chats keep their Account.
      if (!isDefault) void applyRemovedAntigravityAccount(removed)
      setRemoving(null)
      await reload()
      toast.success(
        account.builtin
          ? 'The built-in Antigravity account was reset'
          : isDefault
            ? `${account.name} was cleared`
            : `${account.name} was removed`
      )
    } catch (err) {
      toast.error(`Could not ${isDefault ? 'clear' : 'remove'} ${account.name}: ${errorText(err)}`)
    } finally {
      setRemoveBusy(false)
    }
  }

  const check = async (account: AntigravityAccountView): Promise<void> => {
    try {
      await checkUsage(account.id)
    } catch (err) {
      toast.error(`Could not check the usage of ${account.name}: ${errorText(err)}`)
    }
  }

  // The shared refresh control in the left column starts a fresh usage check
  // for every signed-in account instead of each card carrying its own button.
  const refreshGroupUsage = async (): Promise<void> => {
    if (!canManage) {
      await refreshUsage(true)
      return
    }
    const targets = accounts.filter(
      (account) => antigravityAccountReadiness(account, usage[account.id]) !== 'signed-out'
    )
    await Promise.all(targets.map((account) => check(account)))
  }

  const removingProjects = removing ? (projectsByAccount[removing.id] ?? []) : []
  const removingIsDefault = removing !== null && snapshot?.defaultAccountId === removing.id

  return (
    <ProviderGroup
      data-testid="antigravity-provider-settings"
      iconKey="acp:antigravity-acp"
      name="Antigravity"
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
          <Button type="button" size="xs" variant="outline" onClick={() => setAddOpen(true)}>
            <Plus />
            Add account
          </Button>
        )
      }
    >
      {loading && <ProviderCardSkeleton label="Loading Antigravity accounts…" />}

      {failed && (
        <ProviderErrorCard
          title="Antigravity accounts are not available right now"
          description={`${error ? `${error}. ` : ''}Chats keep using the account they started with.`}
          onRetry={() => void reload()}
        />
      )}

      {!loading && !failed && snapshot && (
        <ProviderAccountsCard
          lastChecked={oldestCheck(usage)}
          refreshing={refreshingUsage || checkingAccountIds.size > 0}
          onRefresh={() => void refreshGroupUsage()}
          refreshLabel="Refresh Antigravity usage"
        >
          {accounts.map((account) => {
            const read = usage[account.id]
            const readiness = antigravityAccountReadiness(account)
            const signedOut = readiness === 'signed-out'
            const isSigningIn = signingIn?.id === account.id
            const isDefault = account.id === snapshot.defaultAccountId
            const projectNames = (projectsByAccount[account.id] ?? []).map((p) => p.name)
            const windows = read?.status === 'ok' ? read.windows : []
            const meta = [
              readiness === 'ready'
                ? (planLabel(read?.planType ?? null) ?? 'Signed in')
                : ANTIGRAVITY_NOT_READY_REASON[readiness],
              projectNames.join(', ')
            ]
              .filter(Boolean)
              .join(' · ')
            const signInVisible = canManage && signedOut && !isSigningIn
            const hasBody = windows.length > 0 || Boolean(read?.message)
            return (
              <ProviderAccountRow
                key={account.id}
                testId={`antigravity-account-${account.id}`}
                accountName={account.name}
                isDefault={isDefault}
                tone={ANTIGRAVITY_STATUS_TONE[readiness]}
                meta={meta}
                body={
                  hasBody ? (
                    <div className="flex flex-col gap-1.5">
                      <AntigravityUsageMeters windows={windows} />
                      {read?.message && (
                        <p className="whitespace-pre-line text-xs leading-4 text-muted-foreground">
                          {read.message}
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
                      onClick={() => setSigningIn(account)}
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
                    ready={readiness === 'ready'}
                    canManage={canManage}
                    busy={isSigningIn}
                    primarySignInVisible={signInVisible}
                    onSignIn={() => setSigningIn(account)}
                    onMakeDefault={() => void makeDefault(account)}
                    onRename={() => setRenaming(account)}
                    onRemove={() => setRemoving(account)}
                    removeLabel={isDefault ? 'Clear' : 'Remove account'}
                  />
                }
              />
            )
          })}
        </ProviderAccountsCard>
      )}

      {!loading && !failed && snapshot && (
        <AccountGroupFooter
          provider="antigravity"
          accountCount={accounts.length}
          canManage={canManage}
          autoSwitch={snapshot.autoSwitch}
          saving={savingAutoSwitch}
          onAutoSwitchChange={(enabled) => void setAutoSwitch(enabled)}
        />
      )}

      {!loading && !failed && !canManage && (
        <ProviderReadOnlyHint>
          {READ_ONLY_SERVER_REASON} To add an account, run
          <ProviderHostCommand>troupe-server antigravity account</ProviderHostCommand>
          on the host. Sign in from the desktop app, or from a browser that can make changes.
        </ProviderReadOnlyHint>
      )}

      {canManage && (
        <>
          <AntigravityAddAccountDialog
            open={addOpen}
            onOpenChange={setAddOpen}
            existingNames={accounts.map((a) => a.name)}
            defaultAccountName={defaultAccount?.name ?? null}
            hasSignedInAccount={accounts.some(
              (a) => antigravityAccountReadiness(a, usage[a.id]) === 'ready'
            )}
            usage={usage}
            onChanged={reload}
            onSignedIn={async (account) => {
              notifyAntigravityAccountListChanged({ reason: 'sign-in', accountId: account.id })
              await refreshUsage(true)
            }}
          />
          <AntigravitySignInDialog
            account={signingIn}
            onClose={() => setSigningIn(null)}
            onSignedIn={async (account) => {
              setSigningIn(null)
              await reload()
              await refreshUsage(true)
              notifyAntigravityAccountListChanged({ reason: 'sign-in', accountId: account.id })
              toast.success(`${account.name} is signed in`)
            }}
          />
          <AccountNameDialog
            open={renaming !== null}
            initialName={renaming?.name ?? ''}
            onOpenChange={(open) => !open && setRenaming(null)}
            onSubmit={async (name) => {
              if (!renaming) return
              await antigravityAccountsApi.rename(renaming.id, name)
              await reload()
            }}
          />
        </>
      )}

      <ConfirmDialog
        isOpen={removing !== null}
        title={
          removing
            ? `${removingIsDefault ? 'Clear' : 'Remove'} ${removing.name}?`
            : 'Remove account?'
        }
        message={
          removing && (removingIsDefault || removing.builtin)
            ? removing.builtin
              ? 'Antigravity signs out of the Google account on this computer and resets the built-in account to Default. Its chat history stays.'
              : 'Antigravity signs out of this account on this computer and resets it to an empty account. Its chat history stays.'
            : 'Antigravity signs out of this Google account on this computer. Its chat history stays.'
        }
        confirmLabel={removingIsDefault ? 'Clear' : 'Remove'}
        variant="danger"
        isLoading={removeBusy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
      >
        {!removingIsDefault && (
          <MovedProjectsList
            projects={removingProjects}
            defaultAccountName={
              defaultAccount && defaultAccount.id !== removing?.id ? defaultAccount.name : null
            }
          />
        )}
      </ConfirmDialog>
    </ProviderGroup>
  )
}
