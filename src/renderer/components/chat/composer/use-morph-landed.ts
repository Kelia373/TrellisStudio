import { type RefObject, useEffect, useState } from 'react'

/** Under half a pixel of travel and half a percent of scale left: on screen it has landed. */
const LANDED_PX = 0.5
const LANDED_SCALE = 0.005

/**
 * True once the first-send morph has visually landed: the composer frame and
 * its row carry no visible transform any more. Motion's own completion comes
 * several hundred ms later, at the end of the spring's sub-pixel tail.
 */
export function useMorphLanded(morphing: boolean, rowRef: RefObject<HTMLElement>): boolean {
  const [landed, setLanded] = useState(false)
  if (!morphing && landed) setLanded(false)

  useEffect(() => {
    if (!morphing) return
    const row = rowRef.current
    if (!row) return
    const frame = row.closest<HTMLElement>('[data-composer-morph="frame"]')
    const atRest = (el: HTMLElement | null): boolean => {
      if (!el) return true
      const transform = getComputedStyle(el).transform
      if (!transform || transform === 'none') return true
      const m = new DOMMatrixReadOnly(transform)
      return (
        Math.abs(m.m41) < LANDED_PX &&
        Math.abs(m.m42) < LANDED_PX &&
        Math.abs(m.a - 1) < LANDED_SCALE &&
        Math.abs(m.d - 1) < LANDED_SCALE
      )
    }
    let id = requestAnimationFrame(function check() {
      if (atRest(frame) && atRest(row)) setLanded(true)
      else id = requestAnimationFrame(check)
    })
    return () => cancelAnimationFrame(id)
  }, [morphing, rowRef])

  return landed
}
