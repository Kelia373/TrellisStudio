/**
 * Parallel-safe adapter for structured Bot Memory management & changelog APIs.
 *
 * Dynamically probes `@/lib/bots-api` for the K2 structured endpoints:
 * - `listBotMemoryEntries(slug)`
 * - `addBotMemoryEntry(slug, content)`
 * - `updateBotMemoryEntry(slug, id, content)`
 * - `deleteBotMemoryEntry(slug, id)`
 * - `listBotMemoryChangelog(slug)`
 * - `openBotMemoryFile(slug)`
 *
 * Before K2 merges, falls back seamlessly to parsing and rewriting `MEMORY.md`
 * via `readBotFile` / `writeBotFile` and `openBotFolder`, while keeping a
 * local per-slug session changelog so both tabs work end-to-end immediately.
 */

import {
  BOT_FILE_TARGETS,
  type BotOutcome,
  openBotFolder,
  readBotFile,
  writeBotFile
} from '@/lib/bots-api'

export interface BotMemoryEntry {
  id: string
  lineIndex: number
  date: string
  time?: string | null
  content: string
  rawLine: string
}

export type BotMemoryChangelogOp = 'add' | 'forget' | 'edit'

export interface BotMemoryChangelogEntry {
  id: string
  op: BotMemoryChangelogOp
  content: string
  previousContent?: string | null
  actor: 'bot' | 'owner'
  createdAt: number
  date: string
}

type DynamicFn = (...args: never[]) => Promise<unknown>

const fallbackChangelogBySlug = new Map<string, BotMemoryChangelogEntry[]>()

export function resetFallbackMemoryChangelogForTests(): void {
  fallbackChangelogBySlug.clear()
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function currentDateStamp(now = new Date()): { date: string; time: string } {
  return {
    date: `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`,
    time: `${pad2(now.getHours())}:${pad2(now.getMinutes())}`
  }
}

const BULLET_LINE_RE = /^[-*]\s+(.+)$/
const DATED_CONTENT_RE = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2})?)?\s+([\s\S]+)$/

/** Parse bullet lines from `MEMORY.md` into structured memory entries. */
export function parseMemoryMarkdown(markdown: string): BotMemoryEntry[] {
  const lines = markdown.split(/\r?\n/)
  const entries: BotMemoryEntry[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? ''
    const trimmed = rawLine.trim()
    const bulletMatch = trimmed.match(BULLET_LINE_RE)
    if (!bulletMatch?.[1]) continue
    const body = bulletMatch[1].trim()
    if (!body) continue
    const dated = body.match(DATED_CONTENT_RE)
    if (dated?.[1] && dated[3]) {
      entries.push({
        id: `line-${index}`,
        lineIndex: index,
        date: dated[1],
        time: dated[2] ?? null,
        content: dated[3].trim(),
        rawLine
      })
    } else {
      entries.push({
        id: `line-${index}`,
        lineIndex: index,
        date: '',
        time: null,
        content: body,
        rawLine
      })
    }
  }
  return entries
}

function formatBulletLine(date: string, time: string | null | undefined, content: string): string {
  const clean = content.replace(/\r?\n+/g, ' ').trim()
  if (date && time) return `- ${date} ${time} ${clean}`
  if (date) return `- ${date} ${clean}`
  return `- ${clean}`
}

function unwrapOutcome<T>(raw: unknown): BotOutcome<T> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'ok' in raw) {
    const record = raw as BotOutcome<T>
    return {
      ok: Boolean(record.ok),
      data: record.data,
      message: record.message,
      code: record.code
    }
  }
  return { ok: true, data: raw as T }
}

/**
 * Safely probe an optional export on a dynamically imported module without
 * tripping test runner missing-export Proxy traps.
 */
async function probeBotsApiExport<T extends DynamicFn>(name: string): Promise<T | null> {
  try {
    const mod = (await import('@/lib/bots-api')) as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(mod, name)) return null
    const value = mod[name]
    return typeof value === 'function' ? (value as T) : null
  } catch {
    return null
  }
}

