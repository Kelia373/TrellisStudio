import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RailDensityProvider } from '@/components/shell/rail/rail-density'
import { RailSectionBlock } from './RailSectionBlock'
import { RailSectionDivider } from './RailSectionDivider'

function renderBlock(overrides: Partial<React.ComponentProps<typeof RailSectionBlock>> = {}) {
  const props: React.ComponentProps<typeof RailSectionBlock> = {
    id: 'bots',
    label: 'Bots',
    collapsed: false,
    onToggleCollapse: vi.fn(),
    actions: <button type="button">Action</button>,
    children: <div data-testid="body-child">Rows</div>,
    ...overrides
  }
  const view = render(
    <RailDensityProvider density="expanded">
      <RailSectionBlock {...props} />
    </RailDensityProvider>
  )
  return { ...view, props }
}

describe('RailSectionBlock', () => {
  it('renders a collapsible header with arrow, actions and its own scrolling body', () => {
    const { props } = renderBlock()
    const root = screen.getByTestId('rail-section-block-bots')
    expect(root).toHaveAttribute('data-rail-section-block', 'bots')
    expect(root).toHaveClass('flex', 'flex-col', 'px-2', 'min-h-[72px]')

    const header = screen.getByTestId('rail-section-bots')
    const toggle = screen.getByRole('button', { name: 'Bots' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveAttribute('aria-controls', 'rail-section-body-bots')
    expect(toggle.querySelector('[data-termul-icon="ChevronDown"]')).toBeInTheDocument()
    const heading = screen.getByRole('heading', { name: 'Bots' })
    expect(header).toContainElement(heading)
    expect(heading).toHaveAttribute('data-i18n-ignore', 'true')
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()

    const body = screen.getByTestId('rail-section-scroll-bots')
    expect(body).toHaveClass(
      'min-h-0',
      'flex-1',
      'overflow-y-auto',
      'overflow-x-hidden',
      'sidebar-scroll',
      '-mr-1'
    )
    expect(body).not.toHaveClass('scrollbar-hide')
    expect(body).toContainElement(screen.getByTestId('body-child'))

    fireEvent.click(toggle)
    expect(props.onToggleCollapse).toHaveBeenCalledTimes(1)
  })

  it('keeps data-i18n-ignore on Bots and Projects so Quick Chats still localizes cleanly', () => {
    const { unmount } = renderBlock({ id: 'projects', label: 'Projects' })
    expect(screen.getByRole('heading', { name: 'Projects' })).toHaveAttribute(
      'data-i18n-ignore',
      'true'
    )
    unmount()

    renderBlock({ id: 'quick-chats', label: 'Quick Chats' })
    expect(screen.getByRole('heading', { name: 'Quick Chats' })).not.toHaveAttribute(
      'data-i18n-ignore'
    )
  })

  it('hides the body when collapsed and shows the right-pointing arrow', () => {
    const { rerender, props } = renderBlock()
    rerender(
      <RailDensityProvider density="expanded">
        <RailSectionBlock {...props} collapsed />
      </RailDensityProvider>
    )
    const root = screen.getByTestId('rail-section-block-bots')
    expect(root).not.toHaveClass('min-h-[72px]')
    const toggle = screen.getByRole('button', { name: 'Bots' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).not.toHaveAttribute('aria-controls')
    expect(toggle.querySelector('[data-termul-icon="ChevronRight"]')).toBeInTheDocument()
    expect(screen.queryByTestId('rail-section-scroll-bots')).not.toBeInTheDocument()
    expect(screen.queryByTestId('body-child')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('forwards drag events from the title and marks drag/drop state', () => {
    const onDragStart = vi.fn()
    const onDragOver = vi.fn()
    const onDrop = vi.fn()
    renderBlock({ drag: { onDragStart, onDragOver, onDrop, dragging: true, dropTarget: true } })
    const header = screen.getByTestId('rail-section-bots')
    expect(header).toHaveAttribute('data-dragging', 'true')
    expect(header).toHaveAttribute('data-drop-target', 'true')
    expect(screen.getByRole('button', { name: 'Bots' })).toHaveAttribute('draggable', 'true')

    fireEvent.dragStart(screen.getByRole('button', { name: 'Bots' }))
    fireEvent.dragOver(header)
    fireEvent.drop(header)
    expect(onDragStart).toHaveBeenCalledTimes(1)
    expect(onDragOver).toHaveBeenCalledTimes(1)
    expect(onDrop).toHaveBeenCalledTimes(1)
  })

  it('turns the header into a divider on the collapsed rail', () => {
    render(
      <RailDensityProvider density="collapsed">
        <RailSectionBlock
          id="projects"
          label="Projects"
          collapsed={false}
          onToggleCollapse={vi.fn()}
        >
          <div data-testid="body-child" />
        </RailSectionBlock>
      </RailDensityProvider>
    )
    const divider = screen.getByTestId('rail-section-projects')
    expect(divider).toHaveClass('h-10', 'pt-3', 'justify-center')
    expect(divider.querySelector('[data-rail-section-divider]')).toBeInTheDocument()
    const body = screen.getByTestId('rail-section-scroll-projects')
    expect(body).toHaveClass('scrollbar-hide')
    expect(body).not.toHaveClass('sidebar-scroll')
    expect(body).not.toHaveClass('-mr-1')
    expect(screen.getByTestId('body-child')).toBeInTheDocument()
  })
})

describe('RailSectionDivider', () => {
  it('is an accessible horizontal separator that resizes by dragging and keyboard', () => {
    const onResize = vi.fn()
    const { unmount } = render(
      <RailSectionDivider
        upperId="bots"
        lowerId="projects"
        upperLabel="Bots"
        lowerLabel="Projects"
        value={300}
        onResize={onResize}
      />
    )
    const separator = screen.getByRole('separator', { name: 'Resize Bots and Projects sections' })
    expect(separator).toHaveAttribute('aria-orientation', 'horizontal')
    expect(separator).toHaveAttribute('aria-valuenow', '300')
    expect(separator).toHaveAttribute('tabindex', '0')

    fireEvent.mouseDown(separator, { clientY: 100 })
    fireEvent.mouseMove(document, { clientY: 140 })
    fireEvent.mouseMove(document, { clientY: 155 })
    fireEvent.mouseUp(document)
    fireEvent.mouseMove(document, { clientY: 200 })
    expect(onResize.mock.calls).toEqual([[40], [15]])

    fireEvent.keyDown(separator, { key: 'ArrowDown' })
    fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(onResize.mock.calls.slice(2)).toEqual([[16], [-16]])
    unmount()
    expect(document.body.style.cursor).toBe('')
  })

  it('does not resize while disabled', () => {
    const onResize = vi.fn()
    render(
      <RailSectionDivider
        upperId="bots"
        lowerId="projects"
        upperLabel="Bots"
        lowerLabel="Projects"
        disabled
        onResize={onResize}
      />
    )
    const separator = screen.getByRole('separator')
    expect(separator).toHaveAttribute('aria-disabled', 'true')
    fireEvent.mouseDown(separator, { clientY: 100 })
    fireEvent.mouseMove(document, { clientY: 140 })
    fireEvent.keyDown(separator, { key: 'ArrowDown' })
    expect(onResize).not.toHaveBeenCalled()
  })
})
