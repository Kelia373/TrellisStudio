import { ArrowDown, Check } from '@/components/icons'
import { RailTooltip } from '@/components/shell/rail-button'
import { RAIL_SECTION_BUTTON_CLASS } from '@/components/sidebar/rail-section-header'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { BOTS_SORT_OPTIONS, type BotsSortMode } from './bots-sort'

export interface BotsSortMenuProps {
  value: BotsSortMode
  onChange: (mode: BotsSortMode) => void
}

/** Compact menu button that chooses the merged Bots list's ordering. */
export function BotsSortMenu({ value, onChange }: BotsSortMenuProps): React.JSX.Element {
  return (
    <DropdownMenu>
      <RailTooltip label="Sort bots">
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={RAIL_SECTION_BUTTON_CLASS}
            aria-label="Sort bots"
            data-testid="bots-sort-menu"
          >
            <ArrowDown size={12} />
          </button>
        </DropdownMenuTrigger>
      </RailTooltip>
      <DropdownMenuContent align="end" className="w-48">
        {BOTS_SORT_OPTIONS.map((option) => (
          <DropdownMenuItem
            key={option.value}
            data-testid={`bots-sort-${option.value}`}
            onSelect={() => onChange(option.value)}
          >
            {option.value === value ? (
              <Check size={12} className="mr-2 shrink-0" />
            ) : (
              <span aria-hidden="true" className="mr-2 size-3 shrink-0" />
            )}
            {option.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
