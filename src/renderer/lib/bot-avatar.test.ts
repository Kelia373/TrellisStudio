import { describe, expect, it } from 'vitest'
import {
  BOT_AVATAR_BACKGROUNDS,
  BOT_AVATAR_PRESET_SEEDS,
  BOT_AVATAR_PRESET_SEEDS_BY_STYLE,
  BOT_AVATAR_STYLES,
  botAvatarDataUri,
  DEFAULT_BOT_AVATAR_STYLE,
  decodeBotAvatar,
  defaultBotAvatar,
  encodeBotAvatar,
  normalizeAvatarBg,
  presetSeedsForStyle,
  randomAvatarSeed,
  renderBotAvatarSvg
} from './bot-avatar'

describe('bot-avatar', () => {
  it('provides 10 dual-theme calibrated backgrounds and 12 curated presets per style', () => {
    expect(BOT_AVATAR_BACKGROUNDS).toHaveLength(10)
    const uniqueHex = new Set(BOT_AVATAR_BACKGROUNDS.map((bg) => bg.hex))
    expect(uniqueHex.size).toBe(10)
    for (const bg of BOT_AVATAR_BACKGROUNDS) {
      expect(normalizeAvatarBg(bg.hex)).toBe(bg.hex)
    }

    expect(BOT_AVATAR_STYLES.map((entry) => entry.id)).toEqual([
      'bottts',
      'open-peeps',
      'pixel-art'
    ])
    expect(BOT_AVATAR_PRESET_SEEDS).toBe(BOT_AVATAR_PRESET_SEEDS_BY_STYLE.bottts)

    for (const { id } of BOT_AVATAR_STYLES) {
      const presets = presetSeedsForStyle(id)
      expect(presets).toHaveLength(12)
      expect(new Set(presets).size).toBe(12)
    }
  })

  it('derives a deterministic default bottts avatar from the bot slug', () => {
    const first = defaultBotAvatar('architect')
    const second = defaultBotAvatar('architect')
    expect(first).toEqual(second)
    expect(first.style).toBe(DEFAULT_BOT_AVATAR_STYLE)
    expect(first.seed).toBe('architect')
    expect(BOT_AVATAR_BACKGROUNDS.some((entry) => entry.hex === first.bg)).toBe(true)

    expect(defaultBotAvatar('   ').seed).toBe('bot')
  })

  it('round-trips ASCII and Chinese seeds across every supported style', () => {
    for (const { id: style } of BOT_AVATAR_STYLES) {
      const ascii = { style, seed: 'orca-dev', bg: '#cde3fc' }
      const encodedAscii = encodeBotAvatar(ascii)
      expect(encodedAscii).toBe(`${style}:orca-dev:cde3fc`)
      expect(decodeBotAvatar(encodedAscii, 'fallback')).toEqual(ascii)

      const cjk = { style, seed: '架构助手', bg: '#fad1dc' }
      const encodedCjk = encodeBotAvatar(cjk)
      expect(decodeBotAvatar(encodedCjk, 'fallback')).toEqual(cjk)
    }
  })

  it('upgrades legacy thumbs:<seed>:<hex> strings gracefully while preserving seed and background', () => {
    expect(decodeBotAvatar('thumbs:orca:d8e6f8', 'fallback')).toEqual({
      style: 'bottts',
      seed: 'orca',
      bg: '#d8e6f8'
    })
    expect(decodeBotAvatar('thumbs:%E6%9E%B6%E6%9E%84:f7d8df', 'fallback')).toEqual({
      style: 'bottts',
      seed: '架构',
      bg: '#f7d8df'
    })
  })

  it('falls back deterministically when avatar is empty, null, unknown style or malformed', () => {
    const expected = defaultBotAvatar('bot-1')
    expect(decodeBotAvatar(null, 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar(undefined, 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('legacy-emoji', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('unknown-style:orca:cde3fc', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('thumbs:only-seed', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('bottts:bad-hex:zzzzzz', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('bottts:%E0%A4%A:cde3fc', 'bot-1')).toEqual(expected)
  })

  it('generates a fresh random seed distinct from the current seed', () => {
    const current = 'bolt-1234'
    const next = randomAvatarSeed(current)
    expect(next).not.toBe('')
    expect(next).not.toBe(current)

    const peepsNext = randomAvatarSeed('rover-5678', 'open-peeps')
    expect(peepsNext).not.toBe('')
    expect(peepsNext).not.toBe('rover-5678')
  })

  it('renders distinct offline SVGs per preset and caches data URIs without external fetches', () => {
    for (const { id: style } of BOT_AVATAR_STYLES) {
      const presets = presetSeedsForStyle(style)
      const firstSvg = renderBotAvatarSvg({ style, seed: presets[0], bg: '#c8eee0' })
      const secondSvg = renderBotAvatarSvg({ style, seed: presets[1], bg: '#c8eee0' })

      expect(firstSvg).toContain('<svg')
      expect(firstSvg.toLowerCase()).toContain('c8eee0')
      expect(firstSvg).not.toMatch(/(?:href|src)=["']https?:/i)
      expect(firstSvg).not.toMatch(/url\(\s*["']?https?:/i)
      expect(firstSvg).not.toBe(secondSvg)

      const spec = { style, seed: presets[0], bg: '#c8eee0' }
      const uri1 = botAvatarDataUri(spec)
      const uri2 = botAvatarDataUri({ ...spec })
      expect(uri1.startsWith('data:image/svg+xml')).toBe(true)
      expect(uri1).toBe(uri2)
    }
  })
})
