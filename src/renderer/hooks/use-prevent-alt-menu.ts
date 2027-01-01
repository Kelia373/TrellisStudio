import { useEffect } from 'react'
import { isWindows } from '@/lib/platform'

/**
 * Prevent Alt key from showing the default browser menu bar.
 *
 * Only needed on Windows — on macOS, Alt/Option is used for typing special
 * characters. Web-only host capability: mounted by `App.tsx` (never desktop).
 */
export function usePreventAltMenu(): void {
  useEffect(() => {
    if (!isWindows) return

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Alt') {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    const handleKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Alt') {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    window.addEventListener('keydown', handleKeyDown, { capture: true })
    window.addEventListener('keyup', handleKeyUp, { capture: true })

    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true })
      window.removeEventListener('keyup', handleKeyUp, { capture: true })
    }
  }, [])
}
