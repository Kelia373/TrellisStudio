import type { ReactNode } from 'react'
import { isFullAccessMode, ModeIcon } from '@/components/chat/mode-menu'
import { SheetGroup, SheetRow, SheetSwitchRow } from '@/components/ui/mobile-sheet'
import type { SessionModeState } from '@/lib/acp-api'
import {
  hostPermissionModeId,
  resolvePermissionSelection,
  resolvePermissionTierOptions,
  resolvePlanModeOption
} from '@/lib/agents/permission-tiers'
import { cn } from '@/lib/utils'
import type { ChoiceSection } from '../SelectorOptionRows'
import { useOptimisticSwitch } from '../use-option-values'

export interface ModeControl {
  modes: SessionModeState
  displayValue: string | undefined
  /** Host-managed full-access switch is on for this session. */
  hostFullAccess?: boolean
  onPick: (modeId: string) => void
}

export type SheetOption = ChoiceSection & { glyph?: (value: string) => ReactNode }

const PHONE_LABELS: Record<string, string> = {
  thinking: 'Effort',
  context: 'Context window',
  fast: 'Fast'
}

/** The sheet route key of an option's choices, as its row's `subview`. */
export const optionRouteKey = (id: string): string => `option:${id}`

const modeGlyph = (value: string): ReactNode => <ModeIcon modeId={value} size={16} />

export function sheetOptions(
  edit: readonly ChoiceSection[],
  rest: readonly ChoiceSection[],
  mode: ModeControl | null
): SheetOption[] {
  const find = (id: string): SheetOption | null => edit.find((s) => s.id === id) ?? null
  const rawModes = mode?.modes.availableModes ?? []
  const tiers = resolvePermissionTierOptions(rawModes)
  const plan = resolvePlanModeOption(rawModes)
  const selection = mode
    ? resolvePermissionSelection(rawModes, mode.displayValue, mode.hostFullAccess)
    : null
  const selectedValue = selection
    ? selection.kind === 'tier'
      ? selection.rawModeId
      : selection.plan.rawModeId
    : mode?.displayValue
  const modeOption: SheetOption | null = mode
    ? {
        kind: 'radio',
        id: 'mode',
        label: 'Permission mode',
        value: selectedValue,
        choices: [
          ...tiers.map((option) => {
            const value = option.enabled
              ? (option.rawModeId ?? (option.hostManaged ? hostPermissionModeId(option.id) : null))
              : null
            return option.enabled && value
              ? {
                  value,
                  name: option.label,
                  description: option.description
                }
              : {
                  value: `__disabled__:${option.id}`,
                  name: option.label,
                  description: option.disabledReason,
                  unavailable: true
                }
          }),
          ...(plan
            ? [{ value: plan.rawModeId, name: plan.label, description: plan.description }]
            : [])
        ],
        onPick: mode.onPick,
        glyph: modeGlyph
      }
    : null
  return [find('thinking'), modeOption, find('fast'), find('context'), ...rest]
    .filter((option): option is SheetOption => option !== null)
    .map((option) => ({ ...option, label: PHONE_LABELS[option.id] ?? option.label }))
}

function ToggleRow({
  option,
  disabled
}: {
  option: Extract<SheetOption, { kind: 'toggle' }>
  disabled: boolean
}): React.JSX.Element {
  const [on, toggle] = useOptimisticSwitch(option.checked, option.onToggle)
  return (
    <SheetSwitchRow
      title={option.label}
      checked={on}
      disabled={disabled}
      onCheckedChange={toggle}
      testId={`sheet-option-${option.id}`}
    />
  )
}

export function OptionsCard({
  options,
  disabled,
  onOpen
}: {
  options: readonly SheetOption[]
  disabled: boolean
  onOpen: (id: string) => void
}): React.JSX.Element | null {
  if (options.length === 0) return null
  return (
    <SheetGroup>
      {options.map((option) => {
        if (option.kind === 'toggle') {
          return <ToggleRow key={option.id} option={option} disabled={disabled} />
        }
        const current = option.choices.find((choice) => choice.value === option.value)
        const isMode = option.id === 'mode'
        const risky = isMode && current ? isFullAccessMode(current.value) : false
        return (
          <SheetRow
            key={option.id}
            title={option.label}
            value={
              current ? (
                <span className={cn('flex min-w-0 items-center gap-1.5', risky && 'text-warning')}>
                  {option.glyph?.(current.value)}
                  <span className="truncate">{current.name}</span>
                </span>
              ) : undefined
            }
            accessory="chevron"
            subview={optionRouteKey(option.id)}
            disabled={disabled}
            onSelect={() => onOpen(option.id)}
          />
        )
      })}
    </SheetGroup>
  )
}

export function ChoiceList({
  option,
  disabled,
  onDone
}: {
  option: Extract<SheetOption, { kind: 'radio' }>
  disabled: boolean
  onDone: () => void
}): React.JSX.Element {
  return (
    <div role="radiogroup" aria-label={option.label}>
      <SheetGroup>
        {option.choices.map((choice) => (
          <SheetRow
            key={choice.value}
            role="radio"
            icon={option.glyph?.(choice.value)}
            title={choice.name}
            subtitle={choice.description}
            accessory="check"
            selected={choice.value === option.value}
            disabled={disabled || choice.unavailable}
            onSelect={() => {
              if (choice.value !== option.value) option.onPick(choice.value)
              onDone()
            }}
          />
        ))}
      </SheetGroup>
    </div>
  )
}
