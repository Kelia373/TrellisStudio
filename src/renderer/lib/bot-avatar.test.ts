import { describe, expect, it } from 'vitest'
import {
  BOT_AVATAR_BACKGROUNDS,
  BOT_AVATAR_PRESET_SEEDS,
  botAvatarDataUri,
  decodeBotAvatar,
  defaultBotAvatar,
  encodeBotAvatar,
  normalizeAvatarBg,
  randomAvatarSeed,
  renderBotAvatarSvg
} from './bot-avatar'

describe('bot-avatar', () => {
  it('provides 10 soft curated background colors and curated preset seeds', () => {
    expect(BOT_AVATAR_BACKGROUNDS).toHaveLength(10)
    for (const bg of BOT_AVATAR_BACKGROUNDS) {
      expect(normalizeAvatarBg(bg.hex)).toBe(bg.hex)
    }
    expect(BOT_AVATAR_PRESET_SEEDS.length).toBeGreaterThanOrEqual(8)
  })

  it('derives a deterministic default Thumbs avatar from the bot slug', () => {
    const first = defaultBotAvatar('architect')
    const second = defaultBotAvatar('architect')
    expect(first).toEqual(second)
    expect(first.style).toBe('thumbs')
    expect(first.seed).toBe('architect')
    expect(BOT_AVATAR_BACKGROUNDS.some((entry) => entry.hex === first.bg)).toBe(true)

    expect(defaultBotAvatar('   ').seed).toBe('bot')
  })

  it('round-trips ASCII and Chinese seeds through encodeBotAvatar / decodeBotAvatar', () => {
    const ascii = { style: 'thumbs' as const, seed: 'orca-dev', bg: '#d8e6f8' }
    const encodedAscii = encodeBotAvatar(ascii)
    expect(encodedAscii).toBe('thumbs:orca-dev:d8e6f8')
    expect(decodeBotAvatar(encodedAscii, 'fallback')).toEqual(ascii)

    const cjk = { style: 'thumbs' as const, seed: '架构助手', bg: '#f7d8df' }
    const encodedCjk = encodeBotAvatar(cjk)
    expect(decodeBotAvatar(encodedCjk, 'fallback')).toEqual(cjk)
  })

  it('falls back deterministically when avatar is empty, null or malformed', () => {
    const expected = defaultBotAvatar('bot-1')
    expect(decodeBotAvatar(null, 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar(undefined, 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('legacy-emoji', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('thumbs:only-seed', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('thumbs:bad-hex:zzzzzz', 'bot-1')).toEqual(expected)
    expect(decodeBotAvatar('thumbs:%E0%A4%A:d8e6f8', 'bot-1')).toEqual(expected)
  })

  it('generates a fresh random seed distinct from the current seed', () => {
    const current = 'orca-1234'
    const next = randomAvatarSeed(current)
    expect(next).not.toBe('')
    expect(next).not.toBe(current)
  })

  it('renders offline SVG and caches data URIs without external asset fetches', () => {
    const spec = { style: 'thumbs' as const, seed: 'dev', bg: '#d3ede1' }
    const svg = renderBotAvatarSvg(spec)
    expect(svg).toContain('<svg')
    expect(svg.toLowerCase()).toContain('d3ede1')
    expect(svg).not.toMatch(/(?:href|src)=["']https?:/i)
    expect(svg).not.toMatch(/url\(\s*["']?https?:/i)

    const uri1 = botAvatarDataUri(spec)
    const uri2 = botAvatarDataUri({ ...spec })
    expect(uri1.startsWith('data:image/svg+xml')).toBe(true)
    expect(uri1).toBe(uri2)
  })
})
