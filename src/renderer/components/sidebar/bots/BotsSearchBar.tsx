import { X } from '@/components/icons'
import { FIELD_FOCUS_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'

export interface BotsSearchBarProps {
  query: string
  onQueryChange: (query: string) => void
  onClose: () => void
}

/** The Rail filter field opened by the section's search toggle. */
export function BotsSearchBar({
  query,
  onQueryChange,
  onClose
}: BotsSearchBarProps): React.JSX.Element {
  return (
    <div className="relative px-2 pb-1">
      <input
        aria-label="Filter the bots"
        type="text"
        value={query}
        placeholder="Search bots"
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          onQueryChange('')
          onClose()
        }}
        className={cn(
          'h-6 w-full rounded border border-field-border bg-card px-1.5 pr-6 text-xs text-foreground placeholder:text-muted-foreground pointer-coarse:text-base',
          FIELD_FOCUS_CLASS
        )}
      />
      {query ? (
        <button
          type="button"
          aria-label="Clear the search"
          className="absolute top-1/2 right-3 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
          onClick={() => onQueryChange('')}
        >
          <X size={12} />
        </button>
      ) : null}
    </div>
  )
}
