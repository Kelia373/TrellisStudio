/**
 * Unified workspace target abstraction.
 *
 * The workspace tree on screen is a regular project (bare id), a virtual Bot
 * workspace (`bot:<slug>`) or a collaborative group workspace
 * (`group:<groupId>`). Every capability that differs between them is resolved
 * here once, so renderer surfaces read a capability instead of repeating
 * `isBotWorkspaceId` / `isGroupWorkspaceId` branches.
 */

import type { BotGroup } from '@/lib/bot-groups-api'
import type { BotView } from '@/lib/bots-api'
import type { Project } from '@/types/project'

export const BOT_WORKSPACE_PREFIX = 'bot:'
export const GROUP_WORKSPACE_PREFIX = 'group:'

/** The workspace identity union. */
export type WorkspaceTarget =
  | { kind: 'project'; projectId: string }
  | { kind: 'bot'; slug: string }
  | { kind: 'group'; groupId: string }

/** Right-panel views, in the order the tool strip shows them. */
export const PROJECT_SIDE_VIEWS = ['explorer', 'notes', 'changes', 'github'] as const
export const BOT_SIDE_VIEWS = ['explorer', 'notes', 'changes', 'home', 'chats', 'settings'] as const
/**
 * A group workspace shows mounted project files, Git changes for the selected
 * mounted project, and its aggregated Home.
 */
export const GROUP_SIDE_VIEWS = ['explorer', 'changes', 'home'] as const
export const WORKSPACE_SIDE_VIEWS = [
  'explorer',
  'notes',
  'changes',
  'github',
  'home',
  'chats',
  'settings'
] as const
export type WorkspaceSideView = (typeof WORKSPACE_SIDE_VIEWS)[number]

/** Virtual workspace id for a bot's isolated pane tree (`bot:<slug>`). */
export function botWorkspaceId(slug: string): string {
  return `${BOT_WORKSPACE_PREFIX}${slug}`
}

/** Virtual workspace id for a collaborative group (`group:<groupId>`). */
export function groupWorkspaceId(groupId: string): string {
  return `${GROUP_WORKSPACE_PREFIX}${groupId}`
}

/** Whether a workspace / parked-tree id belongs to a virtual Bot workspace. */
export function isBotWorkspaceId(id: string | null | undefined): boolean {
  return Boolean(id?.startsWith(BOT_WORKSPACE_PREFIX) && id.length > BOT_WORKSPACE_PREFIX.length)
}

/** Extract the bot slug from a virtual workspace id, or `null` for other targets. */
export function botSlugFromWorkspaceId(id: string | null | undefined): string | null {
  if (!isBotWorkspaceId(id) || !id) return null
  return id.slice(BOT_WORKSPACE_PREFIX.length)
}

/** Whether a workspace / parked-tree id belongs to a group workspace. */
export function isGroupWorkspaceId(id: string | null | undefined): boolean {
  return Boolean(
    id?.startsWith(GROUP_WORKSPACE_PREFIX) && id.length > GROUP_WORKSPACE_PREFIX.length
  )
}

/** Extract the group id from a virtual workspace id, or `null` for other targets. */
export function groupIdFromWorkspaceId(id: string | null | undefined): string | null {
  if (!isGroupWorkspaceId(id) || !id) return null
  return id.slice(GROUP_WORKSPACE_PREFIX.length)
}

/** Parse a workspace/tree id into the discriminated target union. */
export function parseWorkspaceTarget(id: string | null | undefined): WorkspaceTarget {
  const groupId = groupIdFromWorkspaceId(id)
  if (groupId) return { kind: 'group', groupId }
  const slug = botSlugFromWorkspaceId(id)
  if (slug) return { kind: 'bot', slug }
  return { kind: 'project', projectId: id ?? '' }
}

/**
 * The real project id when `id` names a project workspace, or `null` for a
 * bot/group virtual workspace (and an empty target). Project-scoped commands
 * and persistence APIs use this boundary instead of reading another store.
 */
export function projectTargetId(id: string | null | undefined): string | null {
  const target = parseWorkspaceTarget(id)
  return target.kind === 'project' && target.projectId ? target.projectId : null
}

/** The workspace id a target maps back to (the store/UI key). */
export function workspaceTargetId(target: WorkspaceTarget): string {
  if (target.kind === 'group') return groupWorkspaceId(target.groupId)
  return target.kind === 'bot' ? botWorkspaceId(target.slug) : target.projectId
}

