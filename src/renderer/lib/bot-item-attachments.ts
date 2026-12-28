/**
 * Parsing helpers for an Item's opaque `links` JSON and optional attachments.
 * Origin links (`bot_group`, `bot_mail_thread`, `automation_approval`) are
 * handled by `bot-item-origin-links`; this module extracts attachment previews
 * and plain external links without guessing missing fields.
 */

import { mediaKindForPath } from './media-kind'
import { basename } from './path-basename'

export interface BotItemAttachmentView {
  /** Stable key for React (raw link index + its field). */
  key: string
  /** Raw index in the item's `links` array (or attachments array). */
  index: number
  label: string
  /** Local filesystem path when the attachment points at a host file. */
  path: string | null
  /** Direct URL for remote/data attachments. */
  url: string | null
  /** `image` previews inline; `file` opens in the editor; `link` opens externally. */
  kind: 'image' | 'file' | 'link'
}

export interface BotItemExternalLink {
  index: number
  label: string
  url: string
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = textOf(record[key])
    if (value) return value
  }
  return ''
}

const ORIGIN_LINK_KINDS = new Set(['bot_group', 'bot_mail_thread', 'automation_approval'])
const ATTACHMENT_LINK_KINDS = new Set([
  'attachment',
  'file',
  'image',
  'img',
  'screenshot',
  'photo',
  'media',
  'resource'
])

function pathFromMaybeFileUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^data:/i.test(trimmed)) return null
  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.slice('file://'.length)
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1)
    try {
      return decodeURIComponent(rest)
    } catch {
      return rest
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return null
  return trimmed
}

function isDirectUrl(value: string): boolean {
  return /^(?:https?:|data:|blob:)/i.test(value.trim())
}

function inferAttachmentKind(
  rawKind: string,
  path: string | null,
  url: string | null
): BotItemAttachmentView['kind'] {
  const kind = rawKind.toLowerCase()
  if (kind === 'image' || kind === 'img' || kind === 'screenshot' || kind === 'photo') {
    return 'image'
  }
  if (url && /^data:image\//i.test(url)) return 'image'
  const probe = path ?? (url ? url.split(/[?#]/)[0] : '')
  if (probe && mediaKindForPath(probe) === 'image') return 'image'
  if (url && isDirectUrl(url) && !path) return 'link'
  return 'file'
}

function attachmentLabel(
  record: Record<string, unknown>,
  path: string | null,
  url: string | null,
  fallback: string
): string {
  const explicit = firstText(record, ['label', 'name', 'title', 'filename', 'fileName', 'alt'])
  if (explicit) return explicit
  if (path) return basename(path)
  if (url && !/^data:/i.test(url)) {
    const clean = url.split(/[?#]/)[0] ?? ''
    const name = basename(clean)
    if (name && name !== clean) return name
  }
  return fallback
}

function entryFromRecord(
  record: Record<string, unknown>,
  index: number,
  keySuffix: string,
  fallbackLabel: string,
  allowLinkKind: boolean
): { attachment?: BotItemAttachmentView; link?: BotItemExternalLink } | null {
  const rawKind = firstText(record, ['kind', 'type'])
  const kind = rawKind.toLowerCase()
  if (ORIGIN_LINK_KINDS.has(kind)) return null
  const rawPath = firstText(record, ['path', 'file_path', 'filePath', 'local_path', 'localPath'])
  const rawUrl = firstText(record, ['url', 'src', 'href', 'data_url', 'dataUrl'])
  const source = rawPath || rawUrl
  if (!source) return null
  const path = rawPath ? rawPath : pathFromMaybeFileUrl(rawUrl)
  const url = path ? null : rawUrl
  const explicitAttachment = ATTACHMENT_LINK_KINDS.has(kind)
  if (!explicitAttachment && kind !== 'link' && !rawPath) {
    if (
      allowLinkKind &&
      isDirectUrl(rawUrl) &&
      mediaKindForPath(rawUrl.split(/[?#]/)[0] ?? '') !== 'image'
    ) {
      const label = attachmentLabel(record, null, rawUrl, fallbackLabel)
      return { link: { index, label, url: rawUrl } }
    }
    if (!rawPath && !isDirectUrl(rawUrl) && mediaKindForPath(rawUrl) !== 'image') {
      // Plain `{ label, url }` ItemLink or an opaque non-file URL: keep it as
      // an external link only when it has an explicit URL.
      if (allowLinkKind && /^(?:https?:\/\/)/i.test(rawUrl)) {
        const label = attachmentLabel(record, null, rawUrl, fallbackLabel)
        return { link: { index, label, url: rawUrl } }
      }
      if (!ATTACHMENT_LINK_KINDS.has(kind) && !kind) return null
    }
  }
  if (!explicitAttachment && kind === 'link') {
    if (!isDirectUrl(rawUrl) || !allowLinkKind) return null
    const label = attachmentLabel(record, null, rawUrl, fallbackLabel)
    return { link: { index, label, url: rawUrl } }
  }
  return {
    attachment: {
      key: `${index}-${keySuffix}`,
      index,
      label: attachmentLabel(record, path, url, fallbackLabel),
      path,
      url,
      kind: inferAttachmentKind(rawKind, path, url)
    }
  }
}

/**
 * Extract viewable attachments from explicit `attachments` and the opaque
 * `links` JSON. Local paths become file attachments (images preview inline),
 * remote images stay direct image sources, and plain HTTP(S) links are
 * returned separately as external links.
 */
export function parseBotItemAttachments(
  links: readonly unknown[] | null | undefined,
  attachments?: readonly unknown[] | null
): {
  attachments: BotItemAttachmentView[]
  externalLinks: BotItemExternalLink[]
} {
  const attachmentsOut: BotItemAttachmentView[] = []
  const linksOut: BotItemExternalLink[] = []
  const seen = new Set<string>()

  const addAttachment = (entry: BotItemAttachmentView): void => {
    const dedupe = `${entry.path ?? ''}|${entry.url ?? ''}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    attachmentsOut.push(entry)
  }

  for (const [index, raw] of (attachments ?? []).entries()) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) continue
      const path = pathFromMaybeFileUrl(trimmed)
      const url = path ? null : trimmed
      addAttachment({
        key: `attachment-${index}`,
        index,
        label: path ? basename(path) : basename(trimmed.split(/[?#]/)[0] ?? trimmed),
        path,
        url,
        kind: inferAttachmentKind('', path, url)
      })
      continue
    }
    const record = recordOf(raw)
    if (!record) continue
    const parsed = entryFromRecord(record, index, 'attachments', '附件', false)
    if (parsed?.attachment) addAttachment(parsed.attachment)
    else if (parsed?.link) linksOut.push(parsed.link)
  }

  for (const [index, raw] of (links ?? []).entries()) {
    const record = recordOf(raw)
    if (!record) continue
    const parsed = entryFromRecord(record, index, 'links', '附件', true)
    if (parsed?.attachment) addAttachment(parsed.attachment)
    else if (parsed?.link) linksOut.push(parsed.link)
  }

  return { attachments: attachmentsOut, externalLinks: linksOut }
}
