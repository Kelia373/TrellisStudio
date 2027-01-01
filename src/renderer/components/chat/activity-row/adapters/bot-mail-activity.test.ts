import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolCall } from '@/lib/acp-api'
import type { BotMail } from '@/lib/bot-mail-api'
import type { BotView } from '@/lib/bots-api'

const { mailApi, workspaceMock, openBotChat } = vi.hoisted(() => ({
  mailApi: {
    getBotMail: vi.fn(),
    getBotMailThread: vi.fn()
  },
  workspaceMock: {
    bots: [] as BotView[]
  },
  openBotChat: vi.fn()
}))

vi.mock('@/lib/bot-mail-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bot-mail-api')>('@/lib/bot-mail-api')
  return {
    ...actual,
    getBotMail: mailApi.getBotMail,
    getBotMailThread: mailApi.getBotMailThread
  }
})

vi.mock('@/stores/bot-workspace-store', () => {
  const useBotWorkspaceStore = Object.assign(
    (selector: (state: { bots: BotView[] }) => unknown) => selector({ bots: workspaceMock.bots }),
    {
      getState: () => ({ bots: workspaceMock.bots, openBotChat })
    }
  )
  return { useBotWorkspaceStore }
})

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    useReducedMotion: () => true
  }
})

import { workingBotSlugs } from '@/lib/bot-working'
import { resetChatActivity, seedChatActivity } from '@/lib/test-utils/chat-activity'
import { useAcpStore } from '@/stores/acp-store'
import { useBotMailStore } from '@/stores/bot-mail-store'
import { ToolCallCard } from '../../ToolCallCard'
import { BotSendActivityRow } from '../BotSendActivityRow'
import {
  botMailToActivityRow,
  extractBotSendInput,
  extractBotSendResult,
  isBotSendToolCall
} from './bot-mail-activity'

const WRITER: BotView = {
  slug: 'writer',
  name: 'Writer',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 10,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/writer'
}

const DEVELOPER: BotView = { ...WRITER, slug: 'dev', name: 'DevelopmentBot' }

function mail(overrides: Partial<BotMail> & Pick<BotMail, 'id' | 'threadId'>): BotMail {
  return {
    fromBotSlug: 'arch',
    toBotSlug: 'writer',
    msgType: 'question',
    subject: 'Check the build',
    body: 'Please check the latest build',
    hopCount: 1,
    status: 'queued',
    createdAt: 1000,
    updatedAt: 1000,
    diffOnly: false,
    ...overrides
  }
}

function botSendCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    toolCallId: 'tool-bot-send',
    title: 'bot_send',
    kind: 'other',
    status: 'completed',
    rawInput: {
      to_bot_slug: 'writer',
      msg_type: 'question',
      subject: 'Check the build',
      body: 'Please check the latest build'
    },
    rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'queued' },
    ...overrides
  }
}

beforeEach(() => {
  workspaceMock.bots = [DEVELOPER, WRITER]
  mailApi.getBotMail.mockReset()
  mailApi.getBotMailThread.mockReset()
  mailApi.getBotMailThread.mockResolvedValue({
    ok: true,
    data: { threadId: 'thread-1', messages: [] }
  })
  openBotChat.mockReset()
  useBotMailStore.getState().reset()
  resetChatActivity()
  useAcpStore.setState({ sessionIndex: [] as never, sessions: {} as never })
})

afterEach(() => {
  useBotMailStore.getState().reset()
  resetChatActivity()
  useAcpStore.setState({ sessionIndex: [] as never, sessions: {} as never })
})

