import { useMemo, useState } from 'react'
import { Check, Search, X } from '@/components/icons'
import { FOCUS_RING_CLASS, QUIET_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { useT } from '@/lib/i18n'
import { getColorThemeDefinition, THEME_PICKER_ROWS, type ThemePickerRow } from '@/lib/themes'
import { cn } from '@/lib/utils'

type ThemeVariantFilter = 'all' | 'dark' | 'light'

/** Compact palette preview pill used in both the collapsed row and inline picker cards. */
export function ThemePaletteChip({ themeId }: { themeId: string }): React.JSX.Element {
  const palette = getColorThemeDefinition(themeId).dark.palette
  const dots = [palette.primary, palette.accent, palette.success]
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border/80 px-1.5"
      style={{ backgroundColor: palette.neutral }}
    >
      {dots.map((color, index) => (
        <span
          key={`${themeId}-${index}-${color}`}
          className="size-2 rounded-full"
          style={{ backgroundColor: color }}
        />
      ))}
    </span>
  )
}

interface InlineThemePickerProps {
  activeThemeId: string
  onSelect: (themeId: string) => void
}

/**
 * In-place theme selector for Settings → Preferences. Clicking any theme card
 * applies and persists it immediately without closing Settings or losing scroll
 * context.
 */
export function InlineThemePicker({
  activeThemeId,
  onSelect
}: InlineThemePickerProps): React.JSX.Element {
  const t = useT()
  const [query, setQuery] = useState('')
  const [variant, setVariant] = useState<ThemeVariantFilter>('all')

  const filtered = useMemo<ThemePickerRow[]>(() => {
    const normalized = query.trim().toLowerCase()
    return THEME_PICKER_ROWS.filter((row) => {
      if (variant !== 'all' && row.variant !== variant) return false
      if (!normalized) return true
      return (
        row.label.toLowerCase().includes(normalized) ||
        row.familyId.toLowerCase().includes(normalized) ||
        row.themeId.toLowerCase().includes(normalized)
      )
    })
  }, [query, variant])

  const filterButtons: ReadonlyArray<{ value: ThemeVariantFilter; label: string }> = [
    { value: 'all', label: t('All') },
    { value: 'dark', label: t('Dark') },
    { value: 'light', label: t('Light') }
  ]

  return (
    <div data-testid="inline-theme-picker" className="flex flex-col gap-2.5 bg-muted/25 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[160px] flex-1">
          <Search
            size={13}
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('Search themes…')}
            aria-label={t('Search themes')}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className={cn(
              'h-7 w-full rounded-md border-[0.5px] border-field-border bg-card pl-7 pr-7 text-xs text-foreground placeholder:text-muted-foreground',
              'pointer-coarse:h-11 pointer-coarse:text-base',
              FOCUS_RING_CLASS
            )}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('Clear search')}
              className={cn(
                QUIET_ICON_BUTTON_CLASS,
                'absolute right-0.5 top-1/2 flex size-6 -translate-y-1/2'
              )}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <fieldset
          aria-label={t('Theme appearance')}
          className="inline-flex h-7 items-center rounded-md border-0 bg-muted p-0.5"
        >
          {filterButtons.map((item) => {
            const active = variant === item.value
            return (
              <button
                key={item.value}
                type="button"
                aria-pressed={active}
                onClick={() => setVariant(item.value)}
                className={cn(
                  'h-6 rounded px-2 text-xs font-medium transition-colors duration-150 ease-out',
                  active
                    ? 'bg-card text-foreground shadow-control'
                    : 'text-muted-foreground hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                {item.label}
              </button>
            )
          })}
        </fieldset>
      </div>

      {filtered.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted-foreground">{t('No themes match.')}</p>
      ) : (
        <div
          role="listbox"
          aria-label={t('Themes')}
          className="grid max-h-[268px] grid-cols-1 gap-1.5 overflow-y-auto overscroll-contain pr-0.5 sm:grid-cols-2"
        >
          {filtered.map((row) => {
            const selected = row.themeId === activeThemeId
            return (
              <button
                key={row.themeId}
                type="button"
                role="option"
                aria-selected={selected}
                data-testid={`inline-theme-option-${row.themeId}`}
                onClick={() => onSelect(row.themeId)}
                className={cn(
                  'flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors duration-150 ease-out pointer-coarse:min-h-11',
                  selected
                    ? 'bg-foreground/[0.06] text-foreground ring-1 ring-inset ring-foreground/[0.14]'
                    : 'bg-card/80 text-secondary-foreground ring-1 ring-inset ring-border/70 hover:bg-foreground/[0.04] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                <ThemePaletteChip themeId={row.themeId} />
                <span className="min-w-0 flex-1 truncate font-medium" data-i18n-ignore="true">
                  {row.label}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {row.variant === 'dark' ? t('Dark') : t('Light')}
                </span>
                {selected && (
                  <Check
                    size={13}
                    className="shrink-0 text-primary"
                    aria-label={t('Currently applied')}
                  />
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
