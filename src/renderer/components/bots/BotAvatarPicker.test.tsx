import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BOT_AVATAR_BACKGROUNDS,
  BOT_AVATAR_PRESET_SEEDS,
  decodeBotAvatar,
  encodeBotAvatar
} from '@/lib/bot-avatar'
import { BotAvatarPicker } from './BotAvatarPicker'

afterEach(() => {
  cleanup()
})

describe('BotAvatarPicker', () => {
  it('opens the popover, lets the user pick a preset character, change background, and shuffle', () => {
    const initial = encodeBotAvatar({
      style: 'thumbs',
      seed: BOT_AVATAR_PRESET_SEEDS[0],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })
    const onChange = vi.fn()

    render(<BotAvatarPicker value={initial} fallbackSeed="dev" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Customize bot avatar' }))

    // Popover shows Shuffle, character presets, and background swatches.
    expect(screen.getByRole('button', { name: /Shuffle/ })).toBeTruthy()
    expect(
      screen.getByRole('button', { name: `Choose character ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    ).toBeTruthy()

    // Selecting a preset character preserves the current background color.
    fireEvent.click(
      screen.getByRole('button', { name: `Choose character ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    )
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(decodeBotAvatar(onChange.mock.calls[0][0], 'dev')).toEqual({
      style: 'thumbs',
      seed: BOT_AVATAR_PRESET_SEEDS[1],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })

    // Selecting a background swatch preserves the current seed and updates bg.
    const mint = BOT_AVATAR_BACKGROUNDS[2]
    fireEvent.click(screen.getByRole('button', { name: `Background ${mint.label}` }))
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(decodeBotAvatar(onChange.mock.calls[1][0], 'dev')).toEqual({
      style: 'thumbs',
      seed: BOT_AVATAR_PRESET_SEEDS[0],
      bg: mint.hex
    })

    // Shuffling emits a new seed distinct from the current one.
    fireEvent.click(screen.getByRole('button', { name: /Shuffle/ }))
    expect(onChange).toHaveBeenCalledTimes(3)
    const shuffled = decodeBotAvatar(onChange.mock.calls[2][0], 'dev')
    expect(shuffled.seed).not.toBe(BOT_AVATAR_PRESET_SEEDS[0])
    expect(shuffled.bg).toBe(BOT_AVATAR_BACKGROUNDS[0].hex)
  })
})
