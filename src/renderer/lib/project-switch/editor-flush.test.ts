import { describe, expect, it, vi } from 'vitest'

const { flush } = vi.hoisted(() => ({ flush: vi.fn(async () => ({ saved: [], failed: [] })) }))
vi.mock('@/lib/editor-auto-save', () => ({ flushPendingAutoSaves: flush }))

import {
  registerEditorContentFlusher,
  unregisterEditorContentFlusher
} from '@/lib/editor-content-flush'
import { flushEditorWork } from './editor-flush'

describe('flushEditorWork', () => {
  it('waits for the pending autosaves before it resolves', async () => {
    let release: () => void = () => {}
    flush.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ saved: ['a'], failed: [] })
        })
    )
    let done = false
    const pending = flushEditorWork().then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    release()
    await pending
    expect(done).toBe(true)
  })

  it('flushes live editor buffers before the pending auto-saves so switch persists the latest text', async () => {
    const order: string[] = []
    const path = '/project/leaving.md'
    registerEditorContentFlusher(path, async () => {
      order.push('editor-flush')
    })
    flush.mockImplementationOnce(async () => {
      order.push('autosave-flush')
      return { saved: [], failed: [] }
    })
    try {
      await flushEditorWork()
      expect(order).toEqual(['editor-flush', 'autosave-flush'])
    } finally {
      unregisterEditorContentFlusher(path)
    }
  })
})
