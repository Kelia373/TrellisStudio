import { BotAvatar } from '@/components/bots/BotAvatar'
import type { BotView } from '@/lib/bots-api'
import { cn } from '@/lib/utils'

export interface BotGroupAvatarStackProps {
  groupId: string
  groupName: string
  /** Member slugs in group member order. */
  memberSlugs: readonly string[]
  /** Bots currently known to the renderer; missing members fall back to their slug. */
  botsBySlug: ReadonlyMap<string, BotView>
  className?: string
}

type StackLayout = 'empty' | 'single' | 'diagonal' | 'triangle' | 'overflow'

function layoutFor(count: number): StackLayout {
  if (count === 0) return 'empty'
  if (count === 1) return 'single'
  if (count === 2) return 'diagonal'
  if (count === 3) return 'triangle'
  return 'overflow'
}

const SMALL_AVATAR_CLASS = 'size-3.5 rounded-[4px] ring-[0.5px] shadow-none ring-foreground/[0.14]'

/**
 * Group identity in the Bots rail: one avatar alone, two across a diagonal,
 * three in a triangle, and from four on a triangle plus the total member
 * count in the lower-right corner (`+N`). Unknown/deleted member bots still
 * render their deterministic slug avatar; a memberless group keeps its
 * monogram tile.
 */
export function BotGroupAvatarStack({
  groupId,
  groupName,
  memberSlugs,
  botsBySlug,
  className
}: BotGroupAvatarStackProps): React.JSX.Element {
  const layout = layoutFor(memberSlugs.length)
  const shown = memberSlugs.slice(0, 3)
  const avatar = (slug: string, index: number, wrapperClass: string): React.JSX.Element => {
    const member = botsBySlug.get(slug)
    return (
      <span
        key={`${slug}:${index}`}
        data-avatar-slot
        className={cn('absolute inline-flex', wrapperClass)}
      >
        <BotAvatar avatar={member?.avatar} seed={slug} size="sm" className={SMALL_AVATAR_CLASS} />
      </span>
    )
  }

  return (
    <span
      aria-hidden="true"
      data-testid={`group-avatar-stack-${groupId}`}
      data-avatar-layout={layout}
      className={cn('relative inline-flex size-6 shrink-0 items-center justify-center', className)}
    >
      {layout === 'empty' ? (
        <span
          data-avatar-layout="empty-monogram"
          className="flex size-5 items-center justify-center rounded-md bg-foreground/[0.08] text-2xs font-medium text-secondary-foreground"
        >
          {groupName.slice(0, 1).toUpperCase()}
        </span>
      ) : null}

      {layout === 'single' && shown.length > 0
        ? avatar(shown[0], 0, 'inset-0 items-center justify-center')
        : null}

      {layout === 'diagonal'
        ? shown.map((slug, index) =>
            avatar(slug, index, index === 0 ? 'left-0 top-0 z-10' : 'right-0 bottom-0 z-20')
          )
        : null}

      {layout === 'triangle' || layout === 'overflow'
        ? shown.map((slug, index) => {
            const wrapper =
              index === 0
                ? 'left-1/2 top-0 z-10 -translate-x-1/2'
                : index === 1
                  ? 'bottom-0 left-0 z-20'
                  : 'bottom-0 right-0 z-30'
            return avatar(slug, index, wrapper)
          })
        : null}

      {layout === 'overflow' ? (
        <span
          data-testid="group-avatar-overflow"
          className="absolute right-0 bottom-0 z-40 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full border border-border bg-card px-0.5 text-4xs font-semibold text-secondary-foreground shadow-2xs tabular-nums"
        >
          +{memberSlugs.length}
        </span>
      ) : null}
    </span>
  )
}