describe('bot-mail-activity adapter', () => {
  it('maps queued mail to a neutral queued row', () => {
    const queuedQuestion = botMailToActivityRow(
      mail({ id: 'mail-1', threadId: 'thread-1', status: 'queued', msgType: 'question' }),
      [DEVELOPER, WRITER]
    )
    expect(queuedQuestion).toMatchObject({
      id: 'mail-1',
      kind: 'dispatch',
      status: 'queued',
      verb: '已询问',
      subject: 'Writer',
      summary: 'Check the build'
    })
    expect(queuedQuestion.summary).not.toContain('mail-1')
    expect(queuedQuestion.summary).not.toContain('thread-1')
    expect(queuedQuestion.detail?.body).toBe('Please check the latest build')

    const queuedHandoff = botMailToActivityRow(
      mail({ id: 'mail-2', threadId: 'thread-2', status: 'queued', msgType: 'handoff' }),
      [WRITER]
    )
    expect(queuedHandoff).toMatchObject({ status: 'queued', verb: '已交给' })
  })

  it('maps status sync mail to 已同步 with its task type badge and glyph', () => {
    for (const status of ['queued', 'delivered', 'replied'] as const) {
      const row = botMailToActivityRow(
        mail({
          id: 'mail-status',
          threadId: 'thread-status',
          status,
          msgType: 'status',
          subject: 'Build finished'
        }),
        [WRITER]
      )
      expect(row).toMatchObject({
        status: status === 'replied' ? 'done' : status === 'queued' ? 'queued' : 'running',
        verb: '已同步',
        glyph: 'status'
      })
      expect(row.detail?.taskType).toEqual({ label: '状态同步', raw: 'status' })
    }
  })

  it('carries the handoff/question task type label and glyph', () => {
    const handoff = botMailToActivityRow(
      mail({ id: 'mail-h', threadId: 'thread-h', msgType: 'handoff', status: 'delivered' }),
      [WRITER]
    )
    expect(handoff).toMatchObject({ verb: '已交给', glyph: 'handoff' })
    expect(handoff.detail?.taskType).toEqual({ label: '移交任务', raw: 'handoff' })

    const question = botMailToActivityRow(
      mail({ id: 'mail-q', threadId: 'thread-q', msgType: 'question', status: 'delivered' }),
      [WRITER]
    )
    expect(question).toMatchObject({ verb: '已询问', glyph: 'question' })
    expect(question.detail?.taskType).toEqual({ label: '询问', raw: 'question' })
  })

  it('maps delivered/running mail to the spinning running row', () => {
    for (const status of ['delivered', 'running', 'delivering'] as const) {
      const question = botMailToActivityRow(
        mail({ id: 'mail-run', threadId: 'thread-run', status, msgType: 'question' }),
        [WRITER]
      )
      expect(question).toMatchObject({ status: 'running', verb: '已询问', subject: 'Writer' })

      const handoff = botMailToActivityRow(
        mail({
          id: 'mail-run-2',
          threadId: 'thread-run-2',
          status,
          msgType: 'handoff'
        }),
        [WRITER]
      )
      expect(handoff).toMatchObject({ status: 'running', verb: '已交给' })
    }
  })

  it('maps replied/completed mail to done with the reply body and task-session action', () => {
    for (const status of ['replied', 'completed'] as const) {
      const source = mail({
        id: 'mail-done',
        threadId: 'thread-done',
        status,
        subject: 'Check the build',
        sessionId: 'session-task',
        updatedAt: 9000
      })
      const row = botMailToActivityRow(
        {
          ...source,
          replyBody: 'Build is green after one retry'
        },
        [DEVELOPER, WRITER]
      )
      expect(row).toMatchObject({
        status: 'done',
        verb: '已回复',
        subject: 'Writer',
        meta: '8s'
      })
      expect(row.detail?.body).toBe('Build is green after one retry')
      expect(row.detail?.metaLines?.join('\n')).toContain('mail-done')
      expect(row.action?.label).toBe('查看对话')
      row.action?.onClick()
      expect(openBotChat).toHaveBeenCalledWith(WRITER, 'session-task')
    }
  })

  it('maps failed/nack/timed_out mail to failed with the failure reason', () => {
    for (const status of ['failed', 'nack', 'timed_out', 'nacked'] as const) {
      const row = botMailToActivityRow(
        mail({
          id: 'mail-fail',
          threadId: 'thread-fail',
          status,
          msgType: 'nack',
          body: 'Target bot timed out'
        }),
        [WRITER]
      )
      expect(row).toMatchObject({ status: 'failed', verb: '派发失败', subject: 'Writer' })
      expect(row.detail?.error).toContain('Target bot timed out')
      expect(row.action).toBeUndefined()
    }

    const withReason = botMailToActivityRow(
      mail({
        id: 'mail-fail-2',
        threadId: 'thread-fail-2',
        status: 'nacked',
        msgType: 'question'
      }),
      [WRITER]
    )
    expect(withReason.detail?.error).toBe('派发失败')
  })

  it('maps needs_attention and resolves bot names with a slug fallback', () => {
    const row = botMailToActivityRow(
      mail({
        id: 'mail-wait',
        threadId: 'thread-wait',
        status: 'needs_attention',
        toBotSlug: 'unknown-bot'
      }),
      [WRITER]
    )
    expect(row).toMatchObject({
      status: 'needs_attention',
      verb: '需要确认',
      subject: 'unknown-bot'
    })
  })

  it('never leaks mail/thread ids or UUIDs in the single-line summary', () => {
    const row = botMailToActivityRow(
      mail({
        id: 'mail-secret-id',
        threadId: 'thread-secret-id',
        subject:
          'Review mail-secret-id thread-secret-id 123e4567-e89b-12d3-a456-426614174000\nsecond line'
      }),
      [WRITER]
    )
    expect(row.summary).not.toContain('mail-secret-id')
    expect(row.summary).not.toContain('thread-secret-id')
    expect(row.summary).not.toMatch(/123e4567-e89b-12d3-a456-426614174000/)
    expect(row.summary).not.toContain('\n')
  })
})

