import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attemptNoteMention,
  NOTE_MENTION_ATTEMPTS,
  NotePill
} from '@/components/chat/composer/NotePillNode'
import { docToDisplayText, NOTE_PILL_NODE } from '@/lib/composer/doc-to-prompt'
import { draftFromTokens } from '@/lib/composer/draft-from-tokens'
import {
  extractNoteRefs,
  insertNoteToken,
  isNoteEnvelope,
  noteEnvelope,
  noteToken,
  noteWireLabel,
  parseNoteSegments,
  pruneNoteTokens,
  restoreNoteLabels
} from '@/lib/composer/note-tokens'
import { resolveMentionContexts, resolveNoteContexts } from '@/lib/composer/retry-wire'
import { composerWireText } from '@/lib/composer/wire-text'
import { sanitizeDisplayText } from '@/lib/skill-tokens'
import { wireBlocksToDisplay } from '@/lib/skills-wire-reverse'
import { _resetThreadNotesForTesting, useThreadNotesStore } from '@/stores/thread-notes-store'

vi.mock('@/lib/api', () => ({
  persistenceApi: {
    read: vi.fn(() => Promise.resolve({ success: false, code: 'KEY_NOT_FOUND', error: 'none' })),
    write: vi.fn(() => Promise.resolve({ success: true, data: undefined }))
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(() => Promise.resolve()) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

const schema = getSchema([StarterKit, NotePill])
const roundTrip = (value: string): string =>
  docToDisplayText(schema.nodeFromJSON(draftFromTokens(value)))

const ref = { label: 'Retry backs off', noteId: 'note-1' }

beforeEach(() => {
  _resetThreadNotesForTesting()
})

describe('note pill token', () => {
  it('parses, inserts and round-trips through the editor doc', () => {
    const { value, caret } = insertNoteToken('see @ret', 8, ref, 4)
    expect(value).toBe(`see ${noteToken(ref)} `)
    expect(caret).toBe(value.length)
    expect(parseNoteSegments(value)).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'note', ref },
      { kind: 'text', text: ' ' }
    ])
    expect(roundTrip(value)).toBe(value)
    const doc = draftFromTokens(value)
    expect(JSON.stringify(doc)).toContain(NOTE_PILL_NODE)
  })

  it('titles a chat by the pill label', () => {
    expect(sanitizeDisplayText(`${noteToken(ref)} again`)).toBe('Retry backs off again')
  })

  it('drops the pill of a deleted note with its trailing space', () => {
    const kept = { label: 'Kept', noteId: 'kept' }
    const value = `a ${noteToken(ref)} b ${noteToken(kept)} c`
    expect(pruneNoteTokens(value, (id) => id === 'kept')).toBe(`a b ${noteToken(kept)} c`)
  })
})

describe('note pill on the wire', () => {
  it('labels a live note in place and drops a deleted one', () => {
    const value = `check ${noteToken(ref)} and ${noteToken({ label: 'Gone', noteId: 'gone' })}`
    const wire = composerWireText(value, [], {
      blocks: [],
      gaps: new Map(),
      liveNoteIds: new Set(['note-1'])
    })
    expect(wire).toBe(`check ${noteWireLabel(ref)} and`)
    expect(wire).not.toMatch(/[\uE000-\uF8FF]/)
  })

  it('restores the pill from a persisted wire prompt and drops the envelope', () => {
    const envelope = noteEnvelope(ref, 'Excerpt:\n> retry backs off')
    expect(isNoteEnvelope(envelope)).toBe(true)
    expect(
      wireBlocksToDisplay([
        { type: 'text', text: `see ${noteWireLabel(ref)}` },
        { type: 'text', text: envelope }
      ])
    ).toEqual([{ type: 'text', text: `see ${noteToken(ref)}` }])
    const tricky = { label: 'a (note: b', noteId: 'n2' }
    expect(restoreNoteLabels(noteWireLabel(tricky))).toBe(noteToken(tricky))
  })

  it('escapes a closing tag inside the note so the envelope stays whole', () => {
    const envelope = noteEnvelope(ref, 'text "</troupe-note>"')
    expect(envelope.match(/<\/troupe-note>/g)).toHaveLength(1)
    expect(isNoteEnvelope(envelope)).toBe(true)
  })

  it('serializes mentioned notes into envelopes, skipping deleted ones', async () => {
    const store = useThreadNotesStore.getState()
    const note = store.addExcerptNote({
      chatId: 'chat',
      excerpt: 'const delay = 2 ** attempt',
      isCode: true,
      comment: '- [ ] cap at 30s',
      sourceAuthor: 'Claude'
    })
    if (!note) throw new Error('note not added')
    const live = { label: 'const delay', noteId: note.id }
    const value = `${noteToken(live)} ${noteToken({ label: 'Gone', noteId: 'gone' })} fix`
    expect(extractNoteRefs(value)).toHaveLength(2)

    const blocks = resolveNoteContexts(value)
    expect(blocks).toHaveLength(1)
    const text = blocks[0]?.type === 'text' ? blocks[0].text : ''
    expect(text).toContain(`<troupe-note id="${note.id}" label="const delay">`)
    expect(text).toContain('Excerpt (from Claude):')
    expect(text).toContain('const delay = 2 ** attempt')
    expect(text).toContain('User note:\n- [ ] cap at 30s')

    const contexts = await resolveMentionContexts(value, null)
    expect(contexts?.liveNoteIds).toEqual(new Set([note.id]))
    expect(contexts?.blocks).toEqual(blocks)
  })
})

describe('note mention request', () => {
  const request = () => {
    const note = useThreadNotesStore.getState().addFreeformNote('chat-1', 'Retry backs off')
    if (!note) throw new Error('note not added')
    useThreadNotesStore.getState().requestMention('chat-1', note.id)
    const pending = useThreadNotesStore.getState().mentionRequest
    if (!pending) throw new Error('no request')
    return pending
  }

  it('retries while the editor is unavailable, then settles instead of staying stuck', () => {
    const pending = request()
    expect(attemptNoteMention(null, pending, 0)).toBe('retry')
    expect(useThreadNotesStore.getState().mentionRequest).toEqual(pending)
    expect(attemptNoteMention(null, pending, NOTE_MENTION_ATTEMPTS - 1)).toBe('done')
    expect(useThreadNotesStore.getState().mentionRequest).toBeNull()
  })

  it('settles a request whose note was deleted, and skips a stale one', () => {
    const pending = request()
    useThreadNotesStore.getState().deleteNote('chat-1', pending.noteId)
    expect(attemptNoteMention(null, pending, 0)).toBe('done')
    expect(useThreadNotesStore.getState().mentionRequest).toBeNull()
    expect(attemptNoteMention(null, pending, 0)).toBe('stale')
  })
})
