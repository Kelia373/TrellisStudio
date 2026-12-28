import { describe, expect, it } from 'vitest'
import {
  captureGroupChatReadingAnchor,
  getGroupChatReadingAnchor,
  isNearLatestEdge,
  resetGroupChatReadingAnchorsForTesting,
  restoreGroupChatReadingAnchor,
  saveGroupChatReadingAnchor
} from './group-chat-reading-position'

function makeRect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    height: bottom - top,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({})
  } as DOMRect
}

function makeScroller(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  messages: Array<{ id: string; top: number; bottom: number }>
): HTMLElement {
  const scroller = document.createElement('div')
  scroller.scrollTop = scrollTop
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: scrollHeight })
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: clientHeight })
  scroller.getBoundingClientRect = () => makeRect(0, clientHeight)
  for (const message of messages) {
    const row = document.createElement('div')
    row.dataset.groupMessageId = message.id
    row.getBoundingClientRect = () => makeRect(message.top, message.bottom)
    scroller.appendChild(row)
  }
  return scroller
}

describe('group-chat-reading-position', () => {
  it('detects the latest edge within the bottom threshold and keeps groups isolated in memory', () => {
    expect(isNearLatestEdge({ scrollTop: 800, clientHeight: 200, scrollHeight: 1000 })).toBe(true)
    expect(isNearLatestEdge({ scrollTop: 700, clientHeight: 200, scrollHeight: 1000 })).toBe(false)

    saveGroupChatReadingAnchor('g1', {
      scrollTop: 250,
      messageId: 'm1',
      offset: -10,
      atLatest: false
    })
    saveGroupChatReadingAnchor('g2', {
      scrollTop: 400,
      messageId: 'n2',
      offset: 0,
      atLatest: false
    })
    expect(getGroupChatReadingAnchor('g1')?.scrollTop).toBe(250)
    expect(getGroupChatReadingAnchor('g2')?.scrollTop).toBe(400)

    resetGroupChatReadingAnchorsForTesting()
    expect(getGroupChatReadingAnchor('g1')).toBeUndefined()
    expect(getGroupChatReadingAnchor('g2')).toBeUndefined()
  })

  it('captures the first visible message anchor and restores by message offset when layout is measurable', () => {
    const before = makeScroller(300, 1000, 200, [
      { id: 'm1', top: -100, bottom: 100 },
      { id: 'm2', top: 120, bottom: 240 }
    ])
    const anchor = captureGroupChatReadingAnchor(before)
    expect(anchor).toEqual({
      scrollTop: 300,
      messageId: 'm1',
      offset: -100,
      atLatest: false
    })

    // Same content shifted down by 300px in a fresh viewport at scrollTop 0.
    const after = makeScroller(0, 1600, 200, [
      { id: 'm1', top: 500, bottom: 700 },
      { id: 'm2', top: 720, bottom: 840 }
    ])
    restoreGroupChatReadingAnchor(after, anchor)
    expect(after.scrollTop).toBe(600)
  })

  it('falls back to saved scrollTop when the anchor message is not measurable and jumps to latest for atLatest anchors', () => {
    const scroller = makeScroller(0, 1000, 200, [{ id: 'm1', top: 0, bottom: 0 }])
    restoreGroupChatReadingAnchor(scroller, {
      scrollTop: 275,
      messageId: 'missing',
      offset: 12,
      atLatest: false
    })
    expect(scroller.scrollTop).toBe(275)

    restoreGroupChatReadingAnchor(scroller, {
      scrollTop: 275,
      messageId: 'm1',
      offset: 0,
      atLatest: true
    })
    expect(scroller.scrollTop).toBe(1000)
  })
})
