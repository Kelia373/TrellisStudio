import { PersistenceKeys } from '@shared/types/persistence.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  insertChecklistPrefix,
  parseInline,
  parseNoteMarkdown,
  toggleChecklistLine
} from '@/lib/thread-notes/note-markdown'
import { resolveNoteSource } from '@/lib/thread-notes/note-model'
import type { ChatMessage } from '@/stores/acp-store'
import {
  _resetThreadNotesForTesting,
  hydrateThreadNotes,
  useThreadNotesStore
} from './thread-notes-store'

const { mockRead, mockWrite } = vi.hoisted(() => ({
  mockRead: vi.fn(),
  mockWrite: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  persistenceApi: { read: mockRead, write: mockWrite }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(() => Promise.resolve()) }))

const notesOf = (chatId: string) => useThreadNotesStore.getState().byChat[chatId] ?? []
const store = () => useThreadNotesStore.getState()

beforeEach(async () => {
  _resetThreadNotesForTesting()
  mockRead.mockReset().mockResolvedValue({ success: false, code: 'KEY_NOT_FOUND', error: 'none' })
  mockWrite.mockReset().mockResolvedValue({ success: true, data: undefined })
  await hydrateThreadNotes('chat-a')
  await hydrateThreadNotes('chat-b')
})

describe('thread notes store', () => {
  it('adds excerpt notes newest first, rotating colours', () => {
    const a = store().addExcerptNote({ chatId: 'chat-a', excerpt: 'first', sourceMessageId: 'm1' })
    const b = store().addExcerptNote({ chatId: 'chat-a', excerpt: 'second', isCode: true })
    const c = store().addExcerptNote({ chatId: 'chat-a', excerpt: 'third' })
    expect(notesOf('chat-a').map((n) => n.excerpt)).toEqual(['third', 'second', 'first'])
    expect([a?.color, b?.color, c?.color]).toEqual(['amber', 'violet', 'blue'])
    expect(b?.isCode).toBe(true)
    expect(a?.sourceMessageId).toBe('m1')
  })

  it('ignores blank excerpts and freeform notes', () => {
    expect(store().addExcerptNote({ chatId: 'chat-a', excerpt: '  \n ' })).toBeNull()
    expect(store().addFreeformNote('chat-a', '   ')).toBeNull()
    expect(notesOf('chat-a')).toEqual([])
  })

  it('adds a neutral freeform note, at a drop index when given', () => {
    store().addFreeformNote('chat-a', 'one')
    store().addFreeformNote('chat-a', 'two')
    const dropped = store().addExcerptNote({ chatId: 'chat-a', excerpt: 'dropped' }, 1)
    expect(notesOf('chat-a').map((n) => n.comment || n.excerpt)).toEqual(['two', 'dropped', 'one'])
    expect(notesOf('chat-a')[0]?.color).toBe('neutral')
    expect(dropped?.color).toBe('amber')
  })

  it('edits a note and persists the list under the chat key', () => {
    const note = store().addFreeformNote('chat-a', '- [ ] ship')
    if (!note) throw new Error('note not added')
    store().updateNoteComment('chat-a', note.id, '- [x] ship')
    expect(notesOf('chat-a')[0]?.comment).toBe('- [x] ship')
    expect(mockWrite).toHaveBeenLastCalledWith(PersistenceKeys.threadNotes('chat-a'), {
      version: 1,
      notes: notesOf('chat-a')
    })
  })

  it('deletes a note and restores it in place on undo', () => {
    store().addFreeformNote('chat-a', 'bottom')
    const middle = store().addFreeformNote('chat-a', 'middle')
    store().addFreeformNote('chat-a', 'top')
    if (!middle) throw new Error('note not added')
    const deleted = store().deleteNote('chat-a', middle.id)
    expect(notesOf('chat-a').map((n) => n.comment)).toEqual(['top', 'bottom'])
    expect(deleted?.index).toBe(1)
    if (!deleted) throw new Error('not deleted')
    store().restoreNote(deleted)
    store().restoreNote(deleted)
    expect(notesOf('chat-a').map((n) => n.comment)).toEqual(['top', 'middle', 'bottom'])
  })

  it('keeps each chat on its own list', () => {
    store().addFreeformNote('chat-a', 'for a')
    store().addFreeformNote('chat-b', 'for b')
    expect(notesOf('chat-a').map((n) => n.comment)).toEqual(['for a'])
    expect(notesOf('chat-b').map((n) => n.comment)).toEqual(['for b'])
  })

  it('reorders a note', () => {
    for (const body of ['c', 'b', 'a']) store().addFreeformNote('chat-a', body)
    const a = notesOf('chat-a')[0]
    if (!a) throw new Error('missing')
    store().reorderNote('chat-a', a.id, 3)
    expect(notesOf('chat-a').map((n) => n.comment)).toEqual(['b', 'c', 'a'])
  })

  it('hydrates persisted notes under the ones added this run', async () => {
    _resetThreadNotesForTesting()
    mockRead.mockResolvedValue({
      success: true,
      data: {
        version: 1,
        notes: [
          {
            id: 'old',
            chatId: 'chat-c',
            kind: 'freeform',
            color: 'neutral',
            comment: 'saved',
            createdAt: 1,
            updatedAt: 1
          },
          { id: 'bad', chatId: 'chat-c', kind: 'nope' }
        ]
      }
    })
    store().addFreeformNote('chat-c', 'live')
    await hydrateThreadNotes('chat-c')
    expect(notesOf('chat-c').map((n) => n.comment)).toEqual(['live', 'saved'])
  })

  it('settles only the current request', () => {
    store().requestJump('chat-a', 'n1')
    const first = store().jumpRequest?.nonce ?? -1
    store().requestJump('chat-a', 'n2')
    store().settleRequest('jump', first)
    expect(store().jumpRequest?.noteId).toBe('n2')
    store().settleRequest('jump', store().jumpRequest?.nonce ?? -1)
    expect(store().jumpRequest).toBeNull()
  })
})

