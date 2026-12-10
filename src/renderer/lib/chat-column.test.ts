import { describe, expect, it } from 'vitest'
import { chatColumnWidthFromDrag, stepChatColumnWidth } from './chat-column'

describe('chatColumnWidthFromDrag', () => {
  it('moves the dragged edge with the pointer from either side', () => {
    // A centred column moves each edge by half the width change.
    expect(chatColumnWidthFromDrag('right', 768, 50)).toBe(868)
    expect(chatColumnWidthFromDrag('left', 768, -50)).toBe(868)
    expect(chatColumnWidthFromDrag('right', 768, -50)).toBe(668)
    expect(chatColumnWidthFromDrag('left', 768, 50)).toBe(668)
  })

  it('clamps both directions to the stored bounds', () => {
    expect(chatColumnWidthFromDrag('right', 768, 10_000)).toBe(1200)
    expect(chatColumnWidthFromDrag('left', 768, 10_000)).toBe(400)
  })
})

describe('stepChatColumnWidth', () => {
  it('steps and clamps the width', () => {
    expect(stepChatColumnWidth(768, 16)).toBe(784)
    expect(stepChatColumnWidth(768, -16)).toBe(752)
    expect(stepChatColumnWidth(1200, 16)).toBe(1200)
    expect(stepChatColumnWidth(400, -16)).toBe(400)
  })
})
