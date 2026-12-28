import { useState } from 'react'
import { toast } from 'sonner'
import { Check, ExternalLink } from '@/components/icons'
import { toastAccountChoiceError } from '@/components/settings/provider/account-choice-error'
import {
  CODEX_NOT_READY_REASON,
  codexAccountReadiness
} from '@/components/settings/provider/codex-account-status'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  codexChipUsage,
  codexWindowLabel,
  planLabel,
  type UsageReading,
  usageTone
} from '@/lib/codex-usage-format'
import {
  chatSwitchToast,
  showChatSwitchToast,
  switchChatCodexAccount,
  switchProjectCodexAccount
} from '@/stores/codex-account-switch'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { AccountChipButton } from '../AccountChipTemplate'
import { type ChatCodexAccount, useChatCodexAccount } from './use-chat-codex-account'
import { type ProjectCodexAccount, useProjectCodexAccount } from './use-project-codex-account'

const DOT_TONE = { normal: 'ok', warning: 'warning', critical: 'critical' } as const

const spoken = (reading: UsageReading): string =>
  `${reading.label.charAt(0).toLowerCase()}${reading.label.slice(1)} ${reading.percent}% used`

/** Composer chip for a Codex chat. */
export function CodexAccountChip({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const ctx = useChatCodexAccount(sessionId)
  return <AccountChip ctx={ctx} chat={ctx} />
}

/** The same chip before a chat exists (the agent launcher). */
export function ProjectCodexAccountChip({
  projectId
}: {
  projectId: string
}): React.JSX.Element | null {
  return <AccountChip ctx={useProjectCodexAccount(projectId)} chat={null} />
}

function AccountChip({
  ctx,
  chat
}: {
  ctx: ProjectCodexAccount | null
  chat: ChatCodexAccount | null
}): React.JSX.Element | null {
  const openAppSettings = useSettingsModalStore((s) => s.openApp)
  const [switching, setSwitching] = useState(false)
  if (!ctx) return null

  const readiness = codexAccountReadiness(ctx.current.account, ctx.current.usage)
  const signedOut = readiness !== 'ready'
  const used = signedOut ? null : codexChipUsage(ctx.current.usage)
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
        const moved = await switchChatCodexAccount(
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
        await switchProjectCodexAccount(ctx.projectId, accountId)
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
    ? codexAccountReadiness(followAccount, ctx.accounts.usage[followAccount.id])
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
          testId="codex-account-chip"
          switching={switching}
          name={name}
          segments={segments}
          dotTone={signedOut ? 'signed-out' : DOT_TONE[tone]}
          pinned={Boolean(chat?.ownAccount)}
          pinnedLabel="Account for this chat only"
          ariaLabel={`Codex account: ${[name, ...segments.map(spoken)].join(', ')}. Change account`}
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
                  : ` · ${CODEX_NOT_READY_REASON[followReadiness].toLowerCase()}`}
              </span>
            </span>
            <span className="flex size-4 shrink-0 items-center justify-center">
              {(chat ? !chat.ownAccount : !ctx.explicit) && <Check size={14} />}
            </span>
          </DropdownMenuItem>
        )}
        {(snapshot?.accounts ?? []).map((account) => {
          const rowUsage = ctx.accounts.usage[account.id]
          const rowReady = codexAccountReadiness(account, rowUsage)
          const window = rowUsage?.status === 'ok' ? rowUsage.windows : []
          const detail =
            rowReady === 'ready'
              ? [
                  planLabel(rowUsage?.planType ?? null),
                  ...window.map((item) => `${codexWindowLabel(item)} ${Math.round(item.percent)}%`)
                ]
                  .filter(Boolean)
                  .join(' · ') || 'Signed in'
              : CODEX_NOT_READY_REASON[rowReady]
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
