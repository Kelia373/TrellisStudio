import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { suppressSidebarContextMenu } from './sidebar-context-menu-guard'

afterEach(() => {
  cleanup()
})

describe('suppressSidebarContextMenu', () => {
  it('blocks default and global context menu on empty areas, headers, and plain rows', () => {
    const outerHandler = vi.fn()
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test harness verifying contextmenu bubbling
      <div onContextMenu={outerHandler}>
        <aside data-testid="sidebar" onContextMenu={suppressSidebarContextMenu}>
          <h2 data-testid="header">事项</h2>
          <div data-testid="closed-row">已关闭事项</div>
        </aside>
      </div>
    )

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    const notCanceled = screen.getByTestId('closed-row').dispatchEvent(event)
    expect(notCanceled).toBe(false)
    expect(event.defaultPrevented).toBe(true)
    expect(outerHandler).not.toHaveBeenCalled()

    const blankEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByTestId('sidebar').dispatchEvent(blankEvent)
    expect(blankEvent.defaultPrevented).toBe(true)
    expect(outerHandler).not.toHaveBeenCalled()
  })

  it('allows editable inputs, textareas, and contenteditable elements to keep their edit menu', () => {
    const outerHandler = vi.fn()
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test harness
      <div onContextMenu={outerHandler}>
        <aside onContextMenu={suppressSidebarContextMenu}>
          <input data-testid="text-input" />
          <textarea data-testid="text-area" />
          <div data-testid="rich-edit" contentEditable suppressContentEditableWarning>
            hello
          </div>
        </aside>
      </div>
    )

    for (const id of ['text-input', 'text-area', 'rich-edit']) {
      outerHandler.mockClear()
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      screen.getByTestId(id).dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(false)
      expect(outerHandler).toHaveBeenCalledTimes(1)
    }
  })

  it('does not interfere with inner custom context menu triggers that already handled the event', () => {
    const customMenuOpen = vi.fn()
    render(
      <aside onContextMenu={suppressSidebarContextMenu}>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: simulates Radix ContextMenuTrigger */}
        <div
          data-testid="custom-row"
          onContextMenu={(event) => {
            event.preventDefault()
            customMenuOpen()
          }}
        >
          Open item
        </div>
      </aside>
    )

    fireEvent.contextMenu(screen.getByTestId('custom-row'))
    expect(customMenuOpen).toHaveBeenCalledTimes(1)
  })
})
