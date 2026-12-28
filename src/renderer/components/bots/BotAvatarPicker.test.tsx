import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BOT_AVATAR_BACKGROUNDS,
  BOT_AVATAR_PRESET_SEEDS,
  decodeBotAvatar,
  encodeBotAvatar,
  presetSeedsForStyle
} from '@/lib/bot-avatar'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { BotAvatarPicker } from './BotAvatarPicker'

beforeEach(() => {
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

afterEach(() => {
  cleanup()
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

describe('BotAvatarPicker', () => {
  it('opens the popover, switches styles, picks curated presets, changes background, and shuffles', () => {
    const initial = encodeBotAvatar({
      style: 'bottts',
      seed: BOT_AVATAR_PRESET_SEEDS[0],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })
    const onChange = vi.fn()

    render(<BotAvatarPicker value={initial} fallbackSeed="dev" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Customize bot avatar' }))

    // Popover shows Shuffle, style switcher, character presets, and background swatches.
    expect(screen.getByRole('group', { name: 'Avatar style' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Shuffle/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Robots' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'People' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Pixel' })).toHaveAttribute('aria-pressed', 'false')
    expect(
      screen.getByRole('button', { name: `Choose character ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    ).toBeTruthy()

    // Selecting a preset character preserves the current style and background color.
    fireEvent.click(
      screen.getByRole('button', { name: `Choose character ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    )
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(decodeBotAvatar(onChange.mock.calls[0][0], 'dev')).toEqual({
      style: 'bottts',
      seed: BOT_AVATAR_PRESET_SEEDS[1],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })

    // Switching style maps the active preset slot to the target style's curated preset.
    fireEvent.click(screen.getByRole('button', { name: 'People' }))
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(decodeBotAvatar(onChange.mock.calls[1][0], 'dev')).toEqual({
      style: 'open-peeps',
      seed: presetSeedsForStyle('open-peeps')[0],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })

    // Selecting a background swatch preserves the current style and seed while updating bg.
    const mint = BOT_AVATAR_BACKGROUNDS[2]
    fireEvent.click(screen.getByRole('button', { name: `Background ${mint.label}` }))
    expect(onChange).toHaveBeenCalledTimes(3)
    expect(decodeBotAvatar(onChange.mock.calls[2][0], 'dev')).toEqual({
      style: 'bottts',
      seed: BOT_AVATAR_PRESET_SEEDS[0],
      bg: mint.hex
    })

    // Shuffling emits a new seed distinct from the current one.
    fireEvent.click(screen.getByRole('button', { name: /Shuffle/ }))
    expect(onChange).toHaveBeenCalledTimes(4)
    const shuffled = decodeBotAvatar(onChange.mock.calls[3][0], 'dev')
    expect(shuffled.style).toBe('bottts')
    expect(shuffled.seed).not.toBe(BOT_AVATAR_PRESET_SEEDS[0])
    expect(shuffled.bg).toBe(BOT_AVATAR_BACKGROUNDS[0].hex)
  })

  it('localizes accessibility labels in zh-CN while keeping English in en', () => {
    const initial = encodeBotAvatar({
      style: 'bottts',
      seed: BOT_AVATAR_PRESET_SEEDS[0],
      bg: BOT_AVATAR_BACKGROUNDS[0].hex
    })

    useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    render(<BotAvatarPicker value={initial} fallbackSeed="dev" onChange={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: '自定义 bot 头像' })
    expect(trigger).toHaveAttribute('title', '自定义 bot 头像')
    fireEvent.click(trigger)

    expect(screen.getByRole('group', { name: '头像风格' })).toBeTruthy()
    expect(
      screen.getByRole('button', { name: `选择造型 ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    ).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Avatar style' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: `Choose character ${BOT_AVATAR_PRESET_SEEDS[1]}` })
    ).toBeNull()
  })
})
