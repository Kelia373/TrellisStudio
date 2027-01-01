import { render, renderHook } from '@testing-library/react'
import { createElement, StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePreventAltMenu } from './use-prevent-alt-menu'

vi.mock('@/lib/platform', () => ({
  isWindows: true
}))

function captureAdds(spy: ReturnType<typeof vi.spyOn>, type: string): number {
  return spy.mock.calls.filter(
    (call) =>
      call[0] === type &&
      (call[2] === true || (call[2] as AddEventListenerOptions | undefined)?.capture === true)
  ).length
}

function captureRemoves(spy: ReturnType<typeof vi.spyOn>, type: string): number {
  return spy.mock.calls.filter(
    (call) =>
      call[0] === type &&
      (call[2] === true || (call[2] as EventListenerOptions | undefined)?.capture === true)
  ).length
}

describe('usePreventAltMenu', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('suppresses Alt key events on Windows with capture-phase listeners', () => {
    renderHook(() => usePreventAltMenu())

    const down = new KeyboardEvent('keydown', { key: 'Alt', cancelable: true, bubbles: true })
    window.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)

    const other = new KeyboardEvent('keydown', { key: 'A', cancelable: true, bubbles: true })
    window.dispatchEvent(other)
    expect(other.defaultPrevented).toBe(false)
  })

  it('registers once under StrictMode/re-render and removes every listener on unmount', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')

    const view = renderHook(() => usePreventAltMenu(), {
      wrapper: ({ children }) => createElement(StrictMode, null, children)
    })

    const active = (type: string) => captureAdds(addSpy, type) - captureRemoves(removeSpy, type)
    // StrictMode double-invokes effects (mount -> cleanup -> mount); exactly
    // one live listener per key event may remain.
    expect(active('keydown')).toBe(1)
    expect(active('keyup')).toBe(1)

    view.rerender()
    expect(active('keydown')).toBe(1)
    expect(active('keyup')).toBe(1)

    view.unmount()
    expect(active('keydown')).toBe(0)
    expect(active('keyup')).toBe(0)

    const afterUnmount = new KeyboardEvent('keydown', { key: 'Alt', cancelable: true })
    window.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
  })

  it('balances listener registration across a StrictMode mount/unmount cycle', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')

    const { unmount } = render(createElement(StrictMode, null, createElement(Harness)))
    unmount()

    expect(captureAdds(addSpy, 'keydown')).toBe(captureRemoves(removeSpy, 'keydown'))
    expect(captureAdds(addSpy, 'keyup')).toBe(captureRemoves(removeSpy, 'keyup'))
  })
})

function Harness(): null {
  usePreventAltMenu()
  return null
}
