import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { ChatFindBar } from './ChatFindBar'

function FindHarness({ initialOpen = true }: { initialOpen?: boolean }): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(initialOpen)

  return (
    <div ref={containerRef} data-testid="find-root">
      <ChatFindBar
        open={open}
        containerRef={containerRef}
        sessionId="sess-find"
        onClose={() => setOpen(false)}
      />
      <div data-chat-scroll="">
        <p data-chat-message-id="m1" data-chat-message-role="user">
          Trellis Studio helps teams ship Trellis features fast.
        </p>
        <p data-chat-message-id="m2" data-chat-message-role="agent">
          Confirmed: trellis release gate is green.
        </p>
      </div>
    </div>
  )
}

afterEach(() => {
  cleanup()
})

describe('ChatFindBar', () => {
  it('highlights matches, displays current/total, navigates with Enter / Shift+Enter / buttons, and cleans up on Esc or close', () => {
    render(<FindHarness />)

    const input = screen.getByTestId('chat-find-input')
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('0/0')
    expect(screen.getByTestId('chat-find-prev')).toBeDisabled()
    expect(screen.getByTestId('chat-find-next')).toBeDisabled()

    fireEvent.change(input, { target: { value: 'trellis' } })
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('1/3')
    const marks = document.querySelectorAll('mark[data-chat-find-mark="true"]')
    expect(marks).toHaveLength(3)
    expect(marks[0]).toHaveAttribute('data-chat-find-active', 'true')
    expect(marks[1]).toHaveAttribute('data-chat-find-active', 'false')

    // Next via Enter -> 2/3
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('2/3')
    expect(marks[1]).toHaveAttribute('data-chat-find-active', 'true')

    // Next via down button -> 3/3
    fireEvent.click(screen.getByTestId('chat-find-next'))
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('3/3')
    expect(marks[2]).toHaveAttribute('data-chat-find-active', 'true')

    // Wrap around -> 1/3
    fireEvent.click(screen.getByTestId('chat-find-next'))
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('1/3')

    // Previous via Shift+Enter -> 3/3
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByTestId('chat-find-count')).toHaveTextContent('3/3')

    // Escape closes bar and strips all <mark> highlights cleanly
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('chat-find-bar')).toBeNull()
    expect(document.querySelectorAll('mark[data-chat-find-mark="true"]')).toHaveLength(0)
  })
})
