import { describe, expect, it } from 'vitest'
import { hasPendingEditorContent, registerPendingEditorContent } from './editor-pending-content'

describe('editor-pending-content', () => {
  it('reports only paths whose registered reader is pending', () => {
    const unregister = registerPendingEditorContent('/project/a.md', () => true)

    expect(hasPendingEditorContent('/project/a.md')).toBe(true)
    expect(hasPendingEditorContent('/project/b.md')).toBe(false)

    unregister()
    expect(hasPendingEditorContent('/project/a.md')).toBe(false)
  })

  it('keeps the latest registration for a path and lets only that one unregister it', () => {
    const first = registerPendingEditorContent('/project/a.md', () => true)
    const second = registerPendingEditorContent('/project/a.md', () => false)

    // The old registration's cleanup must not remove the newer reader.
    first()
    expect(hasPendingEditorContent('/project/a.md')).toBe(false)

    const third = registerPendingEditorContent('/project/a.md', () => true)
    second()
    expect(hasPendingEditorContent('/project/a.md')).toBe(true)
    third()
    expect(hasPendingEditorContent('/project/a.md')).toBe(false)
  })
})
