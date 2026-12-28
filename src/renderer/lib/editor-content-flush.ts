import { hasAnyPendingEditorContent, hasPendingEditorContent } from './editor-pending-content'

export type EditorContentFlusher = () => void | Promise<void>

const flushersByPath = new Map<string, EditorContentFlusher>()

export class EditorContentFlushError extends Error {
  constructor() {
    super(
      'Unsaved editor changes could not be captured yet. Your current project and draft are still open; try switching again.'
    )
    this.name = 'EditorContentFlushError'
  }
}

export function registerEditorContentFlusher(path: string, flush: EditorContentFlusher): void {
  flushersByPath.set(path, flush)
}

export function unregisterEditorContentFlusher(path: string): void {
  flushersByPath.delete(path)
}

/** Sync live editor buffer into the store before read-only save paths run. */
export async function flushEditorContent(path: string): Promise<void> {
  const flush = flushersByPath.get(path)
  if (!flush) {
    if (hasPendingEditorContent(path)) throw new EditorContentFlushError()
    return
  }
  await flush()
  if (hasPendingEditorContent(path)) throw new EditorContentFlushError()
}

/**
 * Flush every mounted editor buffer into the store before a project switch
 * persists the leaving project. A rejected flusher is isolated so one broken
 * editor cannot block the others or the switch; after all settle, any live
 * buffer that still reports pending content means the flush did not capture it
 * and the switch must stop instead of clearing the store and losing the edit.
 */
export function flushAllEditorContent(): Promise<void> | undefined {
  if (flushersByPath.size === 0) {
    if (hasAnyPendingEditorContent()) return Promise.reject(new EditorContentFlushError())
    return
  }
  const flushes = Array.from(flushersByPath.values(), (flush) =>
    Promise.resolve().then(() => flush())
  )
  return Promise.allSettled(flushes).then(() => {
    if (hasAnyPendingEditorContent()) throw new EditorContentFlushError()
  })
}
