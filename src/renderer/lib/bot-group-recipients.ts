/**
 * Group recipient selection and send-time preview.
 *
 * The backend resolves `@slug` / `@BotName` mentions from visible prose and
 * unions them with explicit `mentions`. This module mirrors that resolution so
 * the composer can show the exact wake list before posting. The preference is
 * a renderer-only setting keyed by group id; typing one `@mention` never
 * changes it.
 */

import type { BotGroup } from '@/lib/bot-groups-api'

export type GroupRecipientMode = 'mentions' | 'selected' | 'all'

export interface GroupRecipientPreference {
  mode: GroupRecipientMode
  selected: string[]
}

export interface GroupRecipientMember {
  botSlug: string
  name?: string
}

export interface GroupRecipientPreview {
  mode: GroupRecipientMode
  /** Members that will receive a group dispatch for this message, in roster order. */
  targets: string[]
  /** Explicit slugs sent to the host; body mentions are resolved by the host as well. */
  explicitMentions: string[]
  invalidSelected: string[]
  error: string | null
  valid: boolean
}

const STORAGE_KEY = 'trellis:bot-group-recipients'

export function defaultGroupRecipientPreference(): GroupRecipientPreference {
  return { mode: 'mentions', selected: [] }
}

function normalizeSlugList(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const out: string[] = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const slug = value.trim().replace(/^@+/, '')
    if (!slug || out.some((current) => current.toLowerCase() === slug.toLowerCase())) continue
    out.push(slug)
  }
  return out
}

function normalizePreference(raw: unknown): GroupRecipientPreference | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { mode?: unknown; selected?: unknown }
  const mode =
    value.mode === 'selected' || value.mode === 'all' || value.mode === 'mentions'
      ? value.mode
      : 'mentions'
  return { mode, selected: normalizeSlugList(value.selected) }
}

export function loadGroupRecipientPreferences(): Record<string, GroupRecipientPreference> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, GroupRecipientPreference> = {}
    for (const [groupId, value] of Object.entries(parsed as Record<string, unknown>)) {
      const preference = normalizePreference(value)
      if (preference) out[groupId] = preference
    }
    return out
  } catch {
    return {}
  }
}

export function loadGroupRecipientPreference(groupId: string): GroupRecipientPreference {
  return loadGroupRecipientPreferences()[groupId] ?? defaultGroupRecipientPreference()
}

export function saveGroupRecipientPreference(
  groupId: string,
  preference: GroupRecipientPreference
): void {
  try {
    const all = loadGroupRecipientPreferences()
    all[groupId] = {
      mode: preference.mode,
      selected: normalizeSlugList(preference.selected)
    }
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(all))
  } catch {
    // Storage unavailable: the selection still lives in component state.
  }
}

export function clearGroupRecipientPreferences(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY)
  } catch {
    // Ignore unavailable storage in tests or locked-down webviews.
  }
}

function isUnicodeAlphaNumeric(char: string): boolean {
  return /^[\p{L}\p{N}]$/u.test(char)
}

function proseMentions(line: string, token: string): boolean {
  let codeWidth = 0
  let ticks = 0
  let index = 0
  for (const ch of line) {
    const currentIndex = index
    index += ch.length
    if (ch === '`') {
      ticks += 1
      continue
    }
    if (ticks > 0) {
      if (codeWidth === 0) {
        codeWidth = ticks
      } else if (ticks === codeWidth) {
        codeWidth = 0
      }
      ticks = 0
    }
    if (codeWidth !== 0 || ch !== '@') continue
    const before = Array.from(line.slice(0, currentIndex)).at(-1)
    if (before && /^[A-Za-z0-9_.@\\]$/.test(before)) continue
    const rest = line.slice(currentIndex)
    if (!rest.startsWith(token)) continue
    const after = Array.from(rest.slice(token.length))[0]
    if (!after || (!isUnicodeAlphaNumeric(after) && after !== '_' && after !== '-')) return true
  }
  return false
}

