import { fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ToolCall } from '@/lib/acp-api'
import { ToolCallCard } from '../../ToolCallCard'
import {
  botMemoryToActivityRow,
  extractBotMemoryInput,
  isBotMemoryToolCall
} from './bot-memory-activity'

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    useReducedMotion: () => true
  }
})

function memoryCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    toolCallId: 'tool-memory-1',
    title: 'bot_memory_save',
    kind: 'other',
    status: 'completed',
    rawInput: { fact: 'Ships on Fridays', topic: 'release' },
    ...overrides
  }
}

describe('bot-memory-activity adapter', () => {
  it('recognizes bot_memory_save and bot_memory_forget by title or schema', () => {
    expect(isBotMemoryToolCall(memoryCall())).toBe(true)
    expect(
      isBotMemoryToolCall(memoryCall({ title: 'mcp__troupe__bot_memory_forget', rawInput: {} }))
    ).toBe(true)
    expect(
      isBotMemoryToolCall(memoryCall({ title: 'save a fact', rawInput: { fact: 'Use pnpm' } }))
    ).toBe(true)
    expect(
      isBotMemoryToolCall(memoryCall({ title: 'forget', rawInput: { needle: 'fridays' } }))
    ).toBe(true)
    expect(
      isBotMemoryToolCall(memoryCall({ title: 'Read file', rawInput: { path: '/tmp/a.ts' } }))
    ).toBe(false)
  })

  it('extracts save and forget inputs from string or object rawInput', () => {
    const antigravity = memoryCall({
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'troupe',
        ToolName: 'bot_memory_save',
        Arguments: { fact: 'Antigravity remembers this', topic: 'ag' }
      }
    })
    expect(isBotMemoryToolCall(antigravity)).toBe(true)
    expect(extractBotMemoryInput(antigravity)).toMatchObject({
      operation: 'save',
      fact: 'Antigravity remembers this',
      topic: 'ag'
    })
    expect(botMemoryToActivityRow(antigravity)).toMatchObject({
      verb: '已记住',
      summary: 'Antigravity remembers this',
      meta: '#ag'
    })
    const opencode = memoryCall({
      title: 'troupe_bot_memory_forget',
      rawInput: JSON.stringify({ needle: 'opencode fact' })
    })
    expect(isBotMemoryToolCall(opencode)).toBe(true)
    expect(extractBotMemoryInput(opencode)).toMatchObject({
      operation: 'forget',
      needle: 'opencode fact'
    })
    expect(extractBotMemoryInput(memoryCall())).toMatchObject({
      operation: 'save',
      fact: 'Ships on Fridays',
      topic: 'release'
    })
    expect(
      extractBotMemoryInput(
        memoryCall({
          title: 'bot_memory_forget',
          rawInput: { needle: 'fridays' }
        })
      )
    ).toMatchObject({ operation: 'forget', needle: 'fridays' })
    expect(
      extractBotMemoryInput(
        memoryCall({
          title: 'mcp__troupe__bot_memory_save',
          rawInput: JSON.stringify({ fact: 'String input fact', topic: 'release' })
        })
      )
    ).toMatchObject({ operation: 'save', fact: 'String input fact', topic: 'release' })
    expect(
      extractBotMemoryInput(
        memoryCall({
          title: 'mcp__troupe__bot_memory_forget',
          rawInput: JSON.stringify({ needle: 'fridays' })
        })
      )
    ).toMatchObject({ operation: 'forget', needle: 'fridays' })
  })

  it('maps running save/forget calls to the spinning present-tense row', () => {
    for (const status of ['pending', 'in_progress'] as const) {
      expect(botMemoryToActivityRow(memoryCall({ status }))).toMatchObject({
        kind: 'memory',
        status: 'running',
        verb: '正在记录记忆',
        summary: 'Ships on Fridays'
      })
      expect(
        botMemoryToActivityRow(
          memoryCall({
            status,
            title: 'bot_memory_forget',
            rawInput: { needle: 'fridays' }
          })
        )
      ).toMatchObject({
        kind: 'memory',
        status: 'running',
        verb: '正在遗忘记忆',
        summary: 'fridays'
      })
    }
  })

  it('maps successful save/forget calls to a single-line summary and topic tag', () => {
    const saved = botMemoryToActivityRow(
      memoryCall({
        rawInput: { fact: 'Ships on Fridays\nand Mondays', topic: 'memory/release.md' }
      })
    )
    expect(saved).toMatchObject({
      id: 'tool-memory-1',
      kind: 'memory',
      status: 'done',
      verb: '已记住',
      summary: 'Ships on Fridays and Mondays',
      meta: '#release'
    })
    expect(saved.detail).toBeUndefined()

    const withoutTopic = botMemoryToActivityRow(
      memoryCall({ rawInput: { fact: 'Use pnpm for installs' } })
    )
    expect(withoutTopic.meta).toBeUndefined()
    expect(withoutTopic.summary).toBe('Use pnpm for installs')

    const forgotten = botMemoryToActivityRow(
      memoryCall({
        title: 'bot_memory_forget',
        rawInput: { needle: 'fridays' },
        rawOutput: { removed: 1 }
      })
    )
    expect(forgotten).toMatchObject({
      kind: 'memory',
      status: 'done',
      verb: '已遗忘',
      summary: 'fridays'
    })
  })

  it('maps failed calls to a generic row with the reason behind the drawer', () => {
    const failed = botMemoryToActivityRow(
      memoryCall({
        status: 'failed',
        rawInput: { fact: 'sk-1234567890abcdef secret token' },
        rawOutput: {
          error: 'that looks like a credential: store it in the host vault, not in memory'
        }
      })
    )
    expect(failed).toMatchObject({
      kind: 'memory',
      status: 'failed',
      verb: '记忆写入失败',
      summary: ''
    })
    expect(failed.summary).not.toContain('sk-1234567890abcdef')
    expect(failed.detail?.error).toBe(
      'that looks like a credential: store it in the host vault, not in memory'
    )
  })

  it('extracts an error reason from structured content JSON without pouring raw JSON on the row', () => {
    const failed = botMemoryToActivityRow(
      memoryCall({
        status: 'failed',
        rawInput: { needle: 'secret-needle' },
        rawOutput: undefined,
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: JSON.stringify({ error: 'a memory search needs at least 3 characters' })
            }
          }
        ]
      })
    )
    expect(failed.summary).toBe('')
    expect(failed.detail?.error).toBe('a memory search needs at least 3 characters')
  })
})

