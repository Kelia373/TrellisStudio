import type { ClaudeAccountView } from '@shared/types/claude-accounts.types'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { Plus } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useClaudeAccounts } from '@/hooks/use-claude-accounts'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { notifyClaudeAccountListChanged } from '@/lib/claude-account-list'
import { claudeAccountsApi, isClaudeLoginCancelled } from '@/lib/claude-accounts-api'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { applyRemovedClaudeAccount } from '@/stores/claude-account-switch'
import { useProjectStore } from '@/stores/project-store'
import type { ProjectColor } from '@/types/project'
import { AccountGroupFooter } from './AccountGroupFooter'
import { AccountNameDialog } from './AccountNameDialog'
import { AddAccountDialog } from './AddAccountDialog'
import { toastAccountChoiceError } from './account-choice-error'
import { accountReadiness } from './account-status'
import { ClaudeAccountRow, isAccountSignedOut } from './ClaudeAccountRow'
import { LinkSignInDialog } from './LinkSignInDialog'
import { ProviderAccountActionsMenu } from './ProviderAccountActionsMenu'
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
 * Settings → Accounts: the Claude Code accounts of this host as unified rows,
 * with each account's usage meter. A writable connection can add, rename,
 * remove and sign in accounts.
 */
export function ProviderSettings(): React.JSX.Element {
  const { snapshot, usage, loading, error, refreshingUsage, reload, refreshUsage } =
    useClaudeAccounts()
  const flow = claudeAccountsApi.signInFlow()
  const canManage = useServerAdmitsRemoteWrites()
  const projects = useProjectStore((s) => s.projects)
  const [addOpen, setAddOpen] = useState(false)
  const [renaming, setRenaming] = useState<ClaudeAccountView | null>(null)
  const [removing, setRemoving] = useState<ClaudeAccountView | null>(null)
  const [removeBusy, setRemoveBusy] = useState(false)
  const [signingInId, setSigningInId] = useState<string | null>(null)
  const [linkSignIn, setLinkSignIn] = useState<ClaudeAccountView | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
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

  const signedIn = async (account: ClaudeAccountView): Promise<void> => {
    toast.success(`${account.name} is signed in`)
    await reload()
    await refreshUsage(true)
    notifyClaudeAccountListChanged({ reason: 'sign-in', accountId: account.id })
  }

  const signIn = async (account: ClaudeAccountView): Promise<void> => {
    if (flow === 'link') {
      setLinkSignIn(account)
      return
    }
    setSigningInId(account.id)
    try {
      await claudeAccountsApi.login(account.id)
      await signedIn(account)
    } catch (err) {
      if (!isClaudeLoginCancelled(err)) toast.error(`Sign-in did not finish: ${errorText(err)}`)
    } finally {
      setSigningInId(null)
    }
  }

  const makeDefault = async (account: ClaudeAccountView): Promise<void> => {
    try {
      await claudeAccountsApi.setDefault(account.id)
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
      await claudeAccountsApi.setAutoSwitch(enabled)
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
    // Removing the default moves the Projects that follow it as well.
    const followers =
      account.id === snapshot.defaultAccountId
        ? projects.filter((p) => !(p.id in snapshot.projectAccounts)).map((p) => p.id)
        : []
    setRemoveBusy(true)
    try {
      const removed = await claudeAccountsApi.remove(account.id)
      // Their open Claude chats still run on the removed Account.
      void applyRemovedClaudeAccount(removed, followers)
      setRemoving(null)
      await reload()
      toast.success(`${account.name} was removed`)
    } catch (err) {
      toast.error(`Could not remove ${account.name}: ${errorText(err)}`)
    } finally {
      setRemoveBusy(false)
    }
  }

  const accounts = snapshot?.accounts ?? []
  const defaultAccount = accounts.find((a) => a.id === snapshot?.defaultAccountId) ?? null
  const failed = !loading && (error !== null || !snapshot)
  const addButton = canManage && !failed && (
    <Button type="button" size="xs" variant="outline" onClick={() => setAddOpen(true)}>
      <Plus />
      Add account
    </Button>
  )
  const removingProjects = removing ? (projectsByAccount[removing.id] ?? []) : []

  return (
    <ProviderGroup
      iconKey="acp:claude-acp"
      name="Claude Code"
      count={
        snapshot && !failed
          ? accounts.length === 1
            ? '1 account'
            : `${accounts.length} accounts`
          : undefined
      }
      action={addButton}
    >
      {loading && <ProviderCardSkeleton label="Loading Claude accounts…" />}

      {failed && (
        <ProviderErrorCard
          title="Claude accounts are not available right now"
          description={`${error ? `${error}. ` : ''}Chats keep using the account they started with.`}
          onRetry={() => void reload()}
        />
      )}

      {!loading && !failed && snapshot && (
        <ProviderAccountsCard
          lastChecked={oldestCheck(usage)}
          refreshing={refreshingUsage}
          onRefresh={() => void refreshUsage(true)}
          refreshLabel="Refresh Claude Code usage"
        >
          {accounts.map((account) => {
            const signedOut = isAccountSignedOut(account, usage[account.id])
            const signingIn = signingInId === account.id
            return (
              <ClaudeAccountRow
                key={account.id}
                account={account}
                usage={usage[account.id]}
                isDefault={account.id === snapshot.defaultAccountId}
                projectNames={(projectsByAccount[account.id] ?? []).map((p) => p.name)}
                signingIn={signingIn}
                expanded={Boolean(expanded[account.id])}
                canManage={canManage}
                onToggle={() => setExpanded((s) => ({ ...s, [account.id]: !s[account.id] }))}
                onSignIn={() => void signIn(account)}
                onCancelSignIn={() => void claudeAccountsApi.cancelLogin(account.id)}
                onRetryUsage={() => void refreshUsage(true)}
                menu={
                  <ProviderAccountActionsMenu
                    accountName={account.name}
                    builtin={account.builtin}
                    allowRemove={!account.builtin}
                    isDefault={account.id === snapshot.defaultAccountId}
                    signedOut={signedOut}
                    ready={accountReadiness(account, usage[account.id]) === 'ready'}
                    canManage={canManage}
                    busy={signingIn}
                    primarySignInVisible={canManage && signedOut && !signingIn}
                    onSignIn={() => void signIn(account)}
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
          provider="claude"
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
          <ProviderHostCommand>troupe-server claude account</ProviderHostCommand>
          on the host (<ProviderHostCommand>termul-server claude account</ProviderHostCommand>
          on a server installed before 0.5).
        </ProviderReadOnlyHint>
      )}

      {canManage && (
        <>
          <AddAccountDialog
            open={addOpen}
            onOpenChange={setAddOpen}
            existingNames={accounts.map((a) => a.name)}
            defaultAccountName={defaultAccount?.name ?? null}
            hasSignedInAccount={accounts.some((a) => accountReadiness(a, usage[a.id]) === 'ready')}
            usage={usage}
            onChanged={reload}
            onSignedIn={async (account) => {
              notifyClaudeAccountListChanged({ reason: 'sign-in', accountId: account.id })
              await refreshUsage(true)
            }}
          />
          <LinkSignInDialog
            account={linkSignIn}
            onClose={() => setLinkSignIn(null)}
            onSignedIn={(account) => {
              setLinkSignIn(null)
              void signedIn(account)
            }}
          />
          <AccountNameDialog
            open={renaming !== null}
            initialName={renaming?.name ?? ''}
            onOpenChange={(open) => !open && setRenaming(null)}
            onSubmit={async (name) => {
              if (!renaming) return
              await claudeAccountsApi.rename(renaming.id, name)
              await reload()
            }}
          />
        </>
      )}

      <ConfirmDialog
        isOpen={removing !== null}
        title={removing ? `Remove ${removing.name}?` : 'Remove account?'}
        message="Claude Code signs out of this account on this computer. Its chat history stays."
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
