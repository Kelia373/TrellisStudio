/**
 * Pure helpers for virtual Bot workspaces (`bot:<slug>`).
 *
 * Each Bot owns an isolated pane/tab tree inside `workspace-store.parkedTrees`
 * keyed by `bot:<slug>`, without ever entering `project-store.projects`. When
 * a Bot is active, `botToVirtualProject` projects its managed local folder
 * (`bot.folderPath`) into the lightweight `Project` shape consumed by the
 * right-hand FileExplorer and root watcher.
 */

import type { BotView } from '@/lib/bots-api'
import type { Project } from '@/types/project'

export const BOT_WORKSPACE_PREFIX = 'bot:'

/** Virtual workspace id for a bot's isolated pane tree (`bot:<slug>`). */
export function botWorkspaceId(slug: string): string {
  return `${BOT_WORKSPACE_PREFIX}${slug}`
}

/** Whether a workspace / parked-tree id belongs to a virtual Bot workspace. */
export function isBotWorkspaceId(id: string | null | undefined): boolean {
  return Boolean(
    id && id.startsWith(BOT_WORKSPACE_PREFIX) && id.length > BOT_WORKSPACE_PREFIX.length
  )
}

/** Extract the bot slug from a virtual workspace id, or `null` for regular projects. */
export function botSlugFromWorkspaceId(id: string | null | undefined): string | null {
  if (!isBotWorkspaceId(id) || !id) return null
  return id.slice(BOT_WORKSPACE_PREFIX.length)
}

/**
 * Lightweight read-only `Project` adapter pointing at the bot's own managed
 * directory (`bot.folderPath`). Used only for the Explorer root & shell chrome
 * while the bot workspace is active; never persisted in `project-store`.
 */
export function botToVirtualProject(bot: BotView): Project {
  return {
    id: botWorkspaceId(bot.slug),
    name: bot.name,
    path: bot.folderPath,
    color: 'blue',
    isGitRepo: false
  }
}