/** Whether a target is a Bot workspace. */
export function isBotTarget(target: WorkspaceTarget): target is { kind: 'bot'; slug: string } {
  return target.kind === 'bot'
}

/** Whether a target is a collaborative group workspace. */
export function isGroupTarget(
  target: WorkspaceTarget
): target is { kind: 'group'; groupId: string } {
  return target.kind === 'group'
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

/**
 * Virtual project adapter for a group workspace. Its path follows the mounted
 * project repo selected in the group Explorer switcher so the file browser
 * roots at that repo; the group's aggregate Home does not depend on it.
 */
export function groupToVirtualProject(group: BotGroup, selectedProject?: Project | null): Project {
  return {
    id: groupWorkspaceId(group.id),
    name: group.name,
    path: selectedProject?.path ?? '',
    color: 'blue',
    isGitRepo: selectedProject?.isGitRepo ?? false
  }
}

export interface WorkspaceCapabilityContext {
  /** The project record (for a bot, its virtual project adapter when available). */
  project?: Project | null
  /** The bot record when the target is a Bot workspace. */
  bot?: BotView | null
  /** The group record when the target is a group workspace. */
  group?: BotGroup | null
}

export interface WorkspaceCapabilities {
  /** The working folder a terminal/chat starts in, or null when unavailable. */
  cwd: string | null
  /** The tree on screen belongs to this target (not an in-flight switch). */
  settled: boolean
  /** Right-panel views this target offers. */
  sideViews: readonly WorkspaceSideView[]
  canOpenTerminal: boolean
  canOpenBrowser: boolean
  /** Root the Explorer/file watch should show, or null when unavailable. */
  fileExplorerRoot: string | null
  /** Whether editor/pane layout state is persisted for this target. */
  persistEditorState: boolean
  displayName: string
}

/**
 * Resolve every workspace capability for `target` from its backing records.
 *
 * A Bot workspace is a settled virtual target even while the previous project
 * remains selected; its folder is the bot's managed directory. A group target
 * roots its Explorer at the selected mounted repo and offers Explorer, Changes
 * and the aggregate Home. A project target is settled only when the supplied
 * project record is the target (or the empty pre-commit id), so a slow switch
 * never opens tabs in the old tree.
 */
export function resolveWorkspaceCapabilities(
  target: WorkspaceTarget,
  context: WorkspaceCapabilityContext = {}
): WorkspaceCapabilities {
  if (target.kind === 'group') {
    const id = groupWorkspaceId(target.groupId)
    const group = context.group && context.group.id === target.groupId ? context.group : null
    const virtualProject = context.project && context.project.id === id ? context.project : null
    const root =
      virtualProject?.path && virtualProject.path.trim() !== '' ? virtualProject.path : null
    const name = group?.name ?? virtualProject?.name ?? target.groupId
    return {
      cwd: root,
      settled: true,
      sideViews: GROUP_SIDE_VIEWS,
      canOpenTerminal: Boolean(root),
      canOpenBrowser: Boolean(root),
      fileExplorerRoot: root,
      persistEditorState: false,
      displayName: name
    }
  }

  if (target.kind === 'bot') {
    const id = botWorkspaceId(target.slug)
    const bot = context.bot && context.bot.slug === target.slug ? context.bot : null
    const virtualProject = context.project && context.project.id === id ? context.project : null
    const root = bot?.folderPath ?? virtualProject?.path ?? null
    const name = bot?.name ?? virtualProject?.name ?? target.slug
    return {
      cwd: root,
      settled: true,
      sideViews: BOT_SIDE_VIEWS,
      canOpenTerminal: Boolean(root),
      canOpenBrowser: Boolean(root),
      fileExplorerRoot: root,
      persistEditorState: false,
      displayName: name
    }
  }

  const project =
    context.project && context.project.id === target.projectId ? context.project : null
  const settled = target.projectId === '' || project !== null
  const root = project?.path ?? null
  return {
    cwd: root,
    settled,
    sideViews: PROJECT_SIDE_VIEWS,
    canOpenTerminal: settled && Boolean(root),
    canOpenBrowser: settled && Boolean(root),
    fileExplorerRoot: root,
    persistEditorState: true,
    displayName: project?.name ?? target.projectId
  }
}
