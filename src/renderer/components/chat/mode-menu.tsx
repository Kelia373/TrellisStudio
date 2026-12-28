import { type KeyboardEvent, useId, useRef } from 'react'
import {
  Bot,
  Eye,
  FileEdit,
  FolderEdit,
  Hand,
  Maps,
  MessageQuestion,
  ShieldAlert,
  Sparkles,
  type TermulIcon
} from '@/components/icons'
import type { SessionMode } from '@/lib/acp-api'
import {
  hostPermissionModeId,
  hostPermissionTierFromModeId,
  type PermissionTierId,
  resolvePermissionSelection,
  resolvePermissionTierOptions,
  resolvePlanModeOption,
  tierFromRawMode
} from '@/lib/agents/permission-tiers'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { PICKER_LABEL, PICKER_ROW_SELECTED_BOX } from './agent-model-selector/selector-tokens'

/** How much a mode lets the agent do without asking. */
export type ModeRisk = 'ask' | 'act' | 'danger' | 'other'

interface ModeKind {
  risk: ModeRisk
  icon: TermulIcon
}

/**
 * Legacy raw-id risk map kept for callers that inspect a stored mode id
 * (profile risk badges). The permission menu itself renders fixed tiers.
 */
const MODE_KINDS: Record<string, ModeKind> = {
  default: { risk: 'ask', icon: Hand },
  plan: { risk: 'ask', icon: Maps },
  ask: { risk: 'ask', icon: MessageQuestion },
  'read-only': { risk: 'ask', icon: Eye },
  acceptEdits: { risk: 'act', icon: FileEdit },
  auto: { risk: 'act', icon: Sparkles },
  agent: { risk: 'act', icon: Bot },
  'workspace-write': { risk: 'act', icon: FolderEdit },
  bypassPermissions: { risk: 'danger', icon: ShieldAlert },
  'agent-full-access': { risk: 'danger', icon: ShieldAlert }
}

export function modeKind(modeId: string | undefined): ModeKind {
  return (modeId && MODE_KINDS[modeId]) || { risk: 'other', icon: Bot }
}

/** Legacy chip-label helper kept for callers outside the permission menu. */
export function modeChipLabel(modeId: string | undefined, name: string): string {
  return modeId === 'default' ? 'Ask first' : name
}

const TIER_ICONS: Record<PermissionTierId | 'plan', TermulIcon> = {
  ask: Hand,
  'accept-edits': FileEdit,
  'full-access': ShieldAlert,
  plan: Maps
}

const DISABLED_TIER_PATTERN = /^__disabled__:(ask|accept-edits|full-access)$/

function tierForIcon(modeId: string | undefined): PermissionTierId | 'plan' | null {
  if (!modeId) return null
  const hostTier = hostPermissionTierFromModeId(modeId)
  if (hostTier) return hostTier
  const disabled = DISABLED_TIER_PATTERN.exec(modeId)
  if (disabled) return disabled[1] as PermissionTierId
  if (modeId.toLowerCase().includes('plan')) return 'plan'
  return tierFromRawMode(modeId)
}

/**
 * The permission icon for a tier / plan: hand for ask, file-edit for
 * accept-edits, shield for full-access, map for plan. Falls back to the legacy
 * raw-id map for unknown modes.
 */
export function ModeIcon({
  modeId,
  size = 13,
  className
}: {
  modeId: string | undefined
  size?: number
  className?: string
}): React.JSX.Element {
  const tier = tierForIcon(modeId)
  if (tier) {
    const Icon = TIER_ICONS[tier]
    return (
      <Icon
        size={size}
        aria-hidden="true"
        className={cn(
          'shrink-0',
          tier === 'full-access' ? 'text-warning' : 'text-muted-foreground',
          className
        )}
      />
    )
  }
  const { risk, icon: Icon } = modeKind(modeId)
  return (
    <Icon
      size={size}
      aria-hidden="true"
      className={cn(
        'shrink-0',
        risk === 'danger' ? 'text-warning' : 'text-muted-foreground',
        className
      )}
    />
  )
}

export function PermissionTierIcon({
  tier,
  size = 13,
  className
}: {
  tier: PermissionTierId | 'plan'
  size?: number
  className?: string
}): React.JSX.Element {
  const Icon = TIER_ICONS[tier]
  return (
    <Icon
      size={size}
      aria-hidden="true"
      className={cn(
        'shrink-0',
        tier === 'full-access' ? 'text-warning' : 'text-muted-foreground',
        className
      )}
    />
  )
}

/** True when a raw mode id maps to the full-access tier. */
export function isFullAccessMode(modeId: string | undefined): boolean {
  return tierForIcon(modeId) === 'full-access'
}

