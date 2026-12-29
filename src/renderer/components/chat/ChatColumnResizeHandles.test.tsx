import { fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useShellLayoutStore } from '@/stores/shell-layout-store'
import { ChatColumnResizeHandles } from './ChatColumnResizeHandles'

vi.mock('@/lib/api', () => ({
  persistenceApi: { writeDebounced: vi.fn(async () => ({ success: true, data: undefined })) }
}))

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({})
  } as DOMRect
}

function Harness(): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div ref={ref}>
      <div data-chat-column="" style={{ width: 768 }} />
      <div data-chat-scroll="" />
      <ChatColumnResizeHandles rootRef={ref} />
    </div>
  )
}

function rightHandle(): HTMLElement {
  return screen.getByRole('separator', { name: 'Resize chat column (right)' })
}

describe('ChatColumnResizeHandles', () => {
  let columnWidth = 768

  beforeEach(() => {
    columnWidth = 768
    useShellLayoutStore.setState({ status: 'ready', chatColumnWidth: 768 })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.hasAttribute('data-chat-column')) return rect(116, 0, columnWidth, 400)
      if (this.hasAttribute('data-chat-scroll')) return rect(0, 60, 1000, 300)
      return rect(0, 0, 1000, 400)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('drags either edge symmetrically and keeps the saved width', async () => {
    render(<Harness />)
    const left = await screen.findByRole('separator', { name: 'Resize chat column (left)' })

    fireEvent.pointerDown(left, { button: 0, pointerId: 1, clientX: 116 })
    fireEvent.pointerMove(left, { pointerId: 1, clientX: 66 })
    const root = document.querySelector('[data-chat-column]')?.parentElement as HTMLElement
    expect(root.style.getPropertyValue('--chat-column')).toBe('868px')
    fireEvent.pointerUp(left, { pointerId: 1, clientX: 66 })

    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(868)
    // The real column re-lays out at the new width before the next drag.
    columnWidth = 868

    fireEvent.pointerDown(rightHandle(), { button: 0, pointerId: 2, clientX: 984 })
    fireEvent.pointerMove(rightHandle(), { pointerId: 2, clientX: 934 })
    fireEvent.pointerUp(rightHandle(), { pointerId: 2, clientX: 934 })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(768)
  })

  it('places both drag hit strips in the outer gutter, clear of the text column', async () => {
    render(<Harness />)
    const left = await screen.findByRole('separator', { name: 'Resize chat column (left)' })
    const right = rightHandle()
    const handleWidth = 12
    const safeGap = 8
    // Column spans [116, 884] in the mocked layout.
    const leftCenter = Number.parseFloat(left.style.left)
    const rightCenter = Number.parseFloat(right.style.left)
    // The handle is centred on `left` via -translate-x-1/2.
    expect(leftCenter + handleWidth / 2).toBeLessThanOrEqual(116 - safeGap)
    expect(rightCenter - handleWidth / 2).toBeGreaterThanOrEqual(884 + safeGap)
  })

  it('steps with the keyboard and resets on Enter or double click', async () => {
    render(<Harness />)
    const right = await screen.findByRole('separator', { name: 'Resize chat column (right)' })

    fireEvent.keyDown(right, { key: 'ArrowRight' })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(784)
    fireEvent.keyDown(right, { key: 'ArrowLeft' })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(768)

    fireEvent.keyDown(right, { key: 'End' })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(1200)
    fireEvent.keyDown(right, { key: 'Home' })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(400)
    fireEvent.keyDown(right, { key: 'Enter' })
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(768)

    fireEvent.doubleClick(right)
    expect(useShellLayoutStore.getState().chatColumnWidth).toBe(768)
  })
})
