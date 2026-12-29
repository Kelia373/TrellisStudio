import type { AppLanguage } from '@/types/settings'

/**
 * Pick the release-notes text for the active UI language.
 *
 * Manifests may carry `notes_i18n` ({ "zh-CN": "...", "en": "..." }). Chinese
 * UI prefers `zh-CN`, English prefers `en`; a missing/empty localized entry
 * falls back to the standard manifest `notes` string so older manifests keep
 * working unchanged.
 */
export function resolveLocalizedReleaseNotes(
  locale: string | null | undefined,
  notesI18n: Record<string, string> | null | undefined,
  fallbackNotes?: string | null
): string | null {
  const fallback =
    typeof fallbackNotes === 'string' && fallbackNotes.trim() ? fallbackNotes.trim() : null
  if (!notesI18n || typeof notesI18n !== 'object') return fallback

  const normalizedLocale = typeof locale === 'string' ? locale.trim().toLowerCase() : ''
  const preferredTags = normalizedLocale.startsWith('zh') ? ['zh-cn', 'zh'] : ['en']
  const entries = Object.entries(notesI18n).map(([key, value]) => [
    key.trim().toLowerCase().replace(/_/g, '-'),
    value
  ]) as Array<[string, string]>

  for (const tag of preferredTags) {
    for (const [key, value] of entries) {
      if (key === tag && typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return fallback
}

/**
 * Split a release-notes string into friendly bullet lines. Newlines separate
 * entries; optional markdown bullets (`-`, `*`, `•`) are stripped.
 */
export function parseReleaseNoteLines(notes: string | null | undefined): string[] {
  if (typeof notes !== 'string') return []
  return notes
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^[-*•·]\s*/, '')
        .trim()
    )
    .filter((line) => line.length > 0)
}

/** First bullet/item collapsed to a single line, truncated for compact UI. */
export function summarizeReleaseNotes(
  notes: string | null | undefined,
  maxChars = 100
): string | null {
  const first = parseReleaseNoteLines(notes)[0]
  if (!first) return null
  if (first.length <= maxChars) return first
  return `${first.slice(0, maxChars)}…`
}

export function normalizeAppLanguage(locale: string | null | undefined): AppLanguage {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}
