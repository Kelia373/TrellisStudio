import { useEffect, useRef } from 'react'
import { EDITABLE_COMPOSER, focusComposerWhenReady, isTypingOutside } from '@/lib/focus-composer'
import { logFrontendError } from '@/lib/log-api'

/**
 * Frames to wait for the composer (~10 s): opening a stopped chat restores its
 * session first, and its composer stays read-only well past a second.
 */
const RESTORE_WAIT_FRAMES = 600

interface ComposerFocusOnShow {
  sessionId: string
  /** The chat is its pane's visible tab (or the quick chat view). */
  visible: boolean
  /** Its pane is the active pane when it shows. */
  activePane: boolean
  /** Off on the mobile shell: focus would open the on-screen keyboard. */
  enabled: boolean
}

/**
 * Put focus in a chat's composer when the chat shows (a switch to its tab,
 * a project switch, a reload), so the user can type at once. Like a terminal
 * tab, it takes focus only in the active pane and never from a field the user
 * is typing in. Only the tab turning visible counts: making a visible chat's
 * pane active (a click in its transcript) leaves focus where the click put it.
 * The composer is found by the panel's `data-chat-session`, so a chat still
 * restoring, or read-only until its agent resolves, gets focus once it can
 * take typing. A key or a pointer press while it waits stops the wait, so a
 * late composer never takes focus from what the user just did. A pending
 * agent question renders no composer, so it keeps focus.
 */
export function useComposerFocusOnShow({
  sessionId,
  visible,
  activePane,
  enabled
}: ComposerFocusOnShow): void {
  const activePaneRef = useRef(activePane)
  activePaneRef.current = activePane

  // `sessionId` too: a launch placeholder that becomes its session keeps this panel mounted but
  // renames its `data-chat-session`, so the wait starts again under the new name.
  useEffect(() => {
    if (!enabled || !visible || !activePaneRef.current) return
    const id = sessionId
    const panel = `[data-chat-session="${id}"]`
    const stop = (): void => {
      cancel()
      window.removeEventListener('keydown', stop, true)
      window.removeEventListener('pointerdown', stop, true)
    }
    const cancel = focusComposerWhenReady(`${panel} ${EDITABLE_COMPOSER}`, {
      maxFrames: RESTORE_WAIT_FRAMES,
      canFocus: () => {
        const root = document.querySelector(panel)
        // The pane can stop being active while a restoring chat waits.
        return root !== null && activePaneRef.current && !isTypingOutside(root)
      },
      onMissed: (reason) => {
        void logFrontendError({
          level: 'info',
          source: 'useComposerFocusOnShow',
          message:
            reason === 'declined'
              ? `Chat ${id} showed while the user was typing elsewhere or its pane went inactive; focus left there`
              : `Chat ${id} showed with no editable composer; focus left where it was`
        })
      }
    })
    window.addEventListener('keydown', stop, true)
    window.addEventListener('pointerdown', stop, true)
    return stop
  }, [sessionId, visible, enabled])
}
