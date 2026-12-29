import { describe, expect, it } from 'vitest'
import { isPeerMailText, parsePeerMail, parsePeerMailBlocks } from './peer-mail'

function mailPrompt(options: {
  type: string
  from?: string
  to?: string
  thread?: string
  subject?: string
  body: string
  itemId?: string
  worktreePath?: string
  diffOnly?: boolean
  receipt?: boolean
}): string {
  const header = `Peer mail ${options.receipt ? 'receipt ' : ''}received. Type: ${options.type}. From bot: ${options.from ?? 'bot-3'}. To bot: ${options.to ?? 'bot-2'}. Thread: ${options.thread ?? 'thread-1'}. Subject: ${options.subject ?? 'Check release'}.`
  let prompt = `${header}\n\n${options.body}`
  if (options.itemId) prompt += `\n\nRelated item id: ${options.itemId}`
  if (options.worktreePath) {
    prompt += `\n\nInspect the target worktree diff at ${options.worktreePath}. Focus on the acceptance criteria and only the diff.`
  }
  if (options.diffOnly) {
    prompt +=
      '\n\nReview the diff only: do not edit files, and report findings against the acceptance criteria.'
  }
  if (options.receipt) {
    prompt +=
      '\n\n这是系统自动生成的一次性 NACK 终结回执，不是新的协作请求。处理它时必须：\n- 不要调用 `bot_reply` 回复这封 NACK，也不要调用 `bot_send` 再发回执或追问；\n- 直接在当前聊天里向主人说明失败原因、影响与下一步建议，或根据情况调整后续安排。'
  } else {
    prompt += `\n\nReply to the sender with the \`bot_reply\` tool using mail_id \`mail-42\` when done. Use \`bot_send\` for new handoffs, questions or status updates.`
    prompt += `\n\n协作约束：本任务由 @${options.from ?? 'bot-3'} 通过 bot_send 派发给你，你作为子任务执行方由派单方统一对接主人。不要使用 bot_item_add / bot_item_set 将事项设为 needs_you 或附带 pendingAsk 向主人提问；待确认问题、进度和最终结果请通过 bot_reply 回传给 @${options.from ?? 'bot-3'}（mail_id \`mail-42\`），由其统一决策或汇总到父事项向主人确认。`
  }
  return prompt
}

describe('parsePeerMail', () => {
  it.each([
    'handoff',
    'reply',
    'question',
    'status',
    'nack'
  ])('parses a %s mail and strips the dispatcher boilerplate', (type) => {
    const parsed = parsePeerMail(
      mailPrompt({
        type,
        subject: 'Release checklist',
        body: 'First line of the real message.\n\nSecond paragraph stays clean.',
        itemId: 'item-9',
        worktreePath: '/tmp/wt',
        diffOnly: true
      })
    )
    expect(parsed).not.toBeNull()
    expect(parsed).toMatchObject({
      kind: 'mail',
      msgType: type,
      fromSlug: 'bot-3',
      toSlug: 'bot-2',
      threadId: 'thread-1',
      subject: 'Release checklist',
      body: 'First line of the real message.\n\nSecond paragraph stays clean.',
      itemId: 'item-9',
      mailId: 'mail-42',
      worktreePath: '/tmp/wt',
      diffOnly: true
    })
    expect(parsed?.body).not.toContain('Peer mail received')
    expect(parsed?.body).not.toContain('Related item id')
    expect(parsed?.body).not.toContain('bot_reply')
    expect(parsed?.body).not.toContain('协作约束')
  })

  it('parses an auto-NACK receipt without leaking its terminal instruction', () => {
    const parsed = parsePeerMail(
      mailPrompt({
        type: 'nack',
        receipt: true,
        subject: 'Timed out',
        body: 'The wake timed out before delivery.',
        itemId: '7'
      })
    )
    expect(parsed).toMatchObject({
      kind: 'receipt',
      msgType: 'nack',
      subject: 'Timed out',
      body: 'The wake timed out before delivery.',
      itemId: '7'
    })
    expect(parsed?.mailId).toBeUndefined()
    expect(parsed?.body).not.toContain('NACK')
  })

  it('parses the text blocks of a user message without touching other blocks', () => {
    const parsed = parsePeerMailBlocks([
      { type: 'text', text: 'Peer mail received. Type: reply. From bot: bot-a. To bot: bot-b. ' },
      { type: 'text', text: 'Thread: t-2. Subject: Done.\n\nAll checks pass.' },
      { type: 'resource_link', uri: 'file:///tmp/a.txt' },
      {
        type: 'text',
        text: '\n\nReply to the sender with the `bot_reply` tool using mail_id `m-1` when done.'
      }
    ])
    expect(parsed).toMatchObject({
      msgType: 'reply',
      fromSlug: 'bot-a',
      toSlug: 'bot-b',
      threadId: 't-2',
      subject: 'Done',
      body: 'All checks pass.',
      mailId: 'm-1'
    })
    expect(parsePeerMailBlocks([{ type: 'text', text: 'plain owner message' }])).toBeNull()
  })

  it('returns null for ordinary user messages and malformed envelopes', () => {
    expect(parsePeerMail('Hello, please check the build')).toBeNull()
    expect(parsePeerMail('Peer mail received. malformed header\n\nbody')).toBeNull()
    expect(isPeerMailText('Hello')).toBe(false)
    expect(isPeerMailText(mailPrompt({ type: 'status', body: 'ok' }))).toBe(true)
  })

  it('parses the real `Arch (@arch)` header into display name and slug', () => {
    const prompt = [
      'Peer mail received. Type: handoff. From bot: Arch (@arch). To bot: Dev (@dev). Thread: t-1. Subject: Ship it.',
      '',
      'Please review.',
      '',
      'Reply to the sender with the `bot_reply` tool using mail_id `mail-1` when done.'
    ].join('\n')
    const parsed = parsePeerMail(prompt)
    expect(parsed).toMatchObject({
      fromName: 'Arch',
      fromSlug: 'arch',
      toName: 'Dev',
      toSlug: 'dev',
      body: 'Please review.',
      mailId: 'mail-1'
    })
  })

  it('does not truncate the body when `Related item id:` appears inside the message', () => {
    const prompt = [
      'Peer mail received. Type: handoff. From bot: Arch (@arch). To bot: dev. Thread: t-1. Subject: Review.',
      '',
      'Context paragraph.',
      '',
      'Related item id: item-9',
      '',
      'Conclusion stays intact.',
      '',
      'Reply to the sender with the `bot_reply` tool using mail_id `mail-7` when done.'
    ].join('\n')
    const parsed = parsePeerMail(prompt)
    expect(parsed?.body).toContain('Related item id: item-9')
    expect(parsed?.body).toContain('Conclusion stays intact.')
    expect(parsed?.body).not.toContain('bot_reply')
    expect(parsed?.itemId).toBeUndefined()
    expect(parsed?.mailId).toBe('mail-7')
    expect(parsed?.rawText).toContain('Peer mail received')
  })

  it('still strips a real host protocol tail that includes Related item id', () => {
    const parsed = parsePeerMail(
      mailPrompt({
        type: 'handoff',
        from: 'Arch (@arch)',
        subject: 'Tail',
        body: 'Only the business body.',
        itemId: 'item-3'
      })
    )
    expect(parsed?.body).toBe('Only the business body.')
    expect(parsed?.itemId).toBe('item-3')
  })
})