describe('bot_send tool-call recognition', () => {
  it('recognizes real bot_send by title or by its canonical schema-shaped input', () => {
    expect(isBotSendToolCall(botSendCall())).toBe(true)
    expect(
      isBotSendToolCall({
        ...botSendCall(),
        title: 'Send peer mail',
        rawInput: {
          to_bot_slug: 'writer',
          msg_type: 'question',
          subject: 'Check build',
          body: 'Please check'
        }
      })
    ).toBe(true)
    expect(
      isBotSendToolCall({
        ...botSendCall(),
        title: 'mcp__troupe__bot_send',
        rawInput: JSON.stringify({
          to_bot_slug: 'writer',
          msg_type: 'handoff',
          subject: 'Check build',
          body: 'Please check'
        })
      })
    ).toBe(true)
    expect(
      isBotSendToolCall(botSendCall({ title: 'Read file', rawInput: { path: '/tmp/a.ts' } }))
    ).toBe(false)
  })

  it('never treats an ordinary tool call or a target-less bot_send as a dispatch', () => {
    // A plain tool whose loose `to`/`type`/`body` arguments resemble peer
    // mail must stay a normal tool card, not "已交给 目标 Bot · 派发任务".
    const ordinary = botSendCall({
      title: 'send_message',
      rawInput: { to: 'team', type: 'status', body: 'Greeting complete' }
    })
    expect(isBotSendToolCall(ordinary)).toBe(false)

    // A malformed bot_send without a real target bot must not invent one.
    expect(
      isBotSendToolCall(botSendCall({ title: 'mcp__troupe__bot_send', rawInput: undefined }))
    ).toBe(false)
    expect(
      isBotSendToolCall(
        botSendCall({
          title: 'mcp__troupe__bot_send',
          rawInput: { to_bot_slug: 'Not A Slug', msg_type: 'handoff', subject: 'x', body: 'y' }
        })
      )
    ).toBe(false)
    expect(
      isBotSendToolCall(botSendCall({ title: 'bot_send', rawInput: { to_bot_slug: '' } }))
    ).toBe(false)
  })

  it('renders an ordinary quick-chat tool call as a normal card, not a dispatch row', () => {
    const { container } = render(
      createElement(ToolCallCard, {
        toolCall: botSendCall({
          toolCallId: 'tool-ordinary',
          title: 'send_message',
          rawInput: { to: 'team', type: 'status', body: 'Greeting complete' }
        })
      })
    )
    expect(container.querySelector('[data-activity-row]')).toBeNull()
    expect(container).not.toHaveTextContent('已交给')
    expect(container).not.toHaveTextContent('目标 Bot')
    expect(container).not.toHaveTextContent('派发任务')
  })

  it('extracts bot_send input and result from raw output or content text', () => {
    expect(extractBotSendInput(botSendCall())).toMatchObject({
      toBotSlug: 'writer',
      msgType: 'question',
      subject: 'Check the build'
    })
    expect(
      extractBotSendInput(
        botSendCall({
          title: 'mcp__troupe__bot_send',
          rawInput: JSON.stringify({
            to_bot_slug: 'writer',
            msg_type: 'status',
            subject: 'Restored string input',
            body: 'Deserialized history input'
          })
        })
      )
    ).toMatchObject({
      toBotSlug: 'writer',
      msgType: 'status',
      subject: 'Restored string input',
      body: 'Deserialized history input'
    })
    expect(extractBotSendResult(botSendCall())).toMatchObject({
      mailId: 'mail-1',
      threadId: 'thread-1',
      status: 'queued'
    })

    // Persisted history strips rawOutput: the result must still come from content.
    expect(
      extractBotSendResult(
        botSendCall({
          rawOutput: undefined,
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({
                  mail_id: 'mail-restored',
                  thread_id: 'thread-restored',
                  status: 'replied'
                })
              }
            }
          ]
        })
      )
    ).toMatchObject({
      mailId: 'mail-restored',
      threadId: 'thread-restored',
      status: 'done'
    })

    const contentResult = extractBotSendResult(
      botSendCall({
        rawOutput: undefined,
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: JSON.stringify({
                mail_id: 'mail-2',
                thread_id: 'thread-2',
                status: 'replied'
              })
            }
          }
        ]
      })
    )
    expect(contentResult).toMatchObject({
      mailId: 'mail-2',
      threadId: 'thread-2',
      status: 'done'
    })
  })

  it('unwraps Antigravity call_mcp_tool envelopes and all engine prefixes', () => {
    const antigravity = botSendCall({
      title: 'call_mcp_tool',
      rawInput: {
        ServerName: 'troupe',
        ToolName: 'bot_send',
        Arguments: {
          to: 'writer',
          type: 'question',
          subject: 'AG asks',
          body: 'Please check the AG build'
        }
      },
      rawOutput: undefined,
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              mail_id: 'mail-ag',
              thread_id: 'thread-ag',
              status: 'queued',
              to_bot_slug: 'writer'
            })
          }
        }
      ]
    })
    expect(isBotSendToolCall(antigravity)).toBe(true)
    expect(extractBotSendInput(antigravity)).toMatchObject({
      toBotSlug: 'writer',
      msgType: 'question',
      subject: 'AG asks',
      body: 'Please check the AG build'
    })
    expect(extractBotSendResult(antigravity)).toMatchObject({
      mailId: 'mail-ag',
      threadId: 'thread-ag',
      status: 'queued',
      toBotSlug: 'writer'
    })

    for (const title of [
      'mcp__troupe__bot_send',
      'mcp__trellis__bot_send',
      'mcp__troupe_bot_ab12cd34__bot_send',
      'troupe:bot_send',
      'bot_send',
      'troupe_bot_send',
      'troupe_bot_ab12cd34_bot_send'
    ]) {
      const call = botSendCall({
        title,
        rawInput: JSON.stringify({
          to_bot_slug: 'writer',
          msg_type: 'handoff',
          subject: `via ${title}`,
          body: 'engine payload'
        })
      })
      expect(isBotSendToolCall(call)).toBe(true)
      expect(extractBotSendInput(call)).toMatchObject({
        toBotSlug: 'writer',
        msgType: 'handoff',
        subject: `via ${title}`
      })
    }
  })
})

