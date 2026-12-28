/**
 * Deterministic, purely offline bot avatars powered by DiceBear v9 collections:
 *
 * - `bottts` (default): high-contrast geometric robots with varied silhouettes
 *   (antennas, horns, bulbs, radars, visors, ears) and vivid chassis colors.
 *   Code: MIT (@dicebear/bottts); Artwork: Bottts by Pablo Stanley (free for
 *   personal and commercial use).
 * - `open-peeps`: editorial hand-drawn character silhouettes (hats, glasses,
 *   hairstyles, accessories). Code: MIT (@dicebear/open-peeps); Artwork: CC0 1.0.
 * - `pixel-art`: razor-sharp 16x16 pixel characters engineered for micro sizes.
 *   Code: MIT (@dicebear/pixel-art); Artwork: CC0 1.0.
 *
 * Specs encode into the existing `bot.json.avatar` string field as
 * `<style>:<url-encoded-seed>:<6-char-hex>`, requiring zero backend or schema
 * changes. Legacy `thumbs:<seed>:<hex>` values decode cleanly, preserving
 * `seed` and `bg` while automatically upgrading to `bottts`. Absent, empty or
 * malformed values fall back deterministically to a `bottts` avatar derived
 * from the bot's slug so no bot ever degrades to a gray box or blank state.
 */

import * as bottts from '@dicebear/bottts'
import { createAvatar } from '@dicebear/core'
import * as openPeeps from '@dicebear/open-peeps'
import * as pixelArt from '@dicebear/pixel-art'

export type BotAvatarStyle = 'bottts' | 'open-peeps' | 'pixel-art'

export const DEFAULT_BOT_AVATAR_STYLE: BotAvatarStyle = 'bottts'

export interface BotAvatarStyleOption {
  id: BotAvatarStyle
  label: string
}

export const BOT_AVATAR_STYLES: readonly BotAvatarStyleOption[] = [
  { id: 'bottts', label: 'Robots' },
  { id: 'open-peeps', label: 'People' },
  { id: 'pixel-art', label: 'Pixel' }
] as const

export interface BotAvatarSpec {
  style: BotAvatarStyle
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
 * Curated 10-hue soft background palette calibrated across the hue wheel with
 * balanced luminance (L ~84–91%) so dark outlines, vivid robot chassis and
 * pixel sprites remain legible on both Trellis Dark (`#08090a` / `#0f1011`)
 * and Trellis Light (`#fcfcfc` / `#f6f6f6` / `#ffffff`) without harsh glare.
 */
export const BOT_AVATAR_BACKGROUNDS: readonly BotAvatarBackground[] = [
  { id: 'sky', label: 'Sky', hex: '#cde3fc' },
  { id: 'lavender', label: 'Lavender', hex: '#dfd4fb' },
  { id: 'mint', label: 'Mint', hex: '#c8eee0' },
  { id: 'apricot', label: 'Apricot', hex: '#fcdfb8' },
  { id: 'rose', label: 'Rose', hex: '#fad1dc' },
  { id: 'butter', label: 'Butter', hex: '#f7e9b2' },
  { id: 'lagoon', label: 'Lagoon', hex: '#bfe9e8' },
  { id: 'sage', label: 'Sage', hex: '#d6ecc4' },
  { id: 'coral', label: 'Coral', hex: '#f9d3c3' },
  { id: 'slate', label: 'Slate', hex: '#d9e1ea' }
] as const

/**
 * Hand-curated 12 preset seeds per style, visually verified at 24px–44px to
 * guarantee distinct silhouettes, accessories, and non-repeating color cues.
 */
export const BOT_AVATAR_PRESET_SEEDS_BY_STYLE: Record<BotAvatarStyle, readonly string[]> = {
  bottts: [
    'bolt',
    'nebula',
    'helix',
    'sprout',
    'otter',
    'cobalt',
    'mochi',
    'orbit',
    'lumen',
    'kestrel',
    'flint',
    'velvet'
  ],
  'open-peeps': [
    'rover',
    'photon',
    'quasar',
    'vector',
    'matrix',
    'pluto',
    'clover',
    'breeze',
    'pixel',
    'sable',
    'nova',
    'maple'
  ],
  'pixel-art': [
    'clover',
    'prism',
    'comet',
    'iris',
    'vortex',
    'juniper',
    'mochi',
    'kestrel',
    'atlas',
    'cosmos',
    'zephyr',
    'rover'
  ]
} as const

/** Curated preset seeds for the default style (`bottts`). */
export const BOT_AVATAR_PRESET_SEEDS: readonly string[] = BOT_AVATAR_PRESET_SEEDS_BY_STYLE.bottts

const HEX_COLOR_RE = /^#?([0-9a-f]{6})$/i
const LEGACY_THUMBS_STYLE = 'thumbs'
const DEFAULT_FALLBACK_SEED = 'bot'
const MAX_CACHE_ENTRIES = 256

const SUPPORTED_STYLES = new Set<string>(BOT_AVATAR_STYLES.map((entry) => entry.id))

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

/** Return the curated preset seed list for a given avatar style. */
export function presetSeedsForStyle(style: BotAvatarStyle): readonly string[] {
  return BOT_AVATAR_PRESET_SEEDS_BY_STYLE[style]
}

/** Normalize a `#rrggbb` or `rrggbb` color string; returns `null` when invalid. */
export function normalizeAvatarBg(hex: string): string | null {
  const match = HEX_COLOR_RE.exec(hex.trim())
  if (!match) return null
  return `#${match[1].toLowerCase()}`
}

/** Normalize a persisted style token, upgrading legacy `thumbs` to `bottts`. */
function resolveStyle(rawStyle: string): BotAvatarStyle | null {
  if (rawStyle === LEGACY_THUMBS_STYLE) return DEFAULT_BOT_AVATAR_STYLE
  if (SUPPORTED_STYLES.has(rawStyle)) return rawStyle as BotAvatarStyle
  return null
}

/** Deterministic default avatar derived from a bot's slug or name. */
export function defaultBotAvatar(
  seedSource: string,
  style: BotAvatarStyle = DEFAULT_BOT_AVATAR_STYLE
): BotAvatarSpec {
  const seed = seedSource.trim() || DEFAULT_FALLBACK_SEED
  const index = hashSeed(seed) % BOT_AVATAR_BACKGROUNDS.length
  return {
    style,
    seed,
    bg: BOT_AVATAR_BACKGROUNDS[index].hex
  }
}

/** Encode a `BotAvatarSpec` into a compact, URL-safe string for `bot.json.avatar`. */
export function encodeBotAvatar(spec: BotAvatarSpec): string {
  const style = resolveStyle(spec.style) ?? DEFAULT_BOT_AVATAR_STYLE
  const seed = spec.seed.trim() || DEFAULT_FALLBACK_SEED
  const bg = normalizeAvatarBg(spec.bg) ?? BOT_AVATAR_BACKGROUNDS[0].hex
  return `${style}:${encodeURIComponent(seed)}:${bg.slice(1)}`
}

/**
 * Decode a persisted `bot.json.avatar` string, or derive a deterministic
 * default from `fallbackSeed` when empty, absent or malformed.
 *
 * Legacy `thumbs:<seed>:<hex>` values are automatically upgraded to `bottts`
 * while preserving the user's seed and background color.
 */
export function decodeBotAvatar(
  raw: string | null | undefined,
  fallbackSeed: string
): BotAvatarSpec {
  if (!raw) {
    return defaultBotAvatar(fallbackSeed)
  }
  const firstSep = raw.indexOf(':')
  if (firstSep <= 0) {
    return defaultBotAvatar(fallbackSeed)
  }
  const style = resolveStyle(raw.slice(0, firstSep))
  if (!style) {
    return defaultBotAvatar(fallbackSeed)
  }
  const rest = raw.slice(firstSep + 1)
  const lastSep = rest.lastIndexOf(':')
  if (lastSep <= 0) {
    return defaultBotAvatar(fallbackSeed)
  }
  const encodedSeed = rest.slice(0, lastSep)
  const rawBg = rest.slice(lastSep + 1)
  const bg = normalizeAvatarBg(rawBg)
  if (!bg) {
    return defaultBotAvatar(fallbackSeed)
  }
  try {
    const seed = decodeURIComponent(encodedSeed).trim()
    if (!seed) return defaultBotAvatar(fallbackSeed)
    return { style, seed, bg }
  } catch {
    return defaultBotAvatar(fallbackSeed)
  }
}

/** Generate a fresh random seed guaranteed to differ from `currentSeed`. */
export function randomAvatarSeed(
  currentSeed?: string,
  style: BotAvatarStyle = DEFAULT_BOT_AVATAR_STYLE
): string {
  const pool = presetSeedsForStyle(style)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const word = pool[Math.floor(Math.random() * pool.length)]
    const suffix = Math.random().toString(36).slice(2, 6)
    const candidate = `${word}-${suffix}`
    if (candidate !== currentSeed) return candidate
  }
  return `bot-${Date.now().toString(36)}`
}

