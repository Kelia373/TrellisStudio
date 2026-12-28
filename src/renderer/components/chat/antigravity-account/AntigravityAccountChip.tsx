import { useState } from 'react'
import { toast } from 'sonner'
import { Check, ExternalLink } from '@/components/icons'
import { toastAccountChoiceError } from '@/components/settings/provider/account-choice-error'
import {
  ANTIGRAVITY_NOT_READY_REASON,
  antigravityAccountReadiness
} from '@/components/settings/provider/antigravity-account-status'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  antigravityChipUsage,
  antigravityWindowLabel,
  planLabel,
  primaryAntigravityWindow,
  type UsageReading,
  usageTone
} from '@/lib/antigravity-usage-format'
import {
  chatSwitchToast,
  showChatSwitchToast,
  switchChatAntigravityAccount,
  switchProjectAntigravityAccount
} from '@/stores/antigravity-account-switch'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { AccountChipButton } from '../AccountChipTemplate'
import {
  type ChatAntigravityAccount,
  useChatAntigravityAccount
} from './use-chat-antigravity-account'
import {
  type ProjectAntigravityAccount,
  useProjectAntigravityAccount
} from './use-project-antigravity-account'

const DOT_TONE = { normal: 'ok', warning: 'warning', critical: 'critical' } as const

/** A model name keeps its case: "Gemini 3 Pro 40% used". */
const spoken = (reading: UsageReading): string => `${reading.label} ${reading.percent}% used`

/** Composer chip for an Antigravity chat: its Account and its most used model. */
export function AntigravityAccountChip({
  sessionId
}: {
  sessionId: string
}): React.JSX.Element | null {
  const ctx = useChatAntigravityAccount(sessionId)
  return <AccountChip ctx={ctx} chat={ctx} />
}

/** The same chip before a chat exists (the agent launcher). */
export function ProjectAntigravityAccountChip({
  projectId
}: {
  projectId: string
}): React.JSX.Element | null {
  return <AccountChip ctx={useProjectAntigravityAccount(projectId)} chat={null} />
}

function AccountChip({
  ctx,
  chat
}: {
  ctx: ProjectAntigravityAccount | null
  chat: ChatAntigravityAccount | null
}): React.JSX.Element | null {
  const openAppSettings = useSettingsModalStore((s) => s.openApp)
  const [switching, setSwitching] = useState(false)
  if (!ctx) return null

  const readiness = antigravityAccountReadiness(ctx.current.account, ctx.current.usage)
  const signedOut = readiness !== 'ready'
  const used = signedOut ? null : antigravityChipUsage(ctx.current.usage)
  const segments = used ? [used.main, ...(used.other ? [used.other] : [])] : []
  const tone = usageTone(Math.max(0, ...segments.map((segment) => segment.percent)))
  const snapshot = ctx.accounts.snapshot

  const choose = async (accountId: string | null): Promise<void> => {
    const nextId = accountId ?? (chat ? chat.projectAccount.id : snapshot?.defaultAccountId) ?? null
    const next = snapshot?.accounts.find((a) => a.id === nextId)
    if (chat) {
      const ownId = chat.ownAccount ? chat.current.account.id : null
      if (accountId === ownId) return
    } else if (accountId === (ctx.explicit ? ctx.current.account.id : null)) {
      return
    }
    setSwitching(true)
    try {
      if (chat) {
        const moved = await switchChatAntigravityAccount(
          {
            sessionId: chat.sessionId,
            projectId: chat.projectId,
            runsOn: chat.current.account.id,
            ownAccountId: chat.ownAccount ? chat.current.account.id : null,
            projectAccountId: chat.projectAccount.id
          },
          accountId
        )
        await ctx.accounts.reload()
        showChatSwitchToast(
          chatSwitchToast(moved, accountId === null ? null : (next?.name ?? null))
        )
      } else {
        await switchProjectAntigravityAccount(ctx.projectId, accountId)
        await ctx.accounts.reload()
        toast.success(next ? `This project now uses ${next.name}` : 'Account changed')
      }
    } catch (err) {
      toastAccountChoiceError(err, 'Could not switch the account')
      void ctx.accounts.reload()
    } finally {
      setSwitching(false)
    }
  }

  const name = ctx.current.account.name
  const followAccount = chat ? chat.projectAccount : ctx.defaultAccount
  const followReadiness = followAccount
    ? antigravityAccountReadiness(followAccount, ctx.accounts.usage[followAccount.id])
    : 'ready'

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return
        void ctx.accounts.reload()
        void ctx.accounts.refreshUsage(false)
      }}
    >
      <DropdownMenuTrigger asChild>
        <AccountChipButton
          testId="antigravity-account-chip"
          switching={switching}
          name={name}
          segments={segments}
          dotTone={signedOut ? 'signed-out' : DOT_TONE[tone]}
          pinned={Boolean(chat?.ownAccount)}
          pinnedLabel="Account for this chat only"
          ariaLabel={`Antigravity account: ${[name, ...segments.map(spoken)].join(', ')}. Change account`}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>
          {chat ? 'Account for this chat' : 'Account for this project'}
        </DropdownMenuLabel>
        {followAccount && (
          <DropdownMenuItem
            disabled={followReadiness !== 'ready'}
            onSelect={() => void choose(null)}
            className="flex items-center gap-2"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-xs text-foreground">
                {chat ? 'Follow project' : 'Follow default'}
              </span>
              <span className="truncate text-2xs text-muted-foreground">
                Uses {followAccount.name}
                {followReadiness === 'ready'
                  ? ''
                  : ` · ${ANTIGRAVITY_NOT_READY_REASON[followReadiness].toLowerCase()}`}
              </span>
            </span>
            <span className="flex size-4 shrink-0 items-center justify-center">
              {(chat ? !chat.ownAccount : !ctx.explicit) && <Check size={14} />}
            </span>
          </DropdownMenuItem>
        )}
        {(snapshot?.accounts ?? []).map((account) => {
          const rowUsage = ctx.accounts.usage[account.id]
          const rowReady = antigravityAccountReadiness(account, rowUsage)
          const top = primaryAntigravityWindow(rowUsage)
          const detail =
            rowReady === 'ready'
              ? [
                  planLabel(rowUsage?.planType ?? null),
                  top ? `${antigravityWindowLabel(top)} ${Math.round(top.percent)}%` : null
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Signed in'
              : ANTIGRAVITY_NOT_READY_REASON[rowReady]
          return (
            <DropdownMenuItem
              key={account.id}
              disabled={rowReady !== 'ready'}
              onSelect={() => void choose(account.id)}
              className="flex items-center gap-2"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs text-foreground">{account.name}</span>
                <span className="truncate text-2xs text-muted-foreground">{detail}</span>
              </span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {chat
                  ? chat.ownAccount && account.id === ctx.current.account.id && <Check size={14} />
                  : ctx.explicit && account.id === ctx.current.account.id && <Check size={14} />}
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
