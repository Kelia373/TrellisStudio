/**
 * Deterministic, offline bot avatars powered by DiceBear Thumbs (CC0).
 *
 * The avatar spec is encoded into the existing `bot.json.avatar` string field
 * (`thumbs:<url-encoded-seed>:<6-char-hex>`), requiring zero backend or schema
 * changes. When `avatar` is absent, empty or malformed, `decodeBotAvatar`
 * falls back deterministically to a Thumbs avatar derived from the bot's slug
 * so a bot never degrades to a gray initial box.
 */

import { createAvatar } from '@dicebear/core'
import * as thumbs from '@dicebear/thumbs'

export interface BotAvatarSpec {
  style: 'thumbs'
  seed: string
  /** Normalized `#rrggbb` lowercase hex from the curated background palette. */
  bg: string
}

export interface BotAvatarBackground {
  id: string
  label: string
  hex: string
}

/**
 * Curated soft background palette calibrated to sit cleanly on both Trellis
 * Dark (`#08090a` / `#0f1011`) and Trellis Light (`#fcfcfc` / `#ffffff`)
 * without harsh glare. Stored here as user-selectable avatar data values.
 */
export const BOT_AVATAR_BACKGROUNDS: readonly BotAvatarBackground[] = [
  { id: 'sky', label: 'Sky', hex: '#d8e6f8' },
  { id: 'lavender', label: 'Lavender', hex: '#dfd8f7' },
  { id: 'mint', label: 'Mint', hex: '#d3ede1' },
  { id: 'apricot', label: 'Apricot', hex: '#f9e3c6' },
  { id: 'rose', label: 'Rose', hex: '#f7d8df' },
  { id: 'butter', label: 'Butter', hex: '#f6ecc1' },
  { id: 'lagoon', label: 'Lagoon', hex: '#cfece9' },
  { id: 'iris', label: 'Iris', hex: '#e5dcf2' },
  { id: 'coral', label: 'Coral', hex: '#f5ddd2' },
  { id: 'slate', label: 'Slate', hex: '#dde2e8' }
] as const

/** Curated preset seeds offering varied expressions and silhouettes in the picker grid. */
export const BOT_AVATAR_PRESET_SEEDS: readonly string[] = [
  'orca',
  'pixel',
  'nebula',
  'clover',
  'mochi',
  'comet',
  'maple',
  'pebble',
  'ripple',
  'acorn',
  'solstice',
  'breeze'
] as const

const HEX_COLOR_RE = /^#?([0-9a-f]{6})$/i
const ENCODED_PREFIX = 'thumbs:'
const DEFAULT_FALLBACK_SEED = 'bot'
const MAX_CACHE_ENTRIES = 256

const dataUriCache = new Map<string, string>()

/** Deterministic 32-bit FNV-1a hash for mapping any string to a stable palette index. */
function hashSeed(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** Normalize a `#rrggbb` or `rrggbb` color string; returns `null` when invalid. */
export function normalizeAvatarBg(hex: string): string | null {
  const match = HEX_COLOR_RE.exec(hex.trim())
  if (!match) return null
  return `#${match[1].toLowerCase()}`
}

/** Deterministic default Thumbs avatar derived from a bot's slug or name. */
export function defaultBotAvatar(seedSource: string): BotAvatarSpec {
  const seed = seedSource.trim() || DEFAULT_FALLBACK_SEED
  const index = hashSeed(seed) % BOT_AVATAR_BACKGROUNDS.length
  return {
    style: 'thumbs',
    seed,
    bg: BOT_AVATAR_BACKGROUNDS[index].hex
  }
}

/** Encode a `BotAvatarSpec` into a compact, URL-safe string for `bot.json.avatar`. */
export function encodeBotAvatar(spec: BotAvatarSpec): string {
  const seed = spec.seed.trim() || DEFAULT_FALLBACK_SEED
  const bg = normalizeAvatarBg(spec.bg) ?? BOT_AVATAR_BACKGROUNDS[0].hex
  return `${ENCODED_PREFIX}${encodeURIComponent(seed)}:${bg.slice(1)}`
}

/**
 * Decode a persisted `bot.json.avatar` string, or derive a deterministic
 * default from `fallbackSeed` when empty, absent or malformed.
 */
export function decodeBotAvatar(
  raw: string | null | undefined,
  fallbackSeed: string
): BotAvatarSpec {
  if (!raw?.startsWith(ENCODED_PREFIX)) {
    return defaultBotAvatar(fallbackSeed)
  }
  const rest = raw.slice(ENCODED_PREFIX.length)
  const sep = rest.lastIndexOf(':')
  if (sep <= 0) {
    return defaultBotAvatar(fallbackSeed)
  }
  const encodedSeed = rest.slice(0, sep)
  const rawBg = rest.slice(sep + 1)
  const bg = normalizeAvatarBg(rawBg)
  if (!bg) {
    return defaultBotAvatar(fallbackSeed)
  }
  try {
    const seed = decodeURIComponent(encodedSeed).trim()
    if (!seed) return defaultBotAvatar(fallbackSeed)
    return { style: 'thumbs', seed, bg }
  } catch {
    return defaultBotAvatar(fallbackSeed)
  }
}

/** Generate a fresh random seed guaranteed to differ from `currentSeed`. */
export function randomAvatarSeed(currentSeed?: string): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const word = BOT_AVATAR_PRESET_SEEDS[Math.floor(Math.random() * BOT_AVATAR_PRESET_SEEDS.length)]
    const suffix = Math.random().toString(36).slice(2, 6)
    const candidate = `${word}-${suffix}`
    if (candidate !== currentSeed) return candidate
  }
  return `bot-${Date.now().toString(36)}`
}

/** Render a `BotAvatarSpec` as a self-contained SVG string (purely offline). */
export function renderBotAvatarSvg(spec: BotAvatarSpec): string {
  const bg = (normalizeAvatarBg(spec.bg) ?? BOT_AVATAR_BACKGROUNDS[0].hex).slice(1)
  return createAvatar(thumbs, {
    seed: spec.seed.trim() || DEFAULT_FALLBACK_SEED,
    backgroundColor: [bg],
    backgroundType: ['solid']
  }).toString()
}

/**
 * Render a `BotAvatarSpec` as a cached `data:image/svg+xml` URI for safe
 * `<img src>` rendering (avoids `dangerouslySetInnerHTML`, zero network I/O).
 */
export function botAvatarDataUri(spec: BotAvatarSpec): string {
  const key = encodeBotAvatar(spec)
  const cached = dataUriCache.get(key)
  if (cached) return cached
  const bg = (normalizeAvatarBg(spec.bg) ?? BOT_AVATAR_BACKGROUNDS[0].hex).slice(1)
  const uri = createAvatar(thumbs, {
    seed: spec.seed.trim() || DEFAULT_FALLBACK_SEED,
    backgroundColor: [bg],
    backgroundType: ['solid']
  }).toDataUri()
  if (dataUriCache.size >= MAX_CACHE_ENTRIES) {
    const first = dataUriCache.keys().next().value
    if (first !== undefined) dataUriCache.delete(first)
  }
  dataUriCache.set(key, uri)
  return uri
}
