import type { ContentBlock } from '@/lib/acp-api'

/**
 * One parsed peer-mail turn prompt (`Peer mail received...` /
 * `Peer mail receipt received...`) as delivered by the bot dispatcher.
 *
 * The dispatcher injects a machine-readable header plus host protocol
 * boilerplate (`Related item id`, `bot_reply` instructions, collaboration
 * constraints, NACK receipt notes) around the sender's actual body. The chat
 * timeline parses that envelope so it can render a collapsed peer bubble
 * instead of a raw user message.
 */
export type PeerMailKind = 'mail' | 'receipt'

export interface PeerMailInfo {
  kind: PeerMailKind
  /** `handoff` | `reply` | `question` | `status` | `nack` (or a future value). */
  msgType: string
  fromSlug: string
  /** Display name from a `Name (@slug)` header, when present. */
  fromName?: string
  toSlug: string
  toName?: string
  threadId: string
  subject: string
  /** Clean business body with host protocol boilerplate stripped. */
  body: string
  /** Original prompt text, kept so the bubble can offer a "view original" entry. */
  rawText?: string
  itemId?: string
  mailId?: string
  worktreePath?: string
  diffOnly: boolean
}

const HEADER_RE =
  /^Peer mail (receipt )?received\.\s*Type:\s*(.*?)\.\s*From bot:\s*(.*?)\.\s*To bot:\s*(.*?)\.\s*Thread:\s*(.*?)\.\s*Subject:\s*(.*?)\s*$/i

/** Host protocol tail blocks the dispatcher appends after the mail body. */
const HOST_TAIL_BLOCK_RE =
  /^(?:Related item id:|Inspect the target worktree diff at |Review the diff only:|Reply to the sender with |协作约束：|这是系统自动生成)/

/** True when a user prompt carries the dispatcher's peer-mail envelope. */
export function isPeerMailText(text: string): boolean {
  const trimmed = text.trimStart()
  return (
    trimmed.startsWith('Peer mail received.') || trimmed.startsWith('Peer mail receipt received.')
  )
}

/**
 * Parse `Arch (@arch)` or a plain `arch` bot header into its display name and
 * slug. The slug is what bot workspace lookups/avatars key on.
 */
function parseBotIdentity(value: string): { name?: string; slug: string } {
  const trimmed = value.trim()
  const named = /^(.*?)\s*\(@([^()\s]+)\)\s*$/.exec(trimmed)
  if (named) {
    const name = named[1]?.trim()
    const slug = named[2]?.trim() ?? ''
    return { ...(name ? { name } : {}), slug }
  }
  const atOnly = /^@([^()\s]+)$/.exec(trimmed)
  if (atOnly) return { slug: atOnly[1]?.trim() ?? '' }
  return { slug: trimmed }
}

/**
 * Find where the host's trailing protocol blocks start. Only a suffix made
 * entirely of known protocol blocks counts as boilerplate, so a body that
 * happens to mention `Related item id:` mid-message keeps its conclusion.
 */
function findHostTailStart(rawBody: string): number {
  const boundary = /\n\n/g
  const candidates: number[] = []
  let match = boundary.exec(rawBody)
  while (match !== null) {
    candidates.push(match.index)
    match = boundary.exec(rawBody)
  }
  for (const index of candidates) {
    const suffix = rawBody.slice(index + 2)
    const blocks = suffix.split(/\n{2,}/)
    if (blocks.every((block) => HOST_TAIL_BLOCK_RE.test(block.trimStart()))) {
      return index
    }
  }
  return -1
}

/**
 * Parse a peer-mail prompt into its structured parts. Returns `null` for
 * ordinary user messages and anything that does not carry a valid header.
 */
export function parsePeerMail(text: string): PeerMailInfo | null {
  if (!isPeerMailText(text)) return null
  const normalized = text.replace(/\r\n/g, '\n')
  const newline = normalized.indexOf('\n')
  const header = newline === -1 ? normalized : normalized.slice(0, newline)
  const headerMatch = HEADER_RE.exec(header)
  if (!headerMatch) return null
  const [, receipt, msgType, fromRaw, toRaw, threadId, subject] = headerMatch
  let rawBody = ''
  if (newline !== -1) {
    rawBody = normalized.slice(newline + 1)
    // The dispatcher separates header and body with a blank line.
    if (rawBody.startsWith('\n')) rawBody = rawBody.slice(1)
  }
  const tailStart = findHostTailStart(rawBody)
  const tailBody = tailStart === -1 ? '' : rawBody.slice(tailStart)
  const body = (tailStart === -1 ? rawBody : rawBody.slice(0, tailStart)).replace(/\s+$/, '')
  const itemMatch = /\n\nRelated item id:\s*([^\n]+)/.exec(tailBody)
  const mailIdMatch = /Reply to the sender with the `bot_reply` tool using mail_id `([^`]+)`/.exec(
    tailBody
  )
  const worktreeMatch = /Inspect the target worktree diff at ([^\n]+?)\.\s*Focus/.exec(tailBody)
  const diffOnly = tailBody.includes('Review the diff only:')
  const from = parseBotIdentity(fromRaw)
  const to = parseBotIdentity(toRaw)
  const thread = threadId.trim()
  // The dispatcher terminates the header with `Subject: {}.\n\n` — strip its
  // sentence punctuation while preserving a subject's own inner text.
  const cleanSubject = subject.trim().replace(/\.$/, '')
  return {
    kind: receipt ? 'receipt' : 'mail',
    msgType: msgType.trim().toLowerCase(),
    fromSlug: from.slug,
    ...(from.name ? { fromName: from.name } : {}),
    toSlug: to.slug,
    ...(to.name ? { toName: to.name } : {}),
    threadId: thread,
    subject: cleanSubject,
    body,
    rawText: normalized,
    ...(itemMatch?.[1]?.trim() ? { itemId: itemMatch[1].trim() } : {}),
    ...(mailIdMatch?.[1]?.trim() ? { mailId: mailIdMatch[1].trim() } : {}),
    ...(worktreeMatch?.[1]?.trim() ? { worktreePath: worktreeMatch[1].trim() } : {}),
    diffOnly
  }
}

/** Parse the text blocks of a user-role chat message as a peer mail. */
export function parsePeerMailBlocks(
  blocks: readonly Pick<ContentBlock, 'type' | 'text'>[]
): PeerMailInfo | null {
  const text = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
  return parsePeerMail(text)
}
