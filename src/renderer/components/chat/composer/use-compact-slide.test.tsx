import { render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCompactSlide } from './use-compact-slide'
import { COMPOSER_GLIDE_EASE, COMPOSER_GLIDE_MS } from './use-composer-fold'

/** A right-aligned pill: its right edge stays at 900; the content starts `inset` px left of it. */
let inset = 60
function Pill({ compact, reduced = false }: { compact: boolean; reduced?: boolean }) {
  const ref = useCompactSlide<HTMLButtonElement>(compact, reduced)
  return (
    <button type="button" ref={ref}>
      <span data-part="glyph" />
      <span data-part="name">Opus 4.5</span>
      {compact ? null : <span data-part="effort">Medium</span>}
    </button>
  )
}

describe('useCompactSlide', () => {
  let animate: ReturnType<typeof vi.fn>
  beforeEach(() => {
    animate = vi.fn(() => ({ cancel: vi.fn() }))
    Element.prototype.animate = animate as unknown as Element['animate']
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      if (this.tagName === 'BUTTON') return DOMRect.fromRect({ x: 900 - inset, width: inset })
      return DOMRect.fromRect({ x: 900 - inset, width: 10 })
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    delete (Element.prototype as Partial<Element>).animate
    inset = 60
  })

  it('slides the content from where it was when the pill widens on open', () => {
    const { rerender } = render(<Pill compact />)
    expect(animate).not.toHaveBeenCalled()
    inset = 126
    rerender(<Pill compact={false} />)
    const timing = { duration: COMPOSER_GLIDE_MS, easing: COMPOSER_GLIDE_EASE }
    // The pill clips its right edge; each child slides 66px from the right.
    expect(animate).toHaveBeenCalledWith(
      [{ clipPath: expect.stringContaining('inset(') }, { clipPath: expect.any(String) }],
      timing
    )
    const slides = animate.mock.calls.filter(([frames]) => 'transform' in frames[0])
    expect(slides).toHaveLength(3)
    expect(slides[0]?.[0]).toEqual([{ transform: 'translateX(66px)' }, { transform: 'none' }])
  })

  it('slides back from the left when it narrows on fold', () => {
    inset = 126
    const { rerender } = render(<Pill compact={false} />)
    inset = 60
    rerender(<Pill compact />)
    const slides = animate.mock.calls.filter(([frames]) => 'transform' in frames[0])
    expect(slides[0]?.[0]).toEqual([{ transform: 'translateX(-66px)' }, { transform: 'none' }])
  })

  it('does not slide with reduced motion, or on a render that keeps the width state', () => {
    const { rerender } = render(<Pill compact reduced />)
    inset = 126
    rerender(<Pill compact={false} reduced />)
    rerender(<Pill compact={false} reduced />)
    expect(animate).not.toHaveBeenCalled()
  })
})
