import { ZH_CN_CHAT } from './chat'
import { ZH_CN_EDITOR_GIT } from './editor-git'
import { ZH_CN_FEATURES } from './features'
import { ZH_CN_PATTERNS } from './patterns'
import { ZH_CN_SETTINGS } from './settings'
import { ZH_CN_SETTINGS_EXTENDED } from './settings-extended'
import { ZH_CN_SHELL } from './shell'
import { ZH_CN_TOOLS_PANELS } from './tools-panels'

const LATIN_LETTER_RE = /[A-Za-z]/
const WHITESPACE_RUN_RE = /\s+/g
const LEADING_TRAILING_WS_RE = /^(\s*)([\s\S]*?)(\s*)$/

/**
 * Normalizes punctuation and internal whitespace so minor typographic
 * variations (`...` vs `…`, curly vs straight quotes, non-breaking hyphens)
 * resolve cleanly to the same dictionary entry.
 */
export function normalizeLookupKey(text: string): string {
  return text
    .trim()
    .replace(WHITESPACE_RUN_RE, ' ')
    .replace(/…/g, '...')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‑–]/g, '-')
}

function buildLookupMap(): Map<string, string> {
  const map = new Map<string, string>()
  const sources: Record<string, string>[] = [
    ZH_CN_TOOLS_PANELS,
    ZH_CN_EDITOR_GIT,
    ZH_CN_CHAT,
    ZH_CN_SHELL,
    ZH_CN_SETTINGS_EXTENDED,
    ZH_CN_SETTINGS,
    ZH_CN_FEATURES
  ]
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      map.set(key, value)
      const normalized = normalizeLookupKey(key)
      if (!map.has(normalized)) {
        map.set(normalized, value)
      }
    }
  }
  return map
}

const ZH_CN_MAP = buildLookupMap()

/**
 * Translates a complete UI string into Simplified Chinese when it matches a
 * known UI dictionary entry or strict full-string UI pattern.
 * Unmatched strings (user content, file names, code, prose) are returned verbatim.
 */
export function translateZhCn(raw: string): string {
  if (!raw || !LATIN_LETTER_RE.test(raw)) return raw

  const match = LEADING_TRAILING_WS_RE.exec(raw)
  if (!match) return raw
  const [, leading, core, trailing] = match
  if (!core) return raw

  const direct = ZH_CN_MAP.get(core)
  if (direct !== undefined) {
    return `${leading}${direct}${trailing}`
  }

  const normalized = normalizeLookupKey(core)
  const normalizedHit = ZH_CN_MAP.get(normalized)
  if (normalizedHit !== undefined) {
    return `${leading}${normalizedHit}${trailing}`
  }

  for (const pattern of ZH_CN_PATTERNS) {
    const execResult = pattern.regex.exec(core) ?? pattern.regex.exec(normalized)
    if (execResult) {
      return `${leading}${pattern.replace(...execResult)}${trailing}`
    }
  }

  return raw
}
