import { type Editor, mergeAttributes, Node } from '@tiptap/core'
import { NodeViewWrapper, type ReactNodeViewProps, ReactNodeViewRenderer } from '@tiptap/react'
import { type MutableRefObject, useEffect } from 'react'
import { X } from '@/components/icons'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { NOTE_PILL_NODE } from '@/lib/composer/doc-to-prompt'
import { noteLabelText, noteToken } from '@/lib/composer/note-tokens'
import { logFrontendError } from '@/lib/log-api'
import { noteTitle } from '@/lib/thread-notes/note-model'
import { cn } from '@/lib/utils'
import { findThreadNote, useThreadNotesStore } from '@/stores/thread-notes-store'
import { NoteChip, useNoteColor } from '../NoteChip'
import { insertPillAtCaret } from './insert-pill'

export const NotePill = Node.create({
  name: NOTE_PILL_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return {
      label: { default: '' },
      noteId: { default: '' }
    }
  },
  parseHTML() {
    return []
  },
  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-note-pill': '',
        'data-note-id': node.attrs.noteId
      })
    ]
  },
  renderText({ node }) {
    return noteToken({
      label: String(node.attrs.label ?? ''),
      noteId: String(node.attrs.noteId ?? '')
    })
  },
  addNodeView() {
    return ReactNodeViewRenderer(NotePillNodeView)
  }
})

function NotePillNodeView({ node, selected, deleteNode }: ReactNodeViewProps): React.JSX.Element {
  const noteId = String(node.attrs.noteId ?? '')
  const label = String(node.attrs.label ?? '')
  // The pill follows the live note: its hue, and a struck label once deleted.
  const color = useNoteColor(noteId)
  return (
    <NodeViewWrapper
      as="span"
      className={cn(
        'group/note-pill inline-flex align-baseline leading-none',
        selected && 'rounded-md ring-2 ring-primary/40'
      )}
      data-note-pill="true"
      data-note-id={noteId}
    >
      <NoteChip label={label} color={color ?? 'neutral'} missing={color === null}>
        <button
          type="button"
          aria-label={`Remove note ${label}`}
          title="Remove"
          contentEditable={false}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => deleteNode()}
          className={cn(
            // Fine pointers only: on touch, Backspace removes the pill and a
            // 14px target would be a miss.
            '-mr-0.5 hidden size-3.5 shrink-0 items-center justify-center rounded-sm text-muted-foreground pointer-fine:inline-flex',
            'opacity-0 transition-opacity duration-150 ease-out hover:text-foreground',
            'group-hover/note-pill:opacity-100 focus-visible:opacity-100',
            FOCUS_RING_CLASS
          )}
        >
          <X size={10} aria-hidden="true" />
        </button>
      </NoteChip>
    </NodeViewWrapper>
  )
}

const LOG_SOURCE = 'note-mention-insert'

/**
 * Insert a note pill at this chat's composer caret when the Notes panel asks
 * (the card's `@` action). A request that arrives while the composer is
 * disabled waits until it is enabled; one for a deleted note is dropped.
 */
export function useNoteMentionInsert(
  editorRef: MutableRefObject<Editor | null>,
  sessionId: string,
  disabled: boolean
): void {
  const request = useThreadNotesStore((s) =>
    s.mentionRequest?.chatId === sessionId ? s.mentionRequest : null
  )
  useEffect(() => {
    if (!request || disabled) return
    queueMicrotask(() => {
      const store = useThreadNotesStore.getState()
      if (store.mentionRequest?.nonce !== request.nonce) return
      const note = findThreadNote(request.noteId)
      const editor = editorRef.current
      if (!note) {
        store.settleRequest('mention', request.nonce)
        return
      }
      if (!editor || editor.isDestroyed || !editor.isEditable) {
        void logFrontendError({
          level: 'warn',
          source: LOG_SOURCE,
          message: 'Could not mention a note: the composer editor is unavailable'
        })
        return
      }
      try {
        insertPillAtCaret(editor, NOTE_PILL_NODE, {
          label: noteLabelText(noteTitle(note)),
          noteId: note.id
        })
        store.settleRequest('mention', request.nonce)
      } catch (err) {
        void logFrontendError({
          level: 'warn',
          source: LOG_SOURCE,
          message: `Could not mention a note: ${err instanceof Error ? err.name : 'unknown error'}`
        })
      }
    })
  }, [request, disabled, editorRef])
}
