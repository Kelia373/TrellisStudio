import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  flushAllEditorContent,
  flushEditorContent,
  registerEditorContentFlusher,
  unregisterEditorContentFlusher
} from './editor-content-flush'
import { registerPendingEditorContent } from './editor-pending-content'

const extraPaths = ['/project/a.md', '/project/b.md', '/project/c.md']
const unregisters: Array<() => void> = []

describe('editor-content-flush', () => {
  const path = '/project/readme.md'

  beforeEach(() => {
    for (const unregister of unregisters.splice(0)) unregister()
    unregisterEditorContentFlusher(path)
    for (const item of extraPaths) unregisterEditorContentFlusher(item)
  })

  it('invokes registered flusher for path', async () => {
    const flush = vi.fn()
    registerEditorContentFlusher(path, flush)

    await flushEditorContent(path)

    expect(flush).toHaveBeenCalledOnce()
  })

  it('awaits async flushers', async () => {
    const order: string[] = []
    registerEditorContentFlusher(path, async () => {
      await Promise.resolve()
      order.push('flush')
    })

    await flushEditorContent(path)
    order.push('after')

    expect(order).toEqual(['flush', 'after'])
  })

  it('no-ops when no flusher is registered', async () => {
    await expect(flushEditorContent(path)).resolves.toBeUndefined()
  })

  it('flushAllEditorContent flushes every mounted editor and isolates a rejecting one', async () => {
    const first = vi.fn()
    const failing = vi.fn(async () => {
      throw new Error('broken editor')
    })
    const third = vi.fn()
    registerEditorContentFlusher(extraPaths[0], first)
    registerEditorContentFlusher(extraPaths[1], failing)
    registerEditorContentFlusher(extraPaths[2], third)

    await expect(flushAllEditorContent()).resolves.toBeUndefined()

    expect(first).toHaveBeenCalledTimes(1)
    expect(failing).toHaveBeenCalledTimes(1)
    expect(third).toHaveBeenCalledTimes(1)
  })

  it('rejects flushAllEditorContent when pending content remains after every flusher settles', async () => {
    let pending = true
    unregisters.push(registerPendingEditorContent(extraPaths[0], () => pending))
    registerEditorContentFlusher(extraPaths[0], async () => {})

    await expect(flushAllEditorContent()).rejects.toThrow(/try switching again/i)

    pending = false
    await expect(flushAllEditorContent()).resolves.toBeUndefined()
  })

  it('rejects when another editor types while a parallel flusher is still awaiting', async () => {
    let releaseSlow!: () => void
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let pending = false
    unregisters.push(registerPendingEditorContent(extraPaths[0], () => false))
    registerEditorContentFlusher(extraPaths[0], async () => {
      await slow
    })
    unregisters.push(registerPendingEditorContent(extraPaths[1], () => pending))
    registerEditorContentFlusher(extraPaths[1], () => {})

    const flushing = flushAllEditorContent()
    // The second editor's fast flush has already run; its user types while the
    // first editor's flusher is still awaiting.
    pending = true
    releaseSlow()

    await expect(flushing).rejects.toThrow(/try switching again/i)
  })
})
