import { fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ToolCall } from '@/lib/acp-api'
import { ToolCallCard } from '../../ToolCallCard'
import {
  botItemToActivityRow,
  extractBotItemInput,
  extractBotItemResult,
  isBotItemToolCall,
  isPlaceholderBotItemToolCall
} from './bot-item-activity'

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    useReducedMotion: () => true
  }
})

function itemCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    toolCallId: 'tool-item-1',
    title: 'bot_item_add',
    kind: 'other',
    status: 'completed',
    rawInput: { title: 'Ship release', status: 'waiting' },
    ...overrides
  }
}

describe('bot-item-activity adapter', () => {
  it('recognizes prefixed and unprefixed bot_item_* tool names', () => {
    expect(isBotItemToolCall(itemCall())).toBe(true)
    expect(isBotItemToolCall(itemCall({ title: 'mcp__troupe__bot_item_set' }))).toBe(true)
    expect(isBotItemToolCall(itemCall({ title: 'mcp__troupe__bot_item_done' }))).toBe(true)
    expect(isBotItemToolCall(itemCall({ title: 'mcp__troupe__bot_item_cancel' }))).toBe(true)
    expect(isBotItemToolCall(itemCall({ title: 'mcp__troupe__bot_item_comment' }))).toBe(true)
    expect(isBotItemToolCall(itemCall({ title: 'mcp__troupe__bot_item_list' }))).toBe(false)
    expect(isBotItemToolCall(itemCall({ title: 'Read file', rawInput: { path: '/tmp/a' } }))).toBe(
      false
    )
  })

  it('unwraps Antigravity and OpenCode envelopes for bot_item tools', () => {
    const antigravity = itemCall({
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'troupe',
        ToolName: 'bot_item_set',
        Arguments: { id: '154', status: 'waiting', waitingNote: 'CI' }
      },
      rawOutput: undefined,
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({ item: { id: '154', title: 'AG item', status: 'waiting' } })
          }
        }
      ]
    })
    expect(isBotItemToolCall(antigravity)).toBe(true)
    expect(extractBotItemInput(antigravity)).toMatchObject({
      operation: 'set',
      id: '154',
      status: 'waiting',
      waitingNote: 'CI'
    })
    expect(botItemToActivityRow(antigravity)).toMatchObject({
      subject: '#154',
      summary: '等待中'
    })
    expect(extractBotItemResult(antigravity)).toMatchObject({
      id: '154',
      title: 'AG item',
      status: 'waiting'
    })

    const opencode = itemCall({
      title: 'troupe_bot_item_comment',
      status: 'completed',
      rawInput: JSON.stringify({ id: '154', body: 'From OpenCode' })
    })
    expect(isBotItemToolCall(opencode)).toBe(true)
    expect(botItemToActivityRow(opencode)).toMatchObject({
      verb: '已评论',
      subject: '#154',
      summary: 'From OpenCode'
    })
  })

  it('accepts rawInput as either an object or a JSON string', () => {
    const objectInput = extractBotItemInput(
      itemCall({ rawInput: { id: '154', status: 'waiting', waitingNote: 'tests' } })
    )
    expect(objectInput).toMatchObject({
      operation: 'add',
      id: '154',
      status: 'waiting',
      waitingNote: 'tests'
    })
    const stringInput = extractBotItemInput(
      itemCall({
        title: 'bot_item_set',
        rawInput: JSON.stringify({ id: '154', status: 'waiting', waitingNote: 'CI' })
      })
    )
    expect(stringInput).toMatchObject({
      operation: 'set',
      id: '154',
      status: 'waiting',
      waitingNote: 'CI'
    })
  })

  it('maps add/set/done/cancel/comment to item rows', () => {
    expect(
      botItemToActivityRow(
        itemCall({
          toolCallId: 'add-1',
          rawInput: { title: 'Ship release' },
          rawOutput: { id: '154', title: 'Ship release', status: 'planned', botSlug: 'dev' }
        })
      )
    ).toMatchObject({
      id: 'add-1',
      kind: 'item',
      status: 'done',
      verb: '已创建事项',
      subject: '#154',
      summary: 'Ship release'
    })

    expect(
      botItemToActivityRow(
        itemCall({
          title: 'mcp__troupe__bot_item_set',
          rawInput: '{"id":"154","status":"waiting"}'
        })
      )
    ).toMatchObject({
      kind: 'item',
      status: 'done',
      verb: '已更新事项',
      subject: '#154',
      summary: '等待中'
    })

    expect(
      botItemToActivityRow(
        itemCall({
          title: 'bot_item_done',
          rawInput: { id: '154' },
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({ item: { id: '154', title: 'Ship release', status: 'done' } })
              }
            }
          ]
        })
      )
    ).toMatchObject({
      verb: '已结单',
      subject: '#154',
      summary: 'Ship release'
    })

    expect(
      botItemToActivityRow(
        itemCall({ title: 'bot_item_cancel', rawInput: { id: '154', note: 'duplicate' } })
      )
    ).toMatchObject({ verb: '已取消事项', subject: '#154', summary: 'duplicate' })

    expect(
      botItemToActivityRow(
        itemCall({ title: 'bot_item_comment', rawInput: { id: '154', body: 'Ready for review' } })
      )
    ).toMatchObject({ verb: '已评论', subject: '#154', summary: 'Ready for review' })
  })

  it('maps running states and formats UUID item ids compactly without leaking them whole', () => {
    const running = botItemToActivityRow(
      itemCall({
        toolCallId: 'running-1',
        title: 'bot_item_comment',
        status: 'in_progress',
        rawInput: { id: '123e4567-e89b-12d3-a456-426614174000', body: 'Working' }
      })
    )
    expect(running).toMatchObject({
      kind: 'item',
      status: 'running',
      verb: '正在添加评论',
      summary: 'Working'
    })
    expect(running.subject).toMatch(/^#/)
    expect(running.subject).not.toContain('123e4567-e89b-12d3-a456-426614174000')
  })

  it('prefers the backend global number over a UUID-truncated subject', () => {
    const call = itemCall({
      title: 'bot_item_add',
      rawInput: { title: 'Ship release' },
      rawOutput: {
        id: '123e4567-e89b-12d3-a456-426614174000',
        number: 1,
        title: 'Ship release',
        status: 'planned',
        botSlug: 'dev'
      }
    })
    expect(extractBotItemResult(call)).toMatchObject({ number: 1 })
    expect(botItemToActivityRow(call).subject).toBe('#1')
  })

  it('hides supplied item text on failure and keeps the reason in the drawer', () => {
    const failed = botItemToActivityRow(
      itemCall({
        status: 'failed',
        title: 'bot_item_comment',
        rawInput: { id: '154', body: 'sk-1234567890abcdef secret token' },
        rawOutput: { error: 'item 154 is closed' }
      })
    )
    expect(failed).toMatchObject({
      kind: 'item',
      status: 'failed',
      verb: '评论失败',
      summary: ''
    })
    expect(failed.summary).not.toContain('sk-1234567890abcdef')
    expect(failed.detail?.error).toBe('item 154 is closed')
  })

  it('extracts item identity from structured content JSON', () => {
    const result = extractBotItemResult(
      itemCall({
        title: 'bot_item_set',
        rawOutput: undefined,
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: JSON.stringify({
                item: { id: '154', title: 'Ship release', status: 'waiting', waitingNote: 'CI' }
              })
            }
          }
        ]
      })
    )
    expect(result).toMatchObject({ id: '154', title: 'Ship release', status: 'waiting' })
  })
})

