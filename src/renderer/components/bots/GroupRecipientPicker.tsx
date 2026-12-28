import type { GroupRecipientPreference, GroupRecipientPreview } from '@/lib/bot-group-recipients'
import type { BotGroup } from '@/lib/bot-groups-api'
import { cn } from '@/lib/utils'

export interface GroupRecipientPickerProps {
  group: BotGroup
  bots: readonly { slug: string; name: string }[]
  preference: GroupRecipientPreference
  preview: GroupRecipientPreview
  onChange: (next: GroupRecipientPreference) => void
}

function modeLabel(mode: GroupRecipientPreview['mode']): string {
  if (mode === 'all') return 'All members preview:'
  if (mode === 'selected') return 'Default + @mentions preview:'
  return 'Only @mentions preview:'
}

export function GroupRecipientPicker({
  group,
  bots,
  preference,
  preview,
  onChange
}: GroupRecipientPickerProps): React.JSX.Element {
  const memberNames = new Map(bots.map((bot) => [bot.slug, bot.name]))
  const memberSlugs = new Set(group.members.map((member) => member.botSlug))
  const staleSelected = preference.selected.filter((slug) => !memberSlugs.has(slug))

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-2xs font-medium text-secondary-foreground">Default recipients</span>
        <button
          type="button"
          data-testid="recipient-mode-mentions"
          aria-pressed={preference.mode === 'mentions'}
          onClick={() => onChange({ ...preference, mode: 'mentions' })}
          className={cn(
            'rounded-full border-[0.5px] px-2 py-0.5 text-2xs transition-colors',
            preference.mode === 'mentions'
              ? 'border-foreground/25 bg-foreground/10 text-foreground'
              : 'border-border bg-background text-secondary-foreground hover:bg-foreground/[0.04]'
          )}
        >
          Only @mentions
        </button>
        <button
          type="button"
          data-testid="recipient-mode-all"
          aria-pressed={preference.mode === 'all'}
          onClick={() => onChange({ ...preference, mode: 'all' })}
          className={cn(
            'rounded-full border-[0.5px] px-2 py-0.5 text-2xs transition-colors',
            preference.mode === 'all'
              ? 'border-foreground/25 bg-foreground/10 text-foreground'
              : 'border-border bg-background text-secondary-foreground hover:bg-foreground/[0.04]'
          )}
        >
          All members
        </button>
        {group.members.map((member) => {
          const active =
            preference.mode === 'selected' && preference.selected.includes(member.botSlug)
          return (
            <button
              key={`recipient-${member.botSlug}`}
              type="button"
              data-testid={`recipient-toggle-${member.botSlug}`}
              aria-pressed={active}
              onClick={() => {
                if (preference.mode === 'selected') {
                  onChange({
                    mode: 'selected',
                    selected: active
                      ? preference.selected.filter((slug) => slug !== member.botSlug)
                      : [...preference.selected, member.botSlug]
                  })
                } else {
                  onChange({ mode: 'selected', selected: [member.botSlug] })
                }
              }}
              className={cn(
                'rounded-full border-[0.5px] px-2 py-0.5 text-2xs transition-colors',
                active
                  ? 'border-foreground/25 bg-foreground/10 text-foreground'
                  : 'border-border bg-background text-secondary-foreground hover:bg-foreground/[0.04]'
              )}
            >
              @{member.botSlug}
            </button>
          )
        })}
        {preference.mode === 'selected'
          ? staleSelected.map((slug) => (
              <button
                key={`recipient-stale-${slug}`}
                type="button"
                data-testid={`recipient-remove-stale-${slug}`}
                onClick={() =>
                  onChange({
                    ...preference,
                    selected: preference.selected.filter((item) => item !== slug)
                  })
                }
                className="rounded-full border-[0.5px] border-destructive/40 bg-destructive/[0.06] px-2 py-0.5 text-2xs text-destructive"
              >
                @{slug} (removed) ×
              </button>
            ))
          : null}
      </div>
      <div
        data-testid="group-recipient-preview"
        data-recipient-mode={preview.mode}
        className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
      >
        <span>{modeLabel(preview.mode)}</span>
        {preview.targets.length > 0 ? (
          preview.targets.map((slug) => (
            <span
              key={`preview-${slug}`}
              data-testid={`recipient-preview-${slug}`}
              className="rounded-full bg-foreground/[0.06] px-1.5 py-0.5 text-secondary-foreground"
            >
              @{slug}
              {memberNames.get(slug) ? (
                <span className="text-muted-foreground"> {memberNames.get(slug)}</span>
              ) : null}
            </span>
          ))
        ) : (
          <span>No one</span>
        )}
        {preview.error ? (
          <span role="alert" data-testid="group-recipient-error" className="text-destructive">
            {preview.error}
          </span>
        ) : null}
      </div>
    </div>
  )
}
