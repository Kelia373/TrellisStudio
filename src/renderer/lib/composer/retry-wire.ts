import {
  attachmentToBlock,
  dedupeAttachmentBlocks,
  guessMimeType
} from '@/components/chat/chat-attachments'
import type { ContentBlock } from '@/lib/acp-api'
import { resolveCanvasContexts } from '@/lib/canvas-mention'
import { noteEnvelope } from '@/lib/composer/note-tokens'
import {
  type ConversationContexts,
  resolveConversationContexts
} from '@/lib/conversation-transcript'
import { logFrontendError } from '@/lib/log-api'
import {
  extractConversationRefs,
  isFolderTokenPath,
  parseFileSegments,
  replaceCommandTokensInline
} from '@/lib/skill-tokens'
import type { FramedSkill } from '@/lib/skills-prompt'
import type { ThreadNote } from '@/lib/thread-notes/note-model'
import { findThreadNote } from '@/stores/thread-notes-store'
import { extractCanvasRefs } from './canvas-tokens'
import { extractNoteRefs } from './note-tokens'
import { serializeSelectionContexts } from './selection-context'
import { composerWireText } from './wire-text'

/**
 * One `resource_link` block per unique mentioned file in a composer value, so
 * the agent gets the real path next to the `(display)` text. Folder mentions
 * ride as text only.
 */
export function fileMentionBlocks(value: string): ContentBlock[] {
  const blocks: ContentBlock[] = []
  const seenPaths = new Set<string>()
  for (const seg of parseFileSegments(
    replaceCommandTokensInline(serializeSelectionContexts(value))
  )) {
    if (seg.kind !== 'file' || isFolderTokenPath(seg.absPath) || seenPaths.has(seg.absPath)) {
      continue
    }
    seenPaths.add(seg.absPath)
    blocks.push(
      attachmentToBlock({
        kind: 'file-ref',
        id: seg.absPath,
        name: seg.display,
        mimeType: guessMimeType(seg.display),
        path: seg.absPath
      })
    )
  }
  return blocks
}

/**
 * Resolve what a composer value's pills point at: each mentioned
 * conversation's transcript, each mentioned canvas layer's summary, read now
 * from `projectId`'s canvas, and each mentioned note, read now from the Notes
 * store. `null` when the value mentions none of them.
 */
export function resolveMentionContexts(
  tokenText: string,
  projectId: string | null | undefined
): Promise<ConversationContexts> | null {
  const conversationRefs = extractConversationRefs(tokenText)
  const canvasRefs = extractCanvasRefs(tokenText)
  const noteRefs = extractNoteRefs(tokenText)
  if (conversationRefs.length === 0 && canvasRefs.length === 0 && noteRefs.length === 0) {
    return null
  }
  return Promise.all([
    conversationRefs.length > 0
      ? resolveConversationContexts(conversationRefs)
      : { blocks: [], gaps: new Map() },
    canvasRefs.length > 0 ? resolveCanvasContexts(projectId, canvasRefs) : null
  ]).then(([conversations, canvas]) => ({
    blocks: [
      ...conversations.blocks,
      ...(canvas?.blocks ?? []),
      ...(noteRefs.length > 0 ? resolveNoteContexts(tokenText) : [])
    ],
    gaps: conversations.gaps,
    ...(canvas ? { canvasGaps: canvas.gaps } : {}),
    ...(noteRefs.length > 0
      ? {
          liveNoteIds: new Set(
            noteRefs.map((ref) => ref.noteId).filter((noteId) => noteExists(noteId))
          )
        }
      : {})
  }))
}

/**
 * The wire blocks for re-sending a user message from its display (token)
 * blocks, built like a fresh composer send: the wire text, the original
 * non-text blocks, a `resource_link` per mentioned file, and the transcript of
 * each mentioned conversation and canvas layer (re-read now; the display holds
 * only the pill). Canvas pills are read from `projectId`'s canvas.
 */
export async function retryWireBlocks(
  displayBlocks: readonly ContentBlock[],
  skills: FramedSkill[],
  projectId?: string | null
): Promise<ContentBlock[]> {
  const tokenText = displayBlocks
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('')
  const contexts = (await resolveMentionContexts(tokenText, projectId)) ?? undefined
  const wireText = composerWireText(tokenText, skills, contexts)
  const blocks: ContentBlock[] = wireText.trim() ? [{ type: 'text', text: wireText }] : []
  for (const b of displayBlocks) {
    if (b.type !== 'text') blocks.push(b)
  }
  blocks.push(...fileMentionBlocks(tokenText), ...(contexts?.blocks ?? []))
  return dedupeAttachmentBlocks(blocks)
}

/**
 * What a send carries for each note pill: one `<troupe-note>` envelope block
 * per mentioned note that still exists, read from the store at send time.
 */

/** Total note characters one send carries across all note pills. */
const NOTE_CONTEXT_CHARS = 16_000

export function noteExists(noteId: string): boolean {
  return findThreadNote(noteId) !== null
}

/** The envelope body: the excerpt (fenced when it is code), its source, then the commentary. */
function noteEnvelopeBody(note: ThreadNote): string {
  const lines: string[] = []
  if (note.kind === 'excerpt' && note.excerpt) {
    lines.push(note.sourceAuthor ? `Excerpt (from ${note.sourceAuthor}):` : 'Excerpt:')
    if (note.isCode) {
      const longest = Math.max(2, ...(note.excerpt.match(/`+/g) ?? []).map((run) => run.length))
      const fence = '`'.repeat(longest + 1)
      lines.push(fence, note.excerpt, fence)
    } else {
      lines.push(...note.excerpt.split('\n').map((line) => `> ${line}`))
    }
  }
  const comment = note.comment.trim()
  if (comment) {
    if (lines.length > 0) lines.push('', 'User note:')
    lines.push(comment)
  }
  return lines.join('\n')
}

/** Envelope blocks for the note pills in a composer value, in pill order. Deleted notes are skipped. */
export function resolveNoteContexts(tokenText: string): ContentBlock[] {
  const refs = extractNoteRefs(tokenText)
  if (refs.length === 0) return []
  const blocks: ContentBlock[] = []
  let chars = 0
  let missing = 0
  let omitted = 0
  for (const ref of refs) {
    const note = findThreadNote(ref.noteId)
    if (!note) {
      missing += 1
      continue
    }
    const text = noteEnvelope(ref, noteEnvelopeBody(note))
    if (chars + text.length > NOTE_CONTEXT_CHARS) {
      omitted += 1
      continue
    }
    chars += text.length
    blocks.push({ type: 'text', text })
  }
  if (missing > 0 || omitted > 0) {
    void logFrontendError({
      level: 'info',
      source: 'noteMention',
      message: `note mentions: ${blocks.length} sent, ${missing} deleted, ${omitted} over the context limit`
    })
  }
  return blocks
}
