/**
 * Live editor buffers debounce their `onChange` into the editor store (300 ms
 * for CodeMirror and BlockNote). While that timer is pending the store still
 * holds the previous content and `isDirty` may be false. These synchronous
 * predicates let close prompts / app-close dirty counting / project switches
 * treat a pending buffer edit as unsaved before it has reached the store.
 *
 * The editors register a reader when mounted and unregister on unmount; the
 * flushers themselves live in `editor-content-flush.ts`.
 */

const pendingReaders = new Map<string, () => boolean>()

/**
 * Monotonic identity of the editor-content session. A project switch bumps it
 * in the synchronous commit, before the editor store is swapped, so a debounce
 * timer / flush that was armed for the project being left can tell it is stale
 * and must not write its document into the newly-visible project's files.
 */
let editorContentGeneration = 0

export function currentEditorContentGeneration(): number {
  return editorContentGeneration
}

export function invalidateEditorContentGeneration(): void {
  editorContentGeneration += 1
}

export function registerPendingEditorContent(path: string, hasPending: () => boolean): () => void {
  pendingReaders.set(path, hasPending)
  return () => {
    if (pendingReaders.get(path) === hasPending) {
      pendingReaders.delete(path)
    }
  }
}

export function hasPendingEditorContent(path: string): boolean {
  return pendingReaders.get(path)?.() === true
}

/** True while any mounted editor still has a debounced/uncaptured edit. */
export function hasAnyPendingEditorContent(): boolean {
  for (const reader of pendingReaders.values()) {
    if (reader() === true) return true
  }
  return false
}