function pushFallbackChangelog(
  slug: string,
  entry: Omit<BotMemoryChangelogEntry, 'id' | 'createdAt' | 'date'>
): void {
  const now = new Date()
  const { date } = currentDateStamp(now)
  const record: BotMemoryChangelogEntry = {
    ...entry,
    id: `local-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: now.getTime(),
    date
  }
  const existing = fallbackChangelogBySlug.get(slug) ?? []
  fallbackChangelogBySlug.set(slug, [record, ...existing])
}

export async function listMemoryEntries(slug: string): Promise<BotOutcome<BotMemoryEntry[]>> {
  const remote =
    await probeBotsApiExport<(slug: string) => Promise<unknown>>('listBotMemoryEntries')
  if (remote) {
    const outcome = unwrapOutcome<BotMemoryEntry[]>(await remote(slug))
    if (!outcome.ok) return outcome
    return { ok: true, data: Array.isArray(outcome.data) ? outcome.data : [] }
  }
  const file = await readBotFile(slug, BOT_FILE_TARGETS.memory)
  if (!file.ok) return { ok: false, message: file.message, code: file.code }
  return { ok: true, data: parseMemoryMarkdown(file.data?.content ?? '') }
}

export async function addMemoryEntry(
  slug: string,
  content: string
): Promise<BotOutcome<BotMemoryEntry>> {
  const clean = content.replace(/\r?\n+/g, ' ').trim()
  if (!clean) return { ok: false, message: '记忆内容不能为空' }

  const remote =
    await probeBotsApiExport<(slug: string, content: string) => Promise<unknown>>(
      'addBotMemoryEntry'
    )
  if (remote) {
    return unwrapOutcome<BotMemoryEntry>(await remote(slug, clean))
  }

  const file = await readBotFile(slug, BOT_FILE_TARGETS.memory)
  if (!file.ok) return { ok: false, message: file.message, code: file.code }

  const existingContent = file.data?.content ?? ''
  const lines = existingContent ? existingContent.split(/\r?\n/) : ['# Memory', '']
  const { date, time } = currentDateStamp()
  const rawLine = formatBulletLine(date, time, clean)

  const firstBulletIndex = lines.findIndex((line) => BULLET_LINE_RE.test(line.trim()))
  let insertAt: number
  if (firstBulletIndex >= 0) {
    lines.splice(firstBulletIndex, 0, rawLine)
    insertAt = firstBulletIndex
  } else {
    if (lines.length > 0 && lines[lines.length - 1]?.trim() !== '') {
      lines.push('')
    }
    insertAt = lines.length
    lines.push(rawLine)
  }

  const nextText = `${lines.join('\n').replace(/\n*$/, '')}\n`
  const saved = file.data?.revision
    ? await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText, file.data.revision)
    : await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText)
  if (!saved.ok) return { ok: false, message: saved.message, code: saved.code }

  pushFallbackChangelog(slug, { op: 'add', content: clean, actor: 'owner' })
  return {
    ok: true,
    data: { id: `line-${insertAt}`, lineIndex: insertAt, date, time, content: clean, rawLine }
  }
}

export async function updateMemoryEntry(
  slug: string,
  id: string,
  content: string
): Promise<BotOutcome<BotMemoryEntry>> {
  const clean = content.replace(/\r?\n+/g, ' ').trim()
  if (!clean) return { ok: false, message: '记忆内容不能为空' }

  const remote =
    await probeBotsApiExport<(slug: string, id: string, content: string) => Promise<unknown>>(
      'updateBotMemoryEntry'
    )
  if (remote) {
    return unwrapOutcome<BotMemoryEntry>(await remote(slug, id, clean))
  }

  const file = await readBotFile(slug, BOT_FILE_TARGETS.memory)
  if (!file.ok) return { ok: false, message: file.message, code: file.code }

  const lines = (file.data?.content ?? '').split(/\r?\n/)
  const parsed = parseMemoryMarkdown(file.data?.content ?? '')
  const target = parsed.find((entry) => entry.id === id)
  if (!target) return { ok: false, message: '未找到对应记忆条目' }

  const stamp = target.date ? { date: target.date, time: target.time } : currentDateStamp()
  const rawLine = formatBulletLine(stamp.date, stamp.time, clean)
  lines[target.lineIndex] = rawLine

  const nextText = `${lines.join('\n').replace(/\n*$/, '')}\n`
  const saved = file.data?.revision
    ? await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText, file.data.revision)
    : await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText)
  if (!saved.ok) return { ok: false, message: saved.message, code: saved.code }

  pushFallbackChangelog(slug, {
    op: 'edit',
    content: clean,
    previousContent: target.content,
    actor: 'owner'
  })
  return {
    ok: true,
    data: {
      id: target.id,
      lineIndex: target.lineIndex,
      date: stamp.date,
      time: stamp.time ?? null,
      content: clean,
      rawLine
    }
  }
}

export async function deleteMemoryEntry(
  slug: string,
  id: string
): Promise<BotOutcome<{ deleted: boolean }>> {
  const remote =
    await probeBotsApiExport<(slug: string, id: string) => Promise<unknown>>('deleteBotMemoryEntry')
  if (remote) {
    return unwrapOutcome<{ deleted: boolean }>(await remote(slug, id))
  }

  const file = await readBotFile(slug, BOT_FILE_TARGETS.memory)
  if (!file.ok) return { ok: false, message: file.message, code: file.code }

  const lines = (file.data?.content ?? '').split(/\r?\n/)
  const parsed = parseMemoryMarkdown(file.data?.content ?? '')
  const target = parsed.find((entry) => entry.id === id)
  if (!target) return { ok: false, message: '未找到对应记忆条目' }

  lines.splice(target.lineIndex, 1)
  const nextText = `${lines.join('\n').replace(/\n*$/, '')}\n`
  const saved = file.data?.revision
    ? await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText, file.data.revision)
    : await writeBotFile(slug, BOT_FILE_TARGETS.memory, nextText)
  if (!saved.ok) return { ok: false, message: saved.message, code: saved.code }

  pushFallbackChangelog(slug, { op: 'forget', content: target.content, actor: 'owner' })
  return { ok: true, data: { deleted: true } }
}

export async function listMemoryChangelog(
  slug: string
): Promise<BotOutcome<BotMemoryChangelogEntry[]>> {
  const remote =
    await probeBotsApiExport<(slug: string) => Promise<unknown>>('listBotMemoryChangelog')
  if (remote) {
    const outcome = unwrapOutcome<BotMemoryChangelogEntry[]>(await remote(slug))
    if (!outcome.ok) return outcome
    return { ok: true, data: Array.isArray(outcome.data) ? outcome.data : [] }
  }
  return { ok: true, data: [...(fallbackChangelogBySlug.get(slug) ?? [])] }
}

export async function openMemoryFile(slug: string): Promise<BotOutcome<{ path: string }>> {
  const remote = await probeBotsApiExport<(slug: string) => Promise<unknown>>('openBotMemoryFile')
  if (remote) {
    return unwrapOutcome<{ path: string }>(await remote(slug))
  }
  const outcome = await openBotFolder(slug)
  if (!outcome.ok) return { ok: false, message: outcome.message, code: outcome.code }
  return { ok: true, data: { path: outcome.data ?? '' } }
}
