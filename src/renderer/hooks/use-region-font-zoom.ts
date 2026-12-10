import { useEffect, useRef } from 'react'
import { useUpdateAppSetting } from '@/hooks/use-app-settings'
import { isMac } from '@/lib/platform'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import {
  REGION_FONT_BASE,
  REGION_FONT_DEFAULT,
  REGION_FONT_SETTING,
  REGION_FONT_SIZE_MAX,
  REGION_FONT_SIZE_MIN,
  type RegionFontKey
} from '@/types/settings'

/** CSS custom properties Tailwind's type ramp reads, scaled by `size / base`. */
export function regionFontCssVars(size: number, base: number): Record<string, string> {
  const ratio = size / base
  return {
    '--font-size-micro': `${0.75 * ratio}rem`,
    '--text-xs': `${0.75 * ratio}rem`,
    '--text-sm': `${0.875 * ratio}rem`,
    '--text-base': `${1 * ratio}rem`,
    '--text-lg': `${1.125 * ratio}rem`,
    '--text-xl': `${1.25 * ratio}rem`,
    '--text-xs--line-height': `${1 * ratio}rem`,
    '--text-sm--line-height': `${1.25 * ratio}rem`,
    '--text-base--line-height': `${1.5 * ratio}rem`,
    '--text-lg--line-height': `${1.75 * ratio}rem`,
    '--text-xl--line-height': `${1.75 * ratio}rem`,
    'font-size': `${size / 16}rem`
  }
}

/**
 * `Ctrl`/`Cmd` + wheel over a region changes only that region's font size
 * (10–28px), and `Ctrl`/`Cmd` + 0 resets it to its default. The size persists
 * through the shared app-settings store; chat, explorer, editor chrome and the
 * sidebar scale their Tailwind type ramp, while the editor's code size and the
 * terminal's font are applied by their own surfaces.
 */
export function useRegionFontZoom(
  ref: React.RefObject<HTMLElement | null>,
  region: RegionFontKey
): void {
  const settingKey = REGION_FONT_SETTING[region]
  const size = useAppSettingsStore((state) => state.settings[settingKey])
  const updateSetting = useUpdateAppSetting()
  const insideRef = useRef(false)

  // Repaint when the stored size changes (another window, a reset, hydration).
  // The terminal reads `terminalFontSize` itself and re-fits there.
  useEffect(() => {
    const el = ref.current
    if (!el || region === 'terminal') return
    applyScale(el, region, size)
  }, [ref, region, size])

  useEffect(() => {
    const el = ref.current
    if (!el) return

    const apply = (next: number): void => {
      if (region !== 'terminal') applyScale(el, region, next)
      void updateSetting(settingKey, next)
    }

    const onWheel = (event: WheelEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return
      // Own the gesture: no page zoom, no smooth-scroll handler downstream.
      event.preventDefault()
      event.stopPropagation()
      const current = useAppSettingsStore.getState().settings[settingKey]
      const step = event.deltaY < 0 ? 1 : -1
      const next = Math.min(
        REGION_FONT_SIZE_MAX,
        Math.max(REGION_FONT_SIZE_MIN, Math.round(current) + step)
      )
      if (next !== current) apply(next)
    }

    const onEnter = (): void => {
      insideRef.current = true
    }
    const onLeave = (): void => {
      insideRef.current = false
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!insideRef.current || event.altKey || event.shiftKey || event.key !== '0') return
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (!mod) return
      event.preventDefault()
      event.stopPropagation()
      apply(REGION_FONT_DEFAULT[region])
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('pointerenter', onEnter)
    el.addEventListener('pointerleave', onLeave)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerenter', onEnter)
      el.removeEventListener('pointerleave', onLeave)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [ref, region, settingKey, updateSetting])
}

function applyScale(el: HTMLElement, region: RegionFontKey, size: number): void {
  for (const [name, value] of Object.entries(regionFontCssVars(size, REGION_FONT_BASE[region]))) {
    el.style.setProperty(name, value)
  }
}