describe('ToolCallCard item integration', () => {
  it('renders bot_item_* through the shared ActivityStatusRow', () => {
    const { container } = render(
      createElement(ToolCallCard, {
        toolCall: itemCall({
          rawInput: { title: 'Ship release' },
          rawOutput: { id: '154', title: 'Ship release', status: 'planned', botSlug: 'dev' }
        })
      })
    )
    const row = container.querySelector('[data-activity-row]')
    expect(row).toHaveAttribute('data-kind', 'item')
    expect(row).toHaveAttribute('data-status', 'done')
    expect(row).toHaveTextContent('已创建事项')
    expect(row).toHaveTextContent('#154')
    expect(row).toHaveTextContent('Ship release')
    expect(screen.queryByText(/"title"/)).toBeNull()
  })

  it('shows the failure reason only after expanding the item row', () => {
    const { container } = render(
      createElement(ToolCallCard, {
        toolCall: itemCall({
          status: 'failed',
          title: 'bot_item_done',
          rawInput: { id: '154' },
          rawOutput: { error: 'item 154 is already closed' }
        })
      })
    )
    const row = container.querySelector('[data-activity-row]')
    expect(row).toHaveAttribute('data-status', 'failed')
    expect(row).toHaveTextContent('结单失败')
    expect(screen.queryByText('item 154 is already closed')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /结单失败/ }))
    expect(screen.getByTestId('activity-row-error')).toHaveTextContent('item 154 is already closed')
  })
})

describe('bot-item placeholder shells', () => {
  it('flags no-id generic placeholder rows but keeps real numbered rows and failed rows', () => {
    expect(
      isPlaceholderBotItemToolCall(
        itemCall({ title: 'bot_item_add', rawInput: {}, rawOutput: undefined })
      )
    ).toBe(true)
    expect(
      isPlaceholderBotItemToolCall(
        itemCall({ title: 'bot_item_cancel', rawInput: {}, rawOutput: undefined })
      )
    ).toBe(true)
    expect(
      isPlaceholderBotItemToolCall(
        itemCall({ title: 'bot_item_set', rawInput: {}, rawOutput: undefined })
      )
    ).toBe(true)
    expect(
      isPlaceholderBotItemToolCall(
        itemCall({
          title: 'bot_item_add',
          rawInput: { title: 'Ship release' },
          rawOutput: { id: '154', number: 154, title: 'Ship release', status: 'planned' }
        })
      )
    ).toBe(false)
    expect(
      isPlaceholderBotItemToolCall(
        itemCall({ title: 'bot_item_add', status: 'failed', rawInput: {}, rawOutput: undefined })
      )
    ).toBe(false)
  })

  it('recognizes bot_item_snooze and maps it to an item activity row', () => {
    const call = itemCall({
      title: 'bot_item_snooze',
      rawInput: { id: '154', snoozedUntil: 9_000 },
      rawOutput: { item: { id: '154', number: 154, title: 'Ship release', status: 'snoozed' } }
    })
    expect(isBotItemToolCall(call)).toBe(true)
    expect(extractBotItemInput(call)).toMatchObject({ operation: 'snooze', id: '154' })
    expect(botItemToActivityRow(call)).toMatchObject({
      kind: 'item',
      subject: '#154',
      summary: 'Ship release'
    })
  })
})