describe('note source detection', () => {
  const message = (id: string, role: ChatMessage['role'], text: string) =>
    ({ id, role, blocks: [{ type: 'text', text }] }) as unknown as ChatMessage
  const excerpt = {
    kind: 'excerpt' as const,
    excerpt: 'the retry loop backs off',
    sourceMessageId: 'm2',
    sourceRole: 'agent' as const
  }

  it('is live while the source message is loaded', () => {
    expect(resolveNoteSource(excerpt, [message('m2', 'agent', 'x')], true)).toEqual({
      status: 'live',
      messageId: 'm2'
    })
  })

  it('re-anchors by excerpt text when the message id changed', () => {
    const messages = [message('m9', 'agent', 'So **the retry loop** backs off, then…')]
    expect(resolveNoteSource(excerpt, messages, true)).toEqual({ status: 'live', messageId: 'm9' })
  })

  it('is gone only when the whole history is loaded or it was proven gone', () => {
    const messages = [message('m1', 'user', 'something else')]
    expect(resolveNoteSource(excerpt, messages, false)).toEqual({ status: 'unloaded' })
    expect(resolveNoteSource(excerpt, messages, true)).toEqual({ status: 'gone' })
    expect(resolveNoteSource({ ...excerpt, sourceGone: true }, messages, false)).toEqual({
      status: 'gone'
    })
  })

  it('has no source for a freeform note', () => {
    expect(resolveNoteSource({ kind: 'freeform' }, [], true)).toEqual({ status: 'none' })
  })
})

describe('parseInline', () => {
  it('reads code, bold, italic and links', () => {
    expect(parseInline('a `x*y*` **b** *c* [d](https://e.dev)')).toEqual([
      { kind: 'text', text: 'a ' },
      { kind: 'code', text: 'x*y*' },
      { kind: 'text', text: ' ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'b' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'c' }] },
      { kind: 'text', text: ' ' },
      { kind: 'link', href: 'https://e.dev', children: [{ kind: 'text', text: 'd' }] }
    ])
  })

  it('leaves snake_case, arithmetic and unsafe links as text', () => {
    expect(parseInline('snake_case_name 2 * 3 * 4')).toEqual([
      { kind: 'text', text: 'snake_case_name 2 * 3 * 4' }
    ])
    expect(parseInline('[x](javascript:alert(1))')).toEqual([
      { kind: 'text', text: '[x](javascript:alert(1))' }
    ])
  })

  it('links bare URLs without trailing punctuation', () => {
    expect(parseInline('see https://troupe.dev/a.')).toEqual([
      { kind: 'text', text: 'see ' },
      {
        kind: 'link',
        href: 'https://troupe.dev/a',
        children: [{ kind: 'text', text: 'https://troupe.dev/a' }]
      },
      { kind: 'text', text: '.' }
    ])
  })
})

describe('parseNoteMarkdown', () => {
  it('splits paragraphs, lists, code and checklists', () => {
    const blocks = parseNoteMarkdown(
      [
        'Intro',
        'second line',
        '',
        '- a',
        '- b',
        '1. one',
        '```ts',
        'const a = 1',
        '```',
        '- [ ] todo',
        '- [x] done',
        '[] short'
      ].join('\n')
    )
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'list', 'code', 'checklist'])
    expect(blocks[0]).toMatchObject({
      kind: 'paragraph',
      lines: [[{ text: 'Intro' }], [{ text: 'second line' }]]
    })
    expect(blocks[2]).toMatchObject({ ordered: true, start: 1 })
    expect(blocks[3]).toEqual({ kind: 'code', language: 'ts', text: 'const a = 1' })
    const checklist = blocks[4]
    expect(
      checklist?.kind === 'checklist' && checklist.items.map((i) => [i.checked, i.line])
    ).toEqual([
      [false, 9],
      [true, 10],
      [false, 11]
    ])
  })

  it('keeps an unclosed fence as code to the end', () => {
    expect(parseNoteMarkdown('```\n- [ ] not a task')).toEqual([
      { kind: 'code', language: '', text: '- [ ] not a task' }
    ])
  })
})

describe('toggleChecklistLine', () => {
  it('flips one item in place and leaves the rest', () => {
    const body = 'Plan\n- [ ] a\n[] b\n- [x] c'
    expect(toggleChecklistLine(body, 1)).toBe('Plan\n- [x] a\n[] b\n- [x] c')
    expect(toggleChecklistLine(body, 2)).toBe('Plan\n- [ ] a\n[x] b\n- [x] c')
    expect(toggleChecklistLine(body, 3)).toBe('Plan\n- [ ] a\n[] b\n- [ ] c')
    expect(toggleChecklistLine(body, 0)).toBe(body)
  })
})

describe('insertChecklistPrefix', () => {
  it('fills an empty line and starts a new one after text', () => {
    expect(insertChecklistPrefix('', 0)).toEqual({ value: '- [ ] ', caret: 6 })
    expect(insertChecklistPrefix('buy milk', 3)).toEqual({ value: 'buy milk\n- [ ] ', caret: 15 })
    expect(insertChecklistPrefix('a\n\nb', 2)).toEqual({ value: 'a\n- [ ] \nb', caret: 8 })
  })
})
