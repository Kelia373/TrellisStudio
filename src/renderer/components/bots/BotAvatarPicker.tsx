/**
 * Interactive popover picker for customizing a bot's DiceBear Thumbs avatar:
 * shuffle a fresh character seed, pick from curated presets, or change the
 * soft background color. Emits an encoded `bot.json.avatar` string on each
 * pick for instant preview and persistence.
 */

import { useMemo, useState } from 'react'
import { Check, Palette, Shuffle } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  BOT_AVATAR_BACKGROUNDS,
  BOT_AVATAR_PRESET_SEEDS,
  type BotAvatarSpec,
  decodeBotAvatar,
  encodeBotAvatar,
  randomAvatarSeed
} from '@/lib/bot-avatar'
import { cn } from '@/lib/utils'
import { BotAvatar, type BotAvatarSize } from './BotAvatar'

export interface BotAvatarPickerProps {
  /** Current encoded `bot.json.avatar` string. */
  value?: string | null
  /** Deterministic fallback seed (typically `bot.slug` or draft name). */
  fallbackSeed: string
  /** Trigger avatar size (defaults to 44px `lg` for the dialog header card). */
  size?: BotAvatarSize
  disabled?: boolean
  /** Called immediately with the newly encoded avatar string. */
  onChange: (encoded: string) => void
}

export function BotAvatarPicker({
  value,
  fallbackSeed,
  size = 'lg',
  disabled = false,
  onChange
}: BotAvatarPickerProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const current = useMemo(() => decodeBotAvatar(value, fallbackSeed), [value, fallbackSeed])

  const emit = (next: BotAvatarSpec): void => {
    onChange(encodeBotAvatar(next))
  }

  const handleShuffle = (): void => {
    emit({ ...current, seed: randomAvatarSeed(current.seed) })
  }

  const handleSelectSeed = (seed: string): void => {
    emit({ ...current, seed })
  }

  const handleSelectBg = (hex: string): void => {
    emit({ ...current, bg: hex })
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="Customize bot avatar"
          title="Customize bot avatar"
          className={cn(
            'group/avatar relative inline-flex shrink-0 cursor-pointer rounded-xl',
            'transition-opacity duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60',
            FOCUS_RING_CLASS
          )}
        >
          <BotAvatar spec={current} seed={fallbackSeed} size={size} />
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl',
              'bg-overlay/50 text-primary-foreground opacity-0 transition-opacity duration-150 ease-out',
              'group-hover/avatar:opacity-100 group-focus-visible/avatar:opacity-100',
              open && 'opacity-100'
            )}
          >
            <Palette size={14} />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-md"
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5">
            <BotAvatar spec={current} seed={fallbackSeed} size="lg" />
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-foreground">Avatar</div>
              <div className="text-xs text-muted-foreground">Pick a look and color</div>
            </div>
            <Button type="button" size="xs" variant="secondary" onClick={handleShuffle}>
              <Shuffle size={12} /> Shuffle
            </Button>
          </div>

          <div className="h-[0.5px] bg-border" />

          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-medium text-muted-foreground">Character</div>
            <div className="grid grid-cols-6 gap-1.5">
              {BOT_AVATAR_PRESET_SEEDS.map((presetSeed) => {
                const selected = current.seed === presetSeed
                return (
                  <button
                    key={presetSeed}
                    type="button"
                    aria-label={`Choose character ${presetSeed}`}
                    aria-pressed={selected}
                    onClick={() => handleSelectSeed(presetSeed)}
                    className={cn(
                      'flex items-center justify-center rounded-lg p-1 transition-colors duration-150 ease-out',
                      'hover:bg-foreground/[0.06]',
                      selected && 'bg-foreground/10 ring-1 ring-focus-ring',
                      FOCUS_RING_CLASS
                    )}
                  >
                    <BotAvatar
                      spec={{ style: 'thumbs', seed: presetSeed, bg: current.bg }}
                      seed={presetSeed}
                      size="md"
                    />
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="text-xs font-medium text-muted-foreground">Background</div>
            <div className="grid grid-cols-5 gap-1.5">
              {BOT_AVATAR_BACKGROUNDS.map((option) => {
                const selected = current.bg.toLowerCase() === option.hex.toLowerCase()
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-label={`Background ${option.label}`}
                    aria-pressed={selected}
                    onClick={() => handleSelectBg(option.hex)}
                    className={cn(
                      'flex h-7 w-full items-center justify-center rounded-md border border-border/60',
                      'transition-colors duration-150 ease-out',
                      selected && 'ring-2 ring-focus-ring ring-offset-1 ring-offset-popover',
                      FOCUS_RING_CLASS
                    )}
                    style={{ backgroundColor: option.hex }}
                  >
                    {selected ? (
                      <Check size={12} aria-hidden="true" className="text-warning-foreground" />
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
