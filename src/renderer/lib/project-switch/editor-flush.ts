import { flushPendingAutoSaves } from '@/lib/editor-auto-save'
import { flushAllEditorContent } from '@/lib/editor-content-flush'

/**
 * Seam between the project-switch coordinator and the editor's live buffers:
 * flush every mounted editor's 300 ms debounce into the store first, then
 * await pending auto-saves, so `leave()` persists the latest text (and the
 * leaving project's pending edits are not lost when buffers are cleared).
 * Best effort: a failing file stays unsaved and its draft is persisted.
 */
/** Flush every mounted editor's 300 ms debounce into the store. */
export async function flushEditorBuffers(): Promise<void> {
  const flushing = flushAllEditorContent()
  if (flushing) await flushing
}

export async function flushEditorWork(): Promise<void> {
  await flushEditorBuffers()
  await flushPendingAutoSaves()
}
