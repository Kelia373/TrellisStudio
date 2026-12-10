import { fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isMac } from '@/lib/platform'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS, type RegionFontKey } from '@/types/settings'
import { regionFontCssVars, useRegionFontZoom } from './use-region-font-zoom'

vi.mock('@/hooks/use-app-settings', async () => {
  const { useAppSettingsStore } = await import('@/stores/app-settings-store')
  return {
    ...(await vi.importActual<typeof import('@/hooks/use-app-settings')>(
      '@/hooks/use-app-settings'
    )),
    useUpdateAppSetting:
      () =>
      (key: string, value: number): Promise<void> => {
        useAppSettingsStore.getState().updateSetting(key as never, value as never)
        return Promise.resolve()
      }
  }
})

function Region({ region }: { region: RegionFontKey }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useRegionFontZoom(ref, region)
  return <div ref={ref} data-testid="region" />
}

const mod = isMac ? { metaKey: true } : { ctrlKey: true }

describe('regionFontCssVars', () => {
  it('scales the type ramp and its leading from the region base', () => {
    expect(regionFontCssVars(14, 14)['--text-sm']).toBe('0.875rem')
    const doubled = regionFontCssVars(28, 14)
    expect(doubled['--text-sm']).toBe('1.75rem')
    expect(doubled['--text-sm--line-height']).toBe('2.5rem')
    expect(doubled['font-size']).toBe('1.75rem')
  })
})

describe('useRegionFontZoom', () => {
  beforeEach(() => {
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS } })
  })

  it('changes only its own region on Ctrl+wheel', () => {
    render(<Region region="chat" />)
    const el = screen.getByTestId('region')

    fireEvent.wheel(el, { deltaY: -100, ...mod })

    expect(useAppSettingsStore.getState().settings.chatFontSize).toBe(15)
    expect(useAppSettingsStore.getState().settings.explorerFontSize).toBe(13)
    expect(el.style.getPropertyValue('--text-sm')).not.toBe('0.875rem')
  })

  it('ignores a plain wheel and clamps at the bounds', () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, chatFontSize: 28 }
    })
    render(<Region region="chat" />)
    const el = screen.getByTestId('region')

    fireEvent.wheel(el, { deltaY: -100 })
    expect(useAppSettingsStore.getState().settings.chatFontSize).toBe(28)

    fireEvent.wheel(el, { deltaY: -100, ...mod })
    expect(useAppSettingsStore.getState().settings.chatFontSize).toBe(28)
  })

  it('resets the region under the pointer with Ctrl+0', () => {
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS, sidebarFontSize: 20 }
    })
    render(<Region region="sidebar" />)
    const el = screen.getByTestId('region')

    fireEvent.pointerEnter(el)
    fireEvent.keyDown(window, { key: '0', ...mod })

    expect(useAppSettingsStore.getState().settings.sidebarFontSize).toBe(12)
    expect(useAppSettingsStore.getState().settings.chatFontSize).toBe(14)
  })

  it('leaves terminal scaling to the terminal surface', () => {
    render(<Region region="terminal" />)
    const el = screen.getByTestId('region')

    fireEvent.wheel(el, { deltaY: -100, ...mod })

    expect(useAppSettingsStore.getState().settings.terminalFontSize).toBe(15)
    expect(el.style.getPropertyValue('--text-sm')).toBe('')
  })
})
