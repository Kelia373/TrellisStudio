import type {
  CommandCodeAccountUsage,
  CommandCodeAccountView
} from '@shared/types/commandcode-accounts.types'
import { useState } from 'react'
import { toast } from 'sonner'
import { Check, ExternalLink } from '@/components/icons'
import { toastAccountChoiceError } from '@/components/settings/provider/account-choice-error'
import type { AccountTone } from '@/components/settings/provider/account-status'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useCommandCodeAccounts } from '@/hooks/use-commandcode-accounts'
import { usageTone } from '@/lib/claude-usage-format'
import { commandCodeWindowLabel, planLabel } from '@/lib/commandcode-usage-format'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { AccountChipButton, type AccountChipSegment } from '../AccountChipTemplate'

const DOT_TONE = { normal: 'ok', warning: 'warning', critical: 'critical' } as const

function isSignedOut(account: CommandCodeAccountView, usage: CommandCodeAccountUsage | undefined) {
  return account.signedIn === false || usage?.status === 'signed_out'
}

function accountTone(
  account: CommandCodeAccountView,
  usage: CommandCodeAccountUsage | undefined
): AccountTone {
  if (isSignedOut(account, usage)) return 'signed-out'
  if (account.signedIn !== true) return 'unknown'
  const window = usage?.status === 'ok' ? usage.windows[0] : undefined
  return window ? DOT_TONE[usageTone(Math.round(window.percent))] : 'ok'
}

function segmentsFor(
  account: CommandCodeAccountView,
  usage: CommandCodeAccountUsage | undefined
): AccountChipSegment[] {
  if (isSignedOut(account, usage) || usage?.status !== 'ok') return []
  const window = usage.windows[0]
  if (!window) return []
  const percent = Math.round(window.percent)
  return [{ percent, tone: usageTone(percent) }]
}

function spoken(segment: AccountChipSegment): string {
  return segment.short ? `${segment.short} ${segment.percent}% used` : `${segment.percent}% used`
}

function statusText(
  account: CommandCodeAccountView,
  usage: CommandCodeAccountUsage | undefined
): string {
  if (isSignedOut(account, usage)) return 'Signed out'
  if (account.signedIn !== true) return 'Could not check sign-in'
  const window = usage?.status === 'ok' ? usage.windows[0] : undefined
  return (
    [
      planLabel(usage?.planType ?? null),
      window ? `${commandCodeWindowLabel(window)} ${Math.round(window.percent)}%` : null
    ]
      .filter(Boolean)
      .join(' · ') || 'Signed in'
  )
}

/** Composer chip for a Command Code chat: its Account and usage percentage. */
export function CommandCodeAccountChip({
  sessionId: _sessionId
}: {
  sessionId?: string
} = {}): React.JSX.Element | null {
  return <AccountChip scope="chat" />
}

/** The same chip before a chat exists (the agent launcher). */
export function ProjectCommandCodeAccountChip({
  projectId: _projectId
}: {
  projectId?: string | null
} = {}): React.JSX.Element | null {
  return <AccountChip scope="project" />
}

function AccountChip({ scope }: { scope: 'chat' | 'project' }): React.JSX.Element | null {
  const openAppSettings = useSettingsModalStore((s) => s.openApp)
  const [switching, setSwitching] = useState(false)
  const { snapshot, usage, reload, refreshUsage, setDefault } = useCommandCodeAccounts({
    usage: true
  })
  if (!snapshot) return null
  const current =
    snapshot.accounts.find((account) => account.id === snapshot.defaultAccountId) ??
    snapshot.accounts[0]
  if (!current) return null
  const currentUsage = usage[current.id]
  const segments = segmentsFor(current, currentUsage)
  const name = current.name

  const choose = async (accountId: string): Promise<void> => {
    if (accountId === current.id) return
    setSwitching(true)
    try {
      await setDefault(accountId)
      await reload()
      await refreshUsage(true)
      const next = snapshot.accounts.find((account) => account.id === accountId)
      if (next) toast.success(`This chat now uses ${next.name}`)
    } catch (err) {
      toastAccountChoiceError(err, 'Could not switch the account')
      void reload()
    } finally {
      setSwitching(false)
    }
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return
        void reload()
        void refreshUsage(false)
      }}
    >
      <DropdownMenuTrigger asChild>
        <AccountChipButton
          testId="commandcode-account-chip"
          switching={switching}
          name={name}
          segments={segments}
          dotTone={accountTone(current, currentUsage)}
          ariaLabel={`Command Code account: ${[name, ...segments.map(spoken)].join(', ')}. Change account`}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>
          {scope === 'chat' ? 'Command Code account for this chat' : 'Command Code account'}
        </DropdownMenuLabel>
        {snapshot.accounts.map((account) => {
          const read = usage[account.id]
          const ready = account.signedIn === true && !isSignedOut(account, read)
          return (
            <DropdownMenuItem
              key={account.id}
              disabled={!ready}
              onSelect={() => void choose(account.id)}
              className="flex items-center gap-2"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs text-foreground">{account.name}</span>
                <span className="truncate text-2xs text-muted-foreground">
                  {statusText(account, read)}
                </span>
              </span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {account.id === current.id && <Check size={14} />}
              </span>
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => openAppSettings('provider')}
          className="flex items-center gap-2"
        >
          <span className="flex-1 text-xs">Manage accounts</span>
          <ExternalLink size={12} className="text-muted-foreground" />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