/**
 * The permission menu: the same three fixed tiers (Ask for approval → Accept
 * edits → Full access) for every engine, with an optional, separated Plan
 * mode row. A tier
 * the engine cannot express is shown disabled with a short explanation rather
 * than dropped, so the menu never changes shape between models. Up and Down
 * move the focus.
 */
export function ModeMenuList({
  modes,
  selectedId,
  hostFullAccess = false,
  touch,
  onPick,
  rowHandlers
}: {
  modes: readonly SessionMode[]
  selectedId: string | undefined
  /** Host-managed full access is on, so the full-access tier is the selection. */
  hostFullAccess?: boolean
  touch: boolean
  onPick: (modeId: string) => void
  /** Extra per-row handlers (touch tap detection on mobile). */
  rowHandlers?: (modeId: string) => React.ButtonHTMLAttributes<HTMLButtonElement>
}): React.JSX.Element {
  const tiers = resolvePermissionTierOptions(modes)
  const plan = resolvePlanModeOption(modes)
  const selection = resolvePermissionSelection(modes, selectedId, hostFullAccess)
  const selectedTier = selection?.kind === 'tier' ? selection.tier : null
  const planSelected = selection?.kind === 'plan'
  const uid = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const t = useT()

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const list = listRef.current
    if (!list) return
    const rows = Array.from(list.querySelectorAll<HTMLButtonElement>('[data-mode-id]')).filter(
      (row) => !row.disabled
    )
    const index = rows.indexOf(event.currentTarget)
    if (index < 0) return
    event.preventDefault()
    const next = event.key === 'ArrowDown' ? index + 1 : index - 1
    rows[(next + rows.length) % rows.length]?.focus()
  }

  return (
    <div
      ref={listRef}
      data-testid="mode-chip-options"
      className="max-h-[min(28rem,70vh)] overflow-y-auto overscroll-contain"
    >
      <fieldset aria-labelledby={`${uid}-tiers`} className="min-w-0">
        <div id={`${uid}-tiers`} className={PICKER_LABEL}>
          Permission mode
        </div>
        {tiers.map((option) => {
          const selected = option.enabled && option.id === selectedTier
          const description = option.enabled ? option.description : option.disabledReason
          const rawModeId = option.enabled
            ? (option.rawModeId ?? (option.hostManaged ? hostPermissionModeId(option.id) : null))
            : null
          return (
            <button
              key={option.id}
              type="button"
              data-tier={option.id}
              data-enabled={option.enabled ? 'true' : 'false'}
              data-host-full-access={option.hostFullAccess ? 'true' : undefined}
              data-host-managed={option.hostManaged ? 'true' : undefined}
              data-mode-id={rawModeId ?? undefined}
              disabled={!option.enabled}
              aria-pressed={selected}
              onClick={() => {
                if (rawModeId) onPick(rawModeId)
              }}
              onKeyDown={option.enabled ? onKeyDown : undefined}
              {...(option.enabled && rawModeId ? rowHandlers?.(rawModeId) : {})}
              className={cn(
                'flex w-full items-start gap-2 rounded-md px-2 text-left',
                'transition-colors duration-150 ease-out',
                option.enabled
                  ? 'hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus-ring'
                  : 'cursor-not-allowed opacity-50',
                touch ? 'min-h-11 py-2.5' : 'py-1.5',
                selected && PICKER_ROW_SELECTED_BOX
              )}
            >
              <PermissionTierIcon
                tier={option.id}
                size={16}
                className={option.enabled ? undefined : 'opacity-70'}
              />
              <span className="flex min-w-0 flex-1 flex-col text-xs leading-4">
                <span className="truncate text-foreground">{option.label}</span>
                {description ? <span className="text-muted-foreground">{description}</span> : null}
              </span>
            </button>
          )
        })}
      </fieldset>
      {plan ? (
        <fieldset aria-label={t('Plan mode')} className="min-w-0">
          <div aria-hidden="true" className="mx-1 my-1 h-[0.5px] bg-border" />
          <button
            type="button"
            data-mode-id={plan.rawModeId}
            aria-pressed={planSelected}
            onClick={() => onPick(plan.rawModeId)}
            onKeyDown={onKeyDown}
            {...rowHandlers?.(plan.rawModeId)}
            className={cn(
              'flex w-full items-start gap-2 rounded-md px-2 text-left',
              'transition-colors duration-150 ease-out',
              'hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus-ring',
              touch ? 'min-h-11 py-2.5' : 'py-1.5',
              planSelected && PICKER_ROW_SELECTED_BOX
            )}
          >
            <PermissionTierIcon tier="plan" size={16} />
            <span className="flex min-w-0 flex-1 flex-col text-xs leading-4">
              <span className="truncate text-foreground">{plan.label}</span>
              <span className="text-muted-foreground">{plan.description}</span>
            </span>
          </button>
        </fieldset>
      ) : null}
    </div>
  )
}
