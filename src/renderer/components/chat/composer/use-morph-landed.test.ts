import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMorphLanded } from './use-morph-landed'

/** jsdom has no DOMMatrix: enough of one for `translate(x, y) scale(s)`. */
class FakeMatrix {
  a = 1
  d = 1
  m41 = 0
  m42 = 0
  constructor(transform: string) {
    const t = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(transform)
    if (t) {
      this.m41 = Number(t[1])
      this.m42 = Number(t[2])
    }
    const s = /scale\(([-\d.]+)\)/.exec(transform)
    if (s) this.a = this.d = Number(s[1])
  }
}

describe('useMorphLanded', () => {
  let frame: HTMLDivElement
  let row: HTMLDivElement
  beforeEach(() => {
    vi.stubGlobal('DOMMatrixReadOnly', FakeMatrix)
    frame = document.createElement('div')
    frame.setAttribute('data-composer-morph', 'frame')
    row = document.createElement('div')
    frame.append(row)
    document.body.append(frame)
  })
  afterEach(() => {
    frame.remove()
    vi.unstubAllGlobals()
  })

  it('waits while the frame or its row still carries a visible transform', async () => {
    frame.style.transform = 'translate(0px, 24px) scale(1.2)'
    row.style.transform = 'translate(3px, 0px)'
    const { result } = renderHook(() => useMorphLanded(true, { current: row }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(result.current).toBe(false)
    frame.style.transform = 'translate(0px, 0.2px)'
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(result.current).toBe(false)
    row.style.transform = 'none'
    await waitFor(() => expect(result.current).toBe(true))
  })

  it('resets when the morph ends', async () => {
    const { result, rerender } = renderHook(
      ({ morphing }) => useMorphLanded(morphing, { current: row }),
      {
        initialProps: { morphing: true }
      }
    )
    await waitFor(() => expect(result.current).toBe(true))
    rerender({ morphing: false })
    expect(result.current).toBe(false)
  })
})
