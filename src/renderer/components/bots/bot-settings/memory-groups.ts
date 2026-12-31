/**
 * Pure grouping for the bot's `memory/` files: `YYYY-MM-DD.md` entries are the
 * bot's daily memory (newest first), while every other `.md` file is a topic
 * note. The backend lists names without the `.md` suffix, so both forms are
 * accepted here.
 */
import type { BotMemoryTopic } from '@/lib/bots-api'

const DAILY_MEMORY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

export interface GroupedMemoryFiles {
  daily: BotMemoryTopic[]
  topics: BotMemoryTopic[]
}

/** Topic/file stem without an optional `.md` suffix. */
export function memoryFileStem(name: string): string {
  return name.trim().replace(/\.md$/i, '')
}

/** True for a real calendar date named `YYYY-MM-DD(.md)`. */
export function isDailyMemoryFile(name: string): boolean {
  const match = DAILY_MEMORY_PATTERN.exec(memoryFileStem(name))
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/** Split memory files into daily memory (date descending) and topic notes. */
export function groupMemoryFiles(files: readonly BotMemoryTopic[]): GroupedMemoryFiles {
  const daily: BotMemoryTopic[] = []
  const topics: BotMemoryTopic[] = []
  for (const file of files) {
    if (isDailyMemoryFile(file.name)) daily.push(file)
    else topics.push(file)
  }
  daily.sort((left, right) => memoryFileStem(right.name).localeCompare(memoryFileStem(left.name)))
  topics.sort((left, right) => left.name.localeCompare(right.name))
  return { daily, topics }
}
