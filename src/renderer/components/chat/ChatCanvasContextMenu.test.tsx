import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { copyTextMock, toastMock } = vi.hoisted(() => ({
  copyTextMock: vi.fn(async () => true),
  toastMock: { success: vi.fn(), error: vi.fn() }
}))

vi.mock('@/lib/copy-text', () => ({
  copyText: copyTextMock
}))

vi.mock('sonner', () => ({
  toast: toastMock
}))

import type { ToolCall } from '@/lib/acp-api'
import { type ChatMessage, useAcpStore } from '@/stores/acp-store'
import { buildChatContextCopyText, useChatCanvasContextMenu } from './ChatCanvasContextMenu'

function makeMessage(
  overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role'>
): ChatMessage {
  return {
    blocks: [{ type: 'text', text: '' }],
    streaming: false,
    timestamp: 100,
    seq: 1,
    ...overrides
  }
}

function Harness({
  sessionId,
  onOpenFind,
  onCloseTab
}: {
  sessionId: string
  onOpenFind: () => void
  onCloseTab: () => void
}): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const { onContextMenu, menu } = useChatCanvasContextMenu({
    rootRef,
    sessionId,
    onOpenFind,
    onCloseTab
  })

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: test harness mirroring AgentChatPanel
    <div ref={rootRef} data-testid="canvas-root" onContextMenu={onContextMenu}>
      <div data-testid="row-user-margin">
        <div data-testid="msg-user-1" data-chat-message-id="m-user-1" data-chat-message-role="user">
          你好，帮我查一下日志
        </div>
      </div>
      <div data-radix-collapsible-content="" data-testid="turn-activity-block">
        <div data-chat-message-id="m-narr-1" data-chat-message-role="agent">
          正在读取工具输出…
        </div>
      </div>
      <div
        data-testid="msg-agent-1"
        data-chat-message-id="m-agent-1"
        data-chat-message-role="agent"
      >
        已经定位到原因并修复完成。
      </div>
      <textarea data-testid="composer-input" defaultValue="draft" />
      {menu}
    </div>
  )
}

beforeEach(() => {
  copyTextMock.mockReset()
  copyTextMock.mockResolvedValue(true)
  toastMock.success.mockReset()
  toastMock.error.mockReset()
  useAcpStore.setState({
    messages: {
      'sess-42': [
        makeMessage({
          id: 'm-user-1',
          role: 'user',
          blocks: [{ type: 'text', text: '你好，帮我查一下日志' }],
          seq: 1,
          timestamp: 10
        }),
        makeMessage({
          id: 'm-thought-1',
          role: 'thought',
          blocks: [{ type: 'text', text: 'internal thinking' }],
          seq: 2,
          timestamp: 11
        }),
        makeMessage({
          id: 'm-narr-1',
          role: 'agent',
          blocks: [{ type: 'text', text: '正在读取工具输出…' }],
          seq: 3,
          timestamp: 12
        }),
        makeMessage({
          id: 'm-agent-1',
          role: 'agent',
          blocks: [{ type: 'text', text: '已经定位到原因并修复完成。' }],
          seq: 5,
          timestamp: 14
        })
      ]
    },
    toolCalls: {
      'sess-42': [
        {
          toolCallId: 'tool-1',
          title: 'Read file',
          status: 'completed',
          seq: 4,
          timestamp: 13
        } as ToolCall
      ]
    }
  })
})

afterEach(() => {
  cleanup()
})

describe('ChatCanvasContextMenu', () => {
  it('builds context copy text with formal user + agent replies only (excluding thoughts, tools, and intermediate narration)', () => {
    const state = useAcpStore.getState()
    const context = buildChatContextCopyText(
      state.messages['sess-42'] ?? [],
      state.toolCalls['sess-42'] ?? []
    )
    expect(context).toBe('用户:\n你好，帮我查一下日志\n\n助手:\n已经定位到原因并修复完成。')
    expect(context).not.toContain('internal thinking')
    expect(context).not.toContain('正在读取工具输出')
  })

  it('renders all 4 layers, copies Y-hit formal message, ignores tool/thought blocks, copies context & session ID, opens find, and closes tab', async () => {
    const onOpenFind = vi.fn()
    const onCloseTab = vi.fn()
    render(<Harness sessionId="sess-42" onOpenFind={onOpenFind} onCloseTab={onCloseTab} />)

    // Mock vertical bounding rects so Y-band hit-test matches even from margin clicks.
    vi.spyOn(screen.getByTestId('msg-user-1'), 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 140,
      left: 200,
      right: 500,
      width: 300,
      height: 40,
      x: 200,
      y: 100,
      toJSON: () => ({})
    })
    vi.spyOn(screen.getByTestId('msg-agent-1'), 'getBoundingClientRect').mockReturnValue({
      top: 260,
      bottom: 320,
      left: 80,
      right: 500,
      width: 420,
      height: 60,
      x: 80,
      y: 260,
      toJSON: () => ({})
    })

    // 1. Right-click horizontal margin aligned with user message (Y=120) -> Copy message copies user message.
    fireEvent.contextMenu(screen.getByTestId('canvas-root'), { clientX: 20, clientY: 120 })
    expect(screen.getByTestId('chat-canvas-context-menu')).toBeInTheDocument()
    const copyMsgBtn = screen.getByTestId('chat-ctx-copy-message')
    expect(copyMsgBtn).toBeEnabled()
    fireEvent.click(copyMsgBtn)
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith('你好，帮我查一下日志'))

    // 2. Right-click on intermediate activity Y=200 (outside formal messages) -> Copy message is disabled.
    fireEvent.contextMenu(screen.getByTestId('turn-activity-block'), { clientX: 120, clientY: 200 })
    expect(screen.getByTestId('chat-ctx-copy-message')).toBeDisabled()

    // Click Find -> triggers onOpenFind.
    fireEvent.click(screen.getByTestId('chat-ctx-find'))
    expect(onOpenFind).toHaveBeenCalledTimes(1)

    // 3. Copy context -> excludes intermediate thinking/narration/tools.
    fireEvent.contextMenu(screen.getByTestId('canvas-root'), { clientX: 40, clientY: 280 })
    fireEvent.click(screen.getByTestId('chat-ctx-copy-context'))
    await waitFor(() =>
      expect(copyTextMock).toHaveBeenCalledWith(
        '用户:\n你好，帮我查一下日志\n\n助手:\n已经定位到原因并修复完成。'
      )
    )

    // 4. Copy session ID.
    fireEvent.contextMenu(screen.getByTestId('canvas-root'), { clientX: 40, clientY: 280 })
    fireEvent.click(screen.getByTestId('chat-ctx-copy-session-id'))
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith('sess-42'))

    // 5. Close tab (destructive red).
    fireEvent.contextMenu(screen.getByTestId('canvas-root'), { clientX: 40, clientY: 280 })
    const closeBtn = screen.getByTestId('chat-ctx-close-tab')
    expect(closeBtn.className).toContain('text-destructive')
    fireEvent.click(closeBtn)
    expect(onCloseTab).toHaveBeenCalledTimes(1)
  })

  it('leaves composer textarea right-click untouched so native/global edit menu works', () => {
    render(<Harness sessionId="sess-42" onOpenFind={vi.fn()} onCloseTab={vi.fn()} />)
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    screen.getByTestId('composer-input').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(screen.queryByTestId('chat-canvas-context-menu')).toBeNull()
  })
})