describe('BotSendActivityRow live integration', () => {
  it('intercepts a bot_send ToolCallCard and renders the shared activity row', async () => {
    mailApi.getBotMail.mockResolvedValue({
      ok: true,
      data: mail({ id: 'mail-1', threadId: 'thread-1', status: 'queued' })
    })
    const { container } = render(createElement(ToolCallCard, { toolCall: botSendCall() }))
    await waitFor(() => expect(container.querySelector('[data-activity-row]')).toBeInTheDocument())
    expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-kind', 'dispatch')
    expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-glyph', 'question')
    expect(screen.queryByText(/"status"/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /已询问/ }))
    expect(screen.getByTestId('activity-row-task-type')).toHaveTextContent('询问')
    expect(screen.getByTestId('activity-row-task-type')).toHaveTextContent('question')
  })

  it('follows queued → running → done → failed from live mail and busy task sessions', async () => {
    const queued = mail({ id: 'mail-1', threadId: 'thread-1', status: 'queued' })
    mailApi.getBotMail.mockResolvedValue({ ok: true, data: queued })
    const { container } = render(
      createElement(BotSendActivityRow, {
        toolCall: botSendCall({
          rawOutput: { mail_id: 'mail-1', thread_id: 'thread-1', status: 'queued' }
        })
      })
    )
    const row = (): Element | null => container.querySelector('[data-activity-row]')

    await waitFor(() => expect(row()).toHaveAttribute('data-status', 'queued'))

    act(() => {
      useAcpStore.setState({
        sessionIndex: [{ id: 'task-1', botSlug: 'writer', refId: 'thread:thread-1' }] as never
      })
      seedChatActivity({ 'task-1': { busy: true } })
    })
    await waitFor(() => expect(row()).toHaveAttribute('data-status', 'running'))

    const replied = mail({
      id: 'mail-1',
      threadId: 'thread-1',
      status: 'replied',
      sessionId: 'task-1',
      updatedAt: 5000
    })
    mailApi.getBotMail.mockResolvedValue({ ok: true, data: replied })
    mailApi.getBotMailThread.mockResolvedValue({
      ok: true,
      data: {
        threadId: 'thread-1',
        messages: [
          queued,
          mail({
            id: 'mail-reply',
            threadId: 'thread-1',
            msgType: 'reply',
            status: 'replied',
            replyToId: 'mail-1',
            body: 'Build is green'
          })
        ]
      }
    })
    await act(async () => {
      await useBotMailStore.getState().refresh('writer', 'mail-1', true)
    })
    await waitFor(() => expect(row()).toHaveAttribute('data-status', 'done'))
    fireEvent.click(screen.getByRole('button', { name: /已回复/ }))
    await waitFor(() => expect(screen.getByText('Build is green')).toBeInTheDocument())

    const nacked = mail({
      id: 'mail-1',
      threadId: 'thread-1',
      status: 'nacked',
      msgType: 'question',
      updatedAt: 7000
    })
    mailApi.getBotMail.mockResolvedValue({ ok: true, data: nacked })
    mailApi.getBotMailThread.mockResolvedValue({
      ok: true,
      data: {
        threadId: 'thread-1',
        messages: [
          nacked,
          mail({
            id: 'mail-nack',
            threadId: 'thread-1',
            msgType: 'nack',
            status: 'nacked',
            replyToId: 'mail-1',
            body: 'Target bot timed out'
          })
        ]
      }
    })
    await act(async () => {
      await useBotMailStore.getState().refresh('writer', 'mail-1', true)
    })
    await waitFor(() => expect(row()).toHaveAttribute('data-status', 'failed'))
    await waitFor(() =>
      expect(screen.getByTestId('activity-row-error')).toHaveTextContent('Target bot timed out')
    )
  })

  it('refetches tracked mail for a bot on a bots watch delta until it is terminal', async () => {
    mailApi.getBotMail
      .mockResolvedValueOnce({
        ok: true,
        data: mail({ id: 'mail-1', threadId: 'thread-1', status: 'queued' })
      })
      .mockResolvedValueOnce({
        ok: true,
        data: mail({ id: 'mail-1', threadId: 'thread-1', status: 'replied', updatedAt: 4000 })
      })
    await useBotMailStore.getState().refresh('writer', 'mail-1', true)
    expect(useBotMailStore.getState().mailsById['mail-1']?.status).toBe('queued')
    expect(mailApi.getBotMail).toHaveBeenCalledTimes(1)

    await useBotMailStore.getState().refreshForBot('writer')
    expect(useBotMailStore.getState().mailsById['mail-1']?.status).toBe('replied')
    expect(mailApi.getBotMail).toHaveBeenCalledTimes(2)

    await useBotMailStore.getState().refreshForBot('writer')
    expect(mailApi.getBotMail).toHaveBeenCalledTimes(2)
  })

  it('shows pending/failed tool-call fallback states without a mail id', () => {
    const pendingInput = {
      to_bot_slug: 'writer',
      msg_type: 'handoff',
      subject: 'Handoff review',
      body: 'Please review'
    }
    const { container, rerender } = render(
      createElement(BotSendActivityRow, {
        toolCall: botSendCall({
          status: 'in_progress',
          rawOutput: undefined,
          rawInput: pendingInput
        })
      })
    )
    expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-status', 'running')
    rerender(
      createElement(BotSendActivityRow, {
        toolCall: botSendCall({
          status: 'failed',
          rawOutput: { error: 'bot_send was rejected' },
          rawInput: pendingInput
        })
      })
    )
    expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-status', 'failed')
  })

  it('tracks an Antigravity-wrapped bot_send and renders its real target and status', async () => {
    mailApi.getBotMail.mockResolvedValue({
      ok: true,
      data: mail({
        id: 'mail-ag',
        threadId: 'thread-ag',
        status: 'queued',
        toBotSlug: 'writer',
        subject: 'AG asks',
        body: 'Please check the AG build'
      })
    })
    const antigravity = botSendCall({
      toolCallId: 'tool-ag-send',
      title: 'call_mcp_tool',
      status: 'completed',
      rawInput: {
        ServerName: 'troupe',
        ToolName: 'bot_send',
        Arguments: {
          to: 'writer',
          type: 'question',
          subject: 'AG asks',
          body: 'Please check the AG build'
        }
      },
      rawOutput: undefined,
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: JSON.stringify({
              mail_id: 'mail-ag',
              thread_id: 'thread-ag',
              status: 'queued',
              to_bot_slug: 'writer'
            })
          }
        }
      ]
    })
    const { container } = render(createElement(ToolCallCard, { toolCall: antigravity }))
    await waitFor(() => expect(mailApi.getBotMail).toHaveBeenCalledWith('writer', 'mail-ag'))
    await waitFor(() =>
      expect(container.querySelector('[data-activity-row]')).toHaveAttribute(
        'data-status',
        'queued'
      )
    )
    expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-glyph', 'question')
    expect(container.textContent).toContain('Writer')
    expect(container.textContent).toContain('AG asks')
    expect(useBotMailStore.getState().trackedSlugsById['mail-ag']).toBe('writer')
  })

  it('tracks a mail id even when the target slug is not yet known', async () => {
    mailApi.getBotMail.mockImplementation(async (slug: string) =>
      slug === 'writer'
        ? {
            ok: true,
            data: mail({
              id: 'mail-unknown-slug',
              threadId: 'thread-unknown',
              status: 'replied',
              toBotSlug: 'writer',
              subject: 'Discovered target'
            })
          }
        : { ok: false, message: 'not a participant' }
    )
    const call = botSendCall({
      toolCallId: 'tool-unknown-slug',
      title: 'troupe_bot_send',
      rawInput: undefined,
      rawOutput: { mail_id: 'mail-unknown-slug', thread_id: 'thread-unknown' }
    })
    const { container } = render(createElement(BotSendActivityRow, { toolCall: call }))
    await waitFor(() =>
      expect(mailApi.getBotMail).toHaveBeenCalledWith('writer', 'mail-unknown-slug')
    )
    await waitFor(() =>
      expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-status', 'done')
    )
    expect(container.textContent).toContain('Writer')
    expect(useBotMailStore.getState().trackedSlugsById['mail-unknown-slug']).toBe('writer')
  })
})

