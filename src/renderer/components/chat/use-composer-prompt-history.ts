import type { Editor } from '@tiptap/core'
import { type Dispatch, type SetStateAction, useCallback, useRef, useState } from 'react'
import { docToDisplayText } from '@/lib/composer/doc-to-prompt'
import { draftFromTokens } from '@/lib/composer/draft-from-tokens'
import type { ChatMessage } from '@/stores/acp-store'
import {
  PROMPT_HISTORY_IDLE,
  type PromptHistoryDirection,
  type PromptHistoryState,
  promptHistoryFromMessages,
  stepPromptHistory
} from './composer-history'

interface UseComposerPromptHistoryArgs {
  messages: readonly ChatMessage[]
  value: string
  setValue: Dispatch<SetStateAction<string>>
  editorRef: React.MutableRefObject<Editor | null>
  scheduleRestoreCaret: (displayOffset: number) => void
  /** Keep the @-mention tracker in step with a recalled prompt. */
  onRecall?: (text: string) => void
  /** Off while the composer cannot take input, and on the phone shell. */
  enabled: boolean
}

interface ComposerPromptHistory {
  /** Run from the composer's `onBeforeEditorKeyDown`; `true` means handled. */
  onHistoryKeyDown: (event: KeyboardEvent) => boolean | undefined
  /** 1-based position while a recalled prompt is shown, else `null`. */
  position: { index: number; total: number } | null
}

interface Browse {
  nav: PromptHistoryState
  /**
   * The prompt list, read from the transcript on the first ArrowUp and kept
   * while browsing: a prompt that lands mid-browse (a queued send) does not
   * shift the position. The next browse reads the transcript again.
   */
  entries: readonly string[]
  /** The composer values that mean "the recalled prompt, unedited". */
  shown: readonly string[]
}

const IDLE_BROWSE: Browse = { nav: PROMPT_HISTORY_IDLE, entries: [], shown: [] }

/**
 * ArrowUp on the first line of the composer recalls the chat's earlier
 * prompts; ArrowDown on the last line walks back and finally restores the
 * unsent draft. An edit to a recalled prompt ends browsing: the edited text is
 * the new draft. Slash and mention menus keep their arrows because the host
 * runs their key handler first.
 *
 * Nothing is computed while the user is not browsing: the transcript is read
 * once, on the ArrowUp that starts a browse, so a streaming turn costs nothing.
 */
export function useComposerPromptHistory({
  messages,
  value,
  setValue,
  editorRef,
  scheduleRestoreCaret,
  onRecall,
  enabled
}: UseComposerPromptHistoryArgs): ComposerPromptHistory {
  // Read on key press only, so a new transcript does not rebuild the handler.
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const [browse, setBrowse] = useState<Browse>(IDLE_BROWSE)
  // Browsing holds only while the composer still shows the recalled prompt.
  // A send, an edit or a chat switch changes `value` and so ends it.
  const browsing = browse.nav.index >= 0 && browse.shown.includes(value)

  const onHistoryKeyDown = useCallback(
    (event: KeyboardEvent): boolean | undefined => {
      if (!enabled) return undefined
      const direction = historyDirection(event)
      if (!direction) return undefined
      const editor = editorRef.current
      if (!editor || editor.isDestroyed || !caretOnEdgeLine(editor, direction)) return undefined
      // ArrowDown outside a browse is the editor's; skip the transcript read.
      if (!browsing && direction === 'newer') return undefined
      const nav = browsing ? browse.nav : PROMPT_HISTORY_IDLE
      const entries = browsing ? browse.entries : promptHistoryFromMessages(messagesRef.current)
      const step = stepPromptHistory(nav, entries, direction, value)
      if (!step) return undefined
      event.preventDefault()
      if (step.text === null) return true
      const text = step.text
      setBrowse(
        step.state.index >= 0
          ? { nav: step.state, entries, shown: [text, editorDisplayValue(editor, text)] }
          : IDLE_BROWSE
      )
      setValue(text)
      onRecall?.(text)
      scheduleRestoreCaret(text.length)
      return true
    },
    [enabled, editorRef, browsing, browse, value, setValue, onRecall, scheduleRestoreCaret]
  )

  return {
    onHistoryKeyDown,
    position: browsing ? { index: browse.nav.index + 1, total: browse.entries.length } : null
  }
}

function historyDirection(event: KeyboardEvent): PromptHistoryDirection | null {
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) {
    return null
  }
  if (event.key === 'ArrowUp') return 'older'
  if (event.key === 'ArrowDown') return 'newer'
  return null
}

/**
 * The caret is collapsed on the composer's first line (ArrowUp) or last line
 * (ArrowDown). Each composer line is one paragraph; inside it, a wrapped line
 * is checked against the rendered layout so ArrowUp still moves the caret up
 * a soft-wrapped prompt.
 */
function caretOnEdgeLine(editor: Editor, direction: PromptHistoryDirection): boolean {
  const { selection, doc } = editor.state
  if (!selection.empty) return false
  const block = selection.$head.index(0)
  if (direction === 'older' ? block !== 0 : block !== doc.childCount - 1) return false
  try {
    return editor.view.endOfTextblock(direction === 'older' ? 'up' : 'down')
  } catch {
    // No layout to measure (a detached or test DOM): the paragraph check holds.
    return true
  }
}

/**
 * The value the editor reports for `text` once it re-reads its doc. Pills
 * carry a padding block, so this can differ from the raw prompt text.
 */
function editorDisplayValue(editor: Editor, text: string): string {
  try {
    return docToDisplayText(editor.schema.nodeFromJSON(draftFromTokens(text)))
  } catch {
    return text
  }
}
