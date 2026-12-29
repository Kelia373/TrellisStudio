import type { CodexAccountView } from '@shared/types/codex-accounts.types'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Plus } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useCodexAccounts } from '@/hooks/use-codex-accounts'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { notifyCodexAccountListChanged } from '@/lib/codex-account-list'
import { codexAccountsApi } from '@/lib/codex-accounts-api'
import { planLabel } from '@/lib/codex-usage-format'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { applyRemovedCodexAccount } from '@/stores/codex-account-switch'
import { useProjectStore } from '@/stores/project-store'
import type { ProjectColor } from '@/types/project'
import { AccountGroupFooter } from './AccountGroupFooter'
import { AccountNameDialog } from './AccountNameDialog'
import { toastAccountChoiceError } from './account-choice-error'
import { CodexAddAccountDialog } from './CodexAddAccountDialog'
import { CodexSignInDialog } from './CodexSignInDialog'
import { CodexUsageMeters } from './CodexUsageMeters'
import {
  CODEX_NOT_READY_REASON,
  CODEX_STATUS_TONE,
  codexAccountReadiness
} from './codex-account-status'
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
 * Settings → Accounts: the Codex accounts of this host. A writable connection
 * can add, rename, remove and sign in accounts with ChatGPT.
 */
export function CodexProviderSettings(): React.JSX.Element {
  const { snapshot, usage, loading, error, reload, refreshUsage, refreshingUsage } =
    useCodexAccounts({
      usage: true
    })
  const canManage = useServerAdmitsRemoteWrites()
  const projects = useProjectStore((s) => s.projects)
  const [addOpen, setAddOpen] = useState(false)
  const [renaming, setRenaming] = useState<CodexAccountView | null>(null)
  const [removing, setRemoving] = useState<CodexAccountView | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [signingIn, setSigningIn] = useState<CodexAccountView | null>(null)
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

  const accounts = snapshot?.accounts ?? []
  const defaultAccount = accounts.find((a) => a.id === snapshot?.defaultAccountId) ?? null
  const failed = !loading && (error !== null || !snapshot)

  const makeDefault = async (account: CodexAccountView): Promise<void> => {
    try {
      await codexAccountsApi.setDefault(account.id)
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
      await codexAccountsApi.setAutoSwitch(enabled)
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
    const followers =
      account.id === snapshot.defaultAccountId
        ? projects.filter((p) => !(p.id in snapshot.projectAccounts)).map((p) => p.id)
        : []
    setRemoveBusy(true)
    try {
      const removed = await codexAccountsApi.remove(account.id)
      void applyRemovedCodexAccount(removed, followers)
      setRemoving(null)
      await reload()
      toast.success(`${account.name} was removed`)
    } catch (err) {
      toast.error(`Could not remove ${account.name}: ${errorText(err)}`)
    } finally {
      setRemoveBusy(false)
    }
  }

  const removingProjects = removing ? (projectsByAccount[removing.id] ?? []) : []

  return (
    <ProviderGroup
      data-testid="codex-provider-settings"
      iconKey="acp:codex-acp"
      name="Codex"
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
      {loading && <ProviderCardSkeleton label="Loading Codex accounts…" />}

      {failed && (
        <ProviderErrorCard
          title="Codex accounts are not available right now"
          description={`${error ? `${error}. ` : ''}Chats keep using the account they started with.`}
          onRetry={() => void reload()}
        />
      )}

      {!loading && !failed && snapshot && (
        <ProviderAccountsCard
          lastChecked={oldestCheck(usage)}
          refreshing={refreshingUsage}
          onRefresh={() => void refreshUsage(true)}
          refreshLabel="Refresh Codex usage"
        >
          {accounts.map((account) => {
            const read = usage[account.id]
            const readiness = codexAccountReadiness(account, read)
            const signedOut = readiness === 'signed-out'
            const isSigningIn = signingIn?.id === account.id
            const projectNames = (projectsByAccount[account.id] ?? []).map((p) => p.name)
            const windows = read?.status === 'ok' ? read.windows : []
            const meta = [
              readiness === 'ready'
                ? (planLabel(read?.planType ?? null) ?? 'Signed in')
                : CODEX_NOT_READY_REASON[readiness],
              projectNames.join(', ')
            ]
              .filter(Boolean)
              .join(' · ')
            const signInVisible = canManage && signedOut && !isSigningIn
            return (
              <ProviderAccountRow
                key={account.id}
                testId={`codex-account-${account.id}`}
                accountName={account.name}
                isDefault={account.id === snapshot.defaultAccountId}
                tone={CODEX_STATUS_TONE[readiness]}
                meta={meta}
                body={windows.length > 0 ? <CodexUsageMeters windows={windows} /> : null}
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
                    allowRemove={!account.builtin}
                    isDefault={account.id === snapshot.defaultAccountId}
                    signedOut={signedOut}
                    ready={readiness === 'ready'}
                    canManage={canManage}
                    busy={isSigningIn}
                    primarySignInVisible={signInVisible}
                    onSignIn={() => setSigningIn(account)}
                    onMakeDefault={() => void makeDefault(account)}
                    onRename={() => setRenaming(account)}
                    onRemove={() => setRemoving(account)}
                  />
                }
              />
            )
          })}
        </ProviderAccountsCard>
      )}

      {!loading && !failed && snapshot && (
        <AccountGroupFooter
          provider="codex"
          accountCount={accounts.length}
          canManage={canManage}
          autoSwitch={snapshot.autoSwitch}
          saving={savingAutoSwitch}
          onAutoSwitchChange={(enabled) => void setAutoSwitch(enabled)}
        />
      )}

      {!loading && !failed && !canManage && (
        <ProviderReadOnlyHint>
          {READ_ONLY_SERVER_REASON} To add or sign in to an account, use the desktop app, or run
          <ProviderHostCommand>troupe-server codex account</ProviderHostCommand>
          on the host.
        </ProviderReadOnlyHint>
      )}

      {canManage && (
        <>
          <CodexAddAccountDialog
            open={addOpen}
            onOpenChange={setAddOpen}
            existingNames={accounts.map((a) => a.name)}
            defaultAccountName={defaultAccount?.name ?? null}
            hasSignedInAccount={accounts.some(
              (a) => codexAccountReadiness(a, usage[a.id]) === 'ready'
            )}
            usage={usage}
            onChanged={reload}
            onSignedIn={async (account) => {
              notifyCodexAccountListChanged({ reason: 'sign-in', accountId: account.id })
              await refreshUsage(true)
            }}
          />
          <CodexSignInDialog
            account={signingIn}
            onClose={() => setSigningIn(null)}
            onSignedIn={async (account) => {
              setSigningIn(null)
              await reload()
              await refreshUsage(true)
              notifyCodexAccountListChanged({ reason: 'sign-in', accountId: account.id })
              toast.success(`${account.name} is signed in`)
            }}
          />
          <AccountNameDialog
            open={renaming !== null}
            initialName={renaming?.name ?? ''}
            onOpenChange={(open) => !open && setRenaming(null)}
            onSubmit={async (name) => {
              if (!renaming) return
              await codexAccountsApi.rename(renaming.id, name)
              await reload()
            }}
          />
        </>
      )}

      <ConfirmDialog
        isOpen={removing !== null}
        title={removing ? `Remove ${removing.name}?` : 'Remove account?'}
        message="Codex signs out of this account on this computer. Its chat history stays."
        confirmLabel="Remove"
        variant="danger"
        isLoading={removeBusy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
      >
        <MovedProjectsList
          projects={removingProjects}
          defaultAccountName={
            defaultAccount && defaultAccount.id !== removing?.id ? defaultAccount.name : null
          }
        />
      </ConfirmDialog>
    </ProviderGroup>
  )
}
