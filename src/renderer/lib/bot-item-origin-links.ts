/**
 * Safe parsing for item origin links. Links are opaque JSON on the item; this
 * module only extracts fields we render or validate and never guesses missing
 * ownership or target ids.
 */

export interface BotGroupOriginLink {
  kind: 'bot_group'
  /** Original index in the item's `links` array (stable React/test key). */
  index: number
  groupId: string
  sourceMessageId: string
  name: string | null
  targets: readonly string[]
}

export interface BotMailThreadOriginLink {
  kind: 'bot_mail_thread'
  index: number
  threadId: string
  subject: string | null
}

export interface BotApprovalOriginLink {
  kind: 'automation_approval'
  index: number
  automationId: string
  runId: string
  nodeId: string | null
}

export type BotItemOriginLink = BotGroupOriginLink | BotMailThreadOriginLink | BotApprovalOriginLink

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textField(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

function optionalTextField(record: Record<string, unknown>, ...keys: string[]): string | null {
  const value = textField(record, ...keys)
  return value || null
}

function stringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry !== '')
}

export function parseBotItemOriginLinks(
  links: readonly unknown[] | null | undefined
): BotItemOriginLink[] {
  if (!links?.length) return []
  const parsed: BotItemOriginLink[] = []
  links.forEach((raw, index) => {
    const record = recordOf(raw)
    if (!record) return
    const kind = textField(record, 'kind')
    if (kind === 'bot_group') {
      parsed.push({
        kind: 'bot_group',
        index,
        groupId: textField(record, 'group_id', 'groupId'),
        sourceMessageId: textField(record, 'source_message_id', 'sourceMessageId'),
        name: optionalTextField(record, 'name'),
        targets: stringList(record.targets)
      })
      return
    }
    if (kind === 'bot_mail_thread') {
      parsed.push({
        kind: 'bot_mail_thread',
        index,
        threadId: textField(record, 'thread_id', 'threadId'),
        subject: optionalTextField(record, 'subject')
      })
      return
    }
    if (kind === 'automation_approval') {
      parsed.push({
        kind: 'automation_approval',
        index,
        automationId: textField(record, 'automation_id', 'automationId'),
        runId: textField(record, 'run_id', 'runId'),
        nodeId: optionalTextField(record, 'node_id', 'nodeId')
      })
    }
  })
  return parsed
}