/** Build the DiceBear avatar instance for a given spec with small-size legibility tuning. */
function buildAvatar(spec: BotAvatarSpec) {
  const seed = spec.seed.trim() || DEFAULT_FALLBACK_SEED
  const bg = (normalizeAvatarBg(spec.bg) ?? BOT_AVATAR_BACKGROUNDS[0].hex).slice(1)
  const style = resolveStyle(spec.style) ?? DEFAULT_BOT_AVATAR_STYLE

  switch (style) {
    case 'open-peeps':
      return createAvatar(openPeeps, {
        seed,
        backgroundColor: [bg],
        backgroundType: ['solid'],
        scale: 94,
        translateY: 4,
        maskProbability: 0
      })
    case 'pixel-art':
      return createAvatar(pixelArt, {
        seed,
        backgroundColor: [bg],
        backgroundType: ['solid'],
        scale: 96
      })
    case 'bottts':
      return createAvatar(bottts, {
        seed,
        backgroundColor: [bg],
        backgroundType: ['solid'],
        scale: 88,
        translateY: 2,
        topProbability: 100,
        sidesProbability: 100,
        textureProbability: 0
      })
  }
}

/** Render a `BotAvatarSpec` as a self-contained SVG string (purely offline). */
export function renderBotAvatarSvg(spec: BotAvatarSpec): string {
  return buildAvatar(spec).toString()
}

/**
 * Render a `BotAvatarSpec` as a cached `data:image/svg+xml` URI for safe
 * `<img src>` rendering (avoids `dangerouslySetInnerHTML`, zero network I/O).
 */
export function botAvatarDataUri(spec: BotAvatarSpec): string {
  const key = encodeBotAvatar(spec)
  const cached = dataUriCache.get(key)
  if (cached) return cached
  const uri = buildAvatar(spec).toDataUri()
  if (dataUriCache.size >= MAX_CACHE_ENTRIES) {
    const first = dataUriCache.keys().next().value
    if (first !== undefined) dataUriCache.delete(first)
  }
  dataUriCache.set(key, uri)
  return uri
}