/** Mirrors `bots::groups::mentions::contains_mention` on already-lowercased prose. */
export function containsGroupMention(lowerBody: string, needle: string): boolean {
  const name = needle.trim().replace(/^@+/, '')
  if (!name) return false
  const token = `@${name.toLowerCase()}`
  let fence: { marker: string; minWidth: number } | null = null
  for (const raw of lowerBody.split(/\r?\n/)) {
    const line = raw.trimStart()
    const delimiter = line[0]
    let width = 0
    if (delimiter) {
      while (width < line.length && line[width] === delimiter) width += 1
    }
    if (fence) {
      if (delimiter === fence.marker && width >= fence.minWidth && !line.slice(width).trim()) {
        fence = null
      }
      continue
    }
    if (raw.startsWith('    ') || raw.startsWith('\t') || line.startsWith('>')) continue
    if ((delimiter === '`' || delimiter === '~') && width >= 3) {
      fence = { marker: delimiter, minWidth: width }
      continue
    }
    if (proseMentions(line, token)) return true
  }
  return false
}

/**
 * Resolve the wake list exactly like `Groups::resolve_mentions`: explicit
 * member slugs plus visible `@slug` / `@BotName` tokens, only for current
 * members, without duplicates and in roster order.
 */
export function resolveGroupRecipients(
  members: readonly GroupRecipientMember[],
  body: string,
  explicitMentions: readonly string[]
): string[] {
  const lowerBody = body.toLowerCase()
  const explicit = explicitMentions.map((value) => value.trim().replace(/^@+/, '').toLowerCase())
  const out: string[] = []
  for (const member of members) {
    const slug = member.botSlug
    if (out.includes(slug)) continue
    const explicitly = explicit.some((value) => value === slug.toLowerCase())
    if (explicitly || containsGroupMention(lowerBody, slug)) {
      out.push(slug)
      continue
    }
    const name = member.name?.trim()
    if (name && containsGroupMention(lowerBody, name)) out.push(slug)
  }
  return out
}

export function previewGroupRecipients(
  group: Pick<BotGroup, 'members'> | undefined,
  bots: readonly { slug: string; name: string }[],
  body: string,
  preference: GroupRecipientPreference
): GroupRecipientPreview {
  const names = new Map(bots.map((bot) => [bot.slug, bot.name]))
  const members: GroupRecipientMember[] = (group?.members ?? []).map((member) => ({
    botSlug: member.botSlug,
    name: names.get(member.botSlug)
  }))
  const memberSlugs = members.map((member) => member.botSlug)
  const selected = normalizeSlugList(preference.selected)
  const invalidSelected =
    preference.mode === 'selected' ? selected.filter((slug) => !memberSlugs.includes(slug)) : []
  const validSelected =
    preference.mode === 'selected' ? selected.filter((slug) => memberSlugs.includes(slug)) : []
  const explicitMentions =
    preference.mode === 'all' ? memberSlugs : preference.mode === 'selected' ? validSelected : []
  const targets = resolveGroupRecipients(members, body, explicitMentions)

  let error: string | null = null
  if (preference.mode === 'selected' && selected.length === 0) {
    error = 'Choose at least one member, or switch to Only @mentions.'
  } else if (invalidSelected.length > 0) {
    const label = invalidSelected.map((slug) => `@${slug}`).join(', ')
    error =
      invalidSelected.length === 1
        ? `Selected recipient ${label} is no longer a group member. Remove it before sending.`
        : `Selected recipients ${label} are no longer group members. Remove them before sending.`
  } else if (targets.length === 0) {
    error =
      members.length === 0
        ? 'This group has no members to receive the message.'
        : 'No group member would be woken. Mention a member or select recipients.'
  }
  return {
    mode: preference.mode,
    targets,
    explicitMentions,
    invalidSelected,
    error,
    valid: error === null
  }
}