describe('workingBotSlugs sidebar selector', () => {
  it('marks bots with busy bound sessions or delivered mail as working', () => {
    const working = workingBotSlugs({
      bots: [DEVELOPER, WRITER],
      sessionIndex: [
        { id: 'task-dev', botSlug: 'dev' },
        { id: 'task-writer', botSlug: 'writer' }
      ],
      sessions: {
        'home-dev': { id: 'home-dev', botSlug: 'dev' }
      },
      activity: {
        'home-dev': { busy: true },
        'task-writer': { busy: false }
      },
      mails: [{ toBotSlug: 'writer', status: 'delivered', msgType: 'question' }]
    })
    expect([...working].sort()).toEqual(['dev', 'writer'])
  })

  it('leaves idle or queued-only bots out of the working set', () => {
    const working = workingBotSlugs({
      bots: [DEVELOPER, WRITER],
      sessionIndex: [{ id: 'task-dev', botSlug: 'dev' }],
      activity: { 'task-dev': { busy: false } },
      mails: [{ toBotSlug: 'writer', status: 'queued', msgType: 'question' }]
    })
    expect(working.size).toBe(0)
  })

  it('ignores a stale host busy flag once a live bound session has settled idle', () => {
    const working = workingBotSlugs({
      bots: [DEVELOPER],
      sessionIndex: [{ id: 'home-dev', botSlug: 'dev' }],
      sessions: {
        'home-dev': {
          id: 'home-dev',
          botSlug: 'dev',
          status: 'active',
          activeTurn: false,
          openTurnId: null,
          agentWorking: false
        }
      },
      activity: { 'home-dev': { busy: true } }
    })
    expect(working.size).toBe(0)
  })
})
