import { act, renderHook } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/stores/acp-store'
import { useComposerPromptHistory } from './use-composer-prompt-history'

/** A one-line composer with the caret on it: every arrow is on an edge line. */
const editor = {
  isDestroyed: false,
  state: { selection: { empty: true, $head: { index: () => 0 } }, doc: { childCount: 1 } },
  view: { endOfTextblock: () => true },
  schema: {
    nodeFromJSON: () => {
      throw new Error('no schema in this test')
    }
  }
} as unknown as Editor

function prompt(id: string, text: string): ChatMessage {
  return { id, role: 'user', blocks: [{ type: 'text', text }], streaming: false, timestamp: 0 }
}

function arrow(key: 'ArrowUp' | 'ArrowDown'): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, cancelable: true })
}

interface Props {
  sessionId: string
  messages: ChatMessage[]
  menuOpen?: boolean
}

function renderHistory(initial: Props) {
  return renderHook(
    ({ sessionId, messages, menuOpen = false }: Props) => {
      const [value, setValue] = useState('')
      const history = useComposerPromptHistory({
        sessionId,
        messages,
        value,
        setValue,
        editorRef: { current: editor },
        scheduleRestoreCaret: vi.fn(),
        menuOpen,
        enabled: true
      })
      return { ...history, value, setValue }
    },
    { initialProps: initial }
  )
}

describe('useComposerPromptHistory', () => {
  it('ends browsing when the chat changes, even if the new chat shows the same text', () => {
    const { result, rerender } = renderHistory({
      sessionId: 'chat-a',
      messages: [prompt('a1', 'same text'), prompt('a2', 'newest in a')]
    })
    act(() => {
      result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    act(() => {
      result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    expect(result.current.value).toBe('same text')
    expect(result.current.position).toEqual({ index: 2, total: 2 })

    rerender({ sessionId: 'chat-b', messages: [prompt('b1', 'only prompt in b')] })

    expect(result.current.position).toBeNull()
    // ArrowDown is the editor's again: chat A's draft does not come back.
    expect(result.current.onHistoryKeyDown(arrow('ArrowDown'))).toBeUndefined()
    act(() => {
      result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    expect(result.current.value).toBe('only prompt in b')
    expect(result.current.position).toEqual({ index: 1, total: 1 })
  })

  it('does not start browsing while a slash or mention menu is open', () => {
    const { result } = renderHistory({
      sessionId: 'chat-a',
      messages: [prompt('a1', 'earlier')],
      menuOpen: true
    })
    act(() => {
      result.current.setValue('/no-such-command')
    })
    let handled: boolean | undefined
    act(() => {
      handled = result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    expect(handled).toBeUndefined()
    expect(result.current.value).toBe('/no-such-command')
  })

  it('keeps walking when a recalled prompt opens the slash menu', () => {
    const { result, rerender } = renderHistory({
      sessionId: 'chat-a',
      messages: [prompt('a1', 'first prompt'), prompt('a2', '/compact')]
    })
    act(() => {
      result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    expect(result.current.value).toBe('/compact')
    // The recalled `/compact` opens the slash menu.
    rerender({
      sessionId: 'chat-a',
      messages: [prompt('a1', 'first prompt'), prompt('a2', '/compact')],
      menuOpen: true
    })
    act(() => {
      result.current.onHistoryKeyDown(arrow('ArrowUp'))
    })
    expect(result.current.value).toBe('first prompt')
    expect(result.current.position).toEqual({ index: 2, total: 2 })
  })
})