describe('ToolCallCard memory integration', () => {
  it('renders bot_memory_save through the shared ActivityStatusRow', () => {
    const { container } = render(
      createElement(ToolCallCard, {
        toolCall: memoryCall({
          rawInput: { fact: 'Use pnpm for installs', topic: 'tooling' }
        })
      })
    )
    const row = container.querySelector('[data-activity-row]')
    expect(row).toHaveAttribute('data-kind', 'memory')
    expect(row).toHaveAttribute('data-status', 'done')
    expect(row).toHaveTextContent('已记住')
    expect(row).toHaveTextContent('Use pnpm for installs')
    expect(row).toHaveTextContent('#tooling')
    expect(screen.queryByText(/"fact"/)).toBeNull()
  })

  it('shows the failure reason only after expanding the memory row', () => {
    const { container } = render(
      createElement(ToolCallCard, {
        toolCall: memoryCall({
          status: 'failed',
          rawInput: { fact: 'ghp_1234567890abcdef secret' },
          rawOutput: { error: 'that looks like a credential' }
        })
      })
    )
    const row = container.querySelector('[data-activity-row]')
    expect(row).toHaveAttribute('data-status', 'failed')
    expect(row).toHaveTextContent('记忆写入失败')
    expect(row).not.toHaveTextContent('ghp_1234567890abcdef')
    expect(screen.queryByText('that looks like a credential')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /记忆写入失败/ }))
    expect(screen.getByTestId('activity-row-error')).toHaveTextContent(
      'that looks like a credential'
    )
  })
})
