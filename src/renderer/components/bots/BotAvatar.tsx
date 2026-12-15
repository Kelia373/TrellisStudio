/**
 * Pure presentational Bot avatar powered by DiceBear Thumbs.
 *
 * Accepts either an encoded `bot.json.avatar` string + deterministic `seed`
 * fallback, or a direct `BotAvatarSpec` (for picker previews).
 */

import { useMemo } from 'react'
import { type BotAvatarSpec, botAvatarDataUri, decodeBotAvatar } from '@/lib/bot-avatar'
import { cn } from '@/lib/utils'

export type BotAvatarSize = 'sm' | 'md' | 'lg' | 'xl'

const SIZE_CLASSES: Record<BotAvatarSize, string> = {
  sm: 'size-6 rounded-md',
  md: 'size-8 rounded-lg',
  lg: 'size-11 rounded-xl',
  xl: 'size-14 rounded-2xl'
}

export interface BotAvatarProps {
  /** Encoded `bot.json.avatar` string; falls back deterministically to `seed`. */
  avatar?: string | null
  /** Fallback seed (typically `bot.slug`) used when `avatar` is absent or invalid. */
  seed: string
  /** Optional direct spec override (used by picker thumbnails). */
  spec?: BotAvatarSpec
  /** Visual size token matching the app's radius ladder. */
  size?: BotAvatarSize
  /** Accessible label when the avatar stands alone; empty keeps it decorative. */
  label?: string
  className?: string
}

export function BotAvatar({
  avatar,
  seed,
  spec,
  size = 'md',
  label,
  className
}: BotAvatarProps): React.JSX.Element {
  const resolved = useMemo(() => spec ?? decodeBotAvatar(avatar, seed), [avatar, seed, spec])
  const src = useMemo(() => botAvatarDataUri(resolved), [resolved])

  return (
    <span
      data-testid="bot-avatar"
      data-avatar-seed={resolved.seed}
      data-avatar-bg={resolved.bg}
      aria-hidden={label ? undefined : true}
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden select-none',
        'ring-1 ring-inset ring-foreground/[0.08] shadow-2xs',
        SIZE_CLASSES[size],
        className
      )}
    >
      <img src={src} alt={label ?? ''} draggable={false} className="size-full object-cover" />
    </span>
  )
}
