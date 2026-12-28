/**
 * Display helpers for Antigravity Account usage. Antigravity reports one quota
 * per model, so an Account's room is the room of its most used model. Tone,
 * reset time and the usage bar come from the shared helpers the Claude and
 * Codex rows already use.
 */

import type {
  AntigravityAccountUsage,
  AntigravityUsageWindow
} from '@shared/types/antigravity-accounts.types'
import type { ClaudeUsageWindow } from '@shared/types/claude-accounts.types'
import {
  formatUsageChecked,
  formatUsageReset,
  type UsageReading,
  type UsageTone,
  usageTone
} from '@/lib/claude-usage-format'

export type { UsageReading, UsageTone }
export { formatUsageChecked, formatUsageReset, usageTone }

export const ANTIGRAVITY_USAGE_WARNING_PERCENT = 80

/** Compact a host model-group name ("Claude and GPT models") into a UI label. */
function compactAntigravityGroup(segment: string): string {
  const lower = segment.toLowerCase()
  if (/\bclaude\b/.test(lower) && /\bgpt\b/.test(lower)) return 'Claude / GPT'
  if (/\bclaude\b/.test(lower)) return 'Claude'
  if (/\bgpt\b/.test(lower)) return 'GPT'
  if (/\bgemini\b/.test(lower)) return 'Gemini'
  return segment
    .replace(/\s*\bmodels?\b/gi, '')
    .replace(/\s*\blimit\s*remaining\b/gi, '')
    .replace(/\s*\bremaining\b/gi, '')
    .replace(/\s*\blimit\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The cadence a host window names, as the short UI chip (`5-hour`, `Weekly`). */
function compactAntigravityCadence(raw: string): string | null {
  if (/\b(?:5[\s-]*(?:hours?|hrs?|h)|five[\s_-]*hours?)\b/i.test(raw)) return '5-hour'
  if (/\b(?:weekly|week|7[\s-]*d(?:ays?)?)\b/i.test(raw)) return 'Weekly'
  return null
}

/** The model name of a window, e.g. "Gemini 3 Pro". */
function rawAntigravityWindowLabel(window: AntigravityUsageWindow): string {
  return (window.label || window.modelId).trim()
}

/**
 * The concise label shown on a usage meter: "Gemini · Weekly",
 * "Claude / GPT · 5-hour". Host labels like "Claude and GPT models · Weekly
 * Limit Remaining" are compacted so they never truncate mid-word in a card.
 */
export function antigravityWindowLabel(window: AntigravityUsageWindow): string {
  const raw = rawAntigravityWindowLabel(window)
  if (!raw) return window.modelId
  const structured =
    raw.includes('·') ||
    /\b(?:limit\s*remaining|remaining|weekly|week|five[\s_-]*hours?|5[\s-]*(?:hours?|hrs?|h))\b/i.test(
      raw
    )
  if (!structured) return raw

  const segments = raw.split(/\s*·\s*/)
  const group = segments.length > 1 ? compactAntigravityGroup(segments[0]) : ''
  const cadence = compactAntigravityCadence(raw)
  if (cadence) return group ? `${group} · ${cadence}` : cadence

  // A structured label without a known cadence keeps its name minus host boilerplate.
  const rest =
    segments.length > 1
      ? segments
          .slice(1)
          .join(' · ')
          .replace(/\s*\blimit\s*remaining\b/gi, '')
          .replace(/\s*\bremaining\b/gi, '')
          .replace(/\s*\blimit\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
      : raw
  return group && rest ? `${group} · ${rest}` : rest || raw
}

/** Unix seconds of a window reset, for the live limit record. */
export function antigravityResetSeconds(
  window: AntigravityUsageWindow | null | undefined
): number | null {
  if (!window?.resetsAt) return null
  const at = Date.parse(window.resetsAt)
  return Number.isNaN(at) ? null : Math.floor(at / 1000)
}

/** A window whose reset time is still ahead. A missing time stays usable. */
export function antigravityWindowOpen(window: AntigravityUsageWindow, now = Date.now()): boolean {
  const resetAt = antigravityResetSeconds(window)
  return resetAt === null || resetAt * 1000 > now
}

/**
 * The window that sets the Account's room: the most used model that has not
 * reset. `null` when the read failed or reported no model.
 */
export function primaryAntigravityWindow(
  usage: AntigravityAccountUsage | undefined,
  now = Date.now()
): AntigravityUsageWindow | null {
  if (usage?.status !== 'ok') return null
  return usage.windows.reduce<AntigravityUsageWindow | null>((top, window) => {
    if (!antigravityWindowOpen(window, now)) return top
    return !top || window.percent > top.percent ? window : top
  }, null)
}

/** Shape the shared usage bar accepts. */
export function antigravityBarWindow(window: AntigravityUsageWindow): ClaudeUsageWindow {
  return {
    kind: 'model',
    group: null,
    scope: antigravityWindowLabel(window),
    percent: window.percent,
    resetsAt: window.resetsAt,
    severity: null
  }
}

/** The cadence a host label names, as a short chip tag (`5h`, `Wk`), else `''`. */
function antigravityWindowShort(window: AntigravityUsageWindow): string {
  const text = `${window.label} ${window.modelId}`
  if (/\b(?:5[\s-]*(?:hours?|hrs?|h)|five[\s_-]*hours?)\b/i.test(text)) return '5h'
  if (/\b(?:weekly|week|7[\s-]*d(?:ays?)?)\b/i.test(text)) return 'Wk'
  return ''
}

/** The most used model, for the composer chip. */
export function antigravityChipUsage(usage: AntigravityAccountUsage | undefined): {
  main: UsageReading
  other: UsageReading | null
} | null {
  const window = primaryAntigravityWindow(usage)
  if (!window) return null
  const percent = Math.round(window.percent)
  // The full label names the model in menus and read-aloud text; the composer
  // chip only has room for the cadence or a bare percentage.
  const label = antigravityWindowLabel(window)
  return {
    main: { short: antigravityWindowShort(window), label, percent, tone: usageTone(percent) },
    other: null
  }
}

export function planLabel(planType: string | null): string | null {
  if (!planType) return null
  return planType.charAt(0).toUpperCase() + planType.slice(1)
}
