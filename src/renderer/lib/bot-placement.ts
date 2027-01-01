/**
 * Unified placement of a new Bot chat.
 *
 * One pure resolver answers where a new Bot chat starts:
 *
 *   explicit pick this launch (the user changed it in the launcher)
 *     > the active / dispatched session's real project or worktree
 *     > the Bot's default project (`BotMeta.defaultWorkingDir`)
 *     > the Bot's last used project (per-Bot, device memory)
 *     > the Bot's own folder (the Bot root)
 *
 * The configured default and the remembered last project never override an
 * existing session's real working copy. Both are matched against the live
 * project registry and their directory must be usable; a missing, archived,
 * unregistered or unavailable project is skipped and the next priority runs.
 * Ordinary folders and Git projects take the exact same path here.
 *
 * Pure and store-free so the launcher hook and tests share the single rule.
 */

import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import type { BotView } from '@/lib/bots-api'
import {
  normalizePath,
  pickedWorkingCopy,
  type WorkingCopy,
  workingCopyOf
} from '@/lib/working-copy'
import { botWorkspaceId } from '@/lib/workspace-target'
import type { Project } from '@/types/project'

/** The per-launcher project choice (a project id, or back to the Bot root). */
export type BotProjectChoice = { kind: 'bot-root' } | { kind: 'project'; projectId: string }

/** The fields of a session that denote its real working copy. */
export interface BotPlacementSession {
  botSlug?: string
  projectId?: string
  cwd?: string
  worktreePath?: string
  worktreeBranch?: string
  botHome?: boolean
}

/** One Bot's remembered last project. */
export interface BotLastProject {
  projectId?: string | null
  path?: string | null
}

export interface ResolveBotPlacementInput {
  bot: Pick<BotView, 'slug' | 'name' | 'folderPath' | 'defaultWorkingDir'>
  projects: readonly Project[]
  /** Per-project working-copy pick (shell layout `worktreePickByProject`). */
  worktreePicks?: Readonly<Record<string, string | undefined>>
  /** The Bot's remembered last used project. */
  lastProject?: BotLastProject | null
  /** Active / dispatched session of this Bot, when there is one. */
  session?: BotPlacementSession | null
  /** Explicit user choice for this launcher instance. */
  explicit?: BotProjectChoice | null
  /**
   * Whether a directory is usable. Absent means available (pure calls and
   * tests). A path the async availability probe marked missing returns false.
   */
  isPathAvailable?: (path: string) => boolean
}

export type BotPlacementSource = 'explicit' | 'session' | 'default' | 'last-used' | 'bot-root'

export interface BotPlacement {
  kind: 'worktree' | 'project' | 'bot-root'
  source: BotPlacementSource
  /** Real registered project id, or null for the Bot root. */
  projectId: string | null
  project: Project | null
  /** The project root (or Bot folder at the root); worktree creation starts here. */
  projectRoot: string
  /** The working copy a current-checkout launch uses (worktree path or project root). */
  launchCwd: string
  workingCopy: WorkingCopy | null
  worktreeId: string | null
  worktreePath: string | null
  worktreeBranch: string | null
}

function clean(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isActiveProject(project: Project): boolean {
  return project.isArchived !== true
}

function projectRootOf(project: Project): string {
  return clean(project.path)
}

function usableProject(
  project: Project | undefined | null,
  isPathAvailable: (path: string) => boolean
): project is Project {
  if (!project || !isActiveProject(project)) return false
  const root = projectRootOf(project)
  return root !== '' && isPathAvailable(root)
}

function usableWorktreePath(
  project: Project,
  path: string,
  isPathAvailable: (path: string) => boolean
): boolean {
  if (!isPathAvailable(path)) return false
  return (project.worktrees ?? []).some(
    (worktree) =>
      worktree.outsideProjectRoot !== true && normalizePath(worktree.path) === normalizePath(path)
  )
}

function botRootPlacement(
  bot: ResolveBotPlacementInput['bot'],
  source: BotPlacementSource
): BotPlacement {
  const root = clean(bot.folderPath)
  return {
    kind: 'bot-root',
    source,
    projectId: null,
    project: null,
    projectRoot: root,
    launchCwd: root,
    workingCopy: null,
    worktreeId: null,
    worktreePath: null,
    worktreeBranch: null
  }
}

interface ProjectPlacementOptions {
  source: BotPlacementSource
  isPathAvailable: (path: string) => boolean
  /** Preferred working copy path (a listed worktree path, or a pick key). */
  preferredWorktreePath?: string | null
  /** Session's cwd, used to identify its working copy when no worktree path is named. */
  sessionCwd?: string | null
  /** Session's recorded branch for a worktree, when the listing has none. */
  sessionBranch?: string | null
}

/**
 * Resolve a project candidate to its project folder or usable listed worktree.
 * A removed, disabled or unavailable worktree falls back to the project folder
 * (never to another project); an unavailable project folder returns null so the
 * caller can move down the priority list.
 */
function placementForProject(
  project: Project | undefined | null,
  options: ProjectPlacementOptions
): BotPlacement | null {
  const { source, isPathAvailable } = options
  if (!usableProject(project, isPathAvailable)) return null
  const root = projectRootOf(project)
  const rootCopy = pickedWorkingCopy({ path: root, worktrees: project.worktrees }, null)
  if (!rootCopy || rootCopy.state !== 'resolved') return null

  let workingCopy: WorkingCopy = rootCopy
  const preferred = clean(options.preferredWorktreePath)
  if (preferred) {
    const fromPath = workingCopyOf(preferred, project)
    if (
      fromPath?.state === 'resolved' &&
      fromPath.kind === 'worktree' &&
      usableWorktreePath(project, fromPath.path, isPathAvailable)
    ) {
      workingCopy = fromPath
    } else {
      const picked = pickedWorkingCopy(project, preferred)
      if (
        picked?.state === 'resolved' &&
        picked.kind === 'worktree' &&
        usableWorktreePath(project, picked.path, isPathAvailable)
      ) {
        workingCopy = picked
      }
    }
  } else if (clean(options.sessionCwd)) {
    const fromCwd = workingCopyOf(clean(options.sessionCwd), project)
    if (
      fromCwd?.state === 'resolved' &&
      fromCwd.kind === 'worktree' &&
      usableWorktreePath(project, fromCwd.path, isPathAvailable)
    ) {
      workingCopy = fromCwd
    }
  }

  if (workingCopy.state !== 'resolved') workingCopy = rootCopy
  let resolvedCopy = workingCopy
  if (resolvedCopy.state === 'resolved' && resolvedCopy.kind === 'worktree') {
    const worktreeId = resolvedCopy.worktreeId
    const listed = (project.worktrees ?? []).find((worktree) => worktree.id === worktreeId)
    if (
      !listed ||
      listed.outsideProjectRoot === true ||
      !usableWorktreePath(project, listed.path, isPathAvailable)
    ) {
      resolvedCopy = rootCopy
    }
  }
  if (resolvedCopy.state !== 'resolved') return null

  const isWorktree = resolvedCopy.kind === 'worktree'
  const listed = isWorktree
    ? (project.worktrees ?? []).find((worktree) => worktree.id === resolvedCopy.worktreeId)
    : undefined
  const branch = isWorktree ? clean(options.sessionBranch) || clean(listed?.branch) || null : null
  return {
    kind: isWorktree ? 'worktree' : 'project',
    source,
    projectId: project.id,
    project,
    projectRoot: root,
    launchCwd: resolvedCopy.path,
    workingCopy: resolvedCopy,
    worktreeId: isWorktree ? (resolvedCopy.worktreeId ?? null) : null,
    worktreePath: isWorktree ? resolvedCopy.path : null,
    worktreeBranch: branch
  }
}

function isInsideBotFolder(path: string, botFolder: string): boolean {
  const key = normalizePath(path)
  const folder = normalizePath(botFolder)
  if (!key || !folder) return false
  return key === folder || key.startsWith(folder.endsWith('/') ? folder : `${folder}/`)
}

function resolveExplicit(
  input: ResolveBotPlacementInput,
  isPathAvailable: (path: string) => boolean
): BotPlacement | null {
  const choice = input.explicit
  if (!choice) return null
  if (choice.kind === 'bot-root') return botRootPlacement(input.bot, 'explicit')
  const project = input.projects.find((candidate) => candidate.id === choice.projectId)
  const pick = input.worktreePicks?.[choice.projectId]
  return placementForProject(project, {
    source: 'explicit',
    isPathAvailable,
    preferredWorktreePath: pick ?? null
  })
}

function resolveSession(
  input: ResolveBotPlacementInput,
  isPathAvailable: (path: string) => boolean
): BotPlacement | null {
  const session = input.session
  if (!session) return null
  // Only this Bot's own session may pin its next chat's placement.
  if (session.botSlug !== input.bot.slug) return null

  const botFolder = clean(input.bot.folderPath)
  const rawProjectId = clean(session.projectId)
  const isVirtualProjectId =
    rawProjectId === UNASSIGNED_PROJECT_ID ||
    rawProjectId === botWorkspaceId(input.bot.slug) ||
    rawProjectId.startsWith('bot:') ||
    rawProjectId.startsWith('group:')

  if (rawProjectId && !isVirtualProjectId) {
    const project = input.projects.find((candidate) => candidate.id === rawProjectId)
    const worktreePath = clean(session.worktreePath)
    const placement = placementForProject(project, {
      source: 'session',
      isPathAvailable,
      preferredWorktreePath: worktreePath || null,
      sessionCwd: session.cwd ?? null,
      sessionBranch: session.worktreeBranch ?? null
    })
    if (placement) return placement
  }

  const sessionPath = clean(session.worktreePath) || clean(session.cwd)
  if (sessionPath) {
    if (botFolder && isInsideBotFolder(sessionPath, botFolder)) {
      return botRootPlacement(input.bot, 'session')
    }
    const matches: Array<{ project: Project; placement: BotPlacement }> = []
    for (const project of input.projects) {
      if (!isActiveProject(project) || !projectRootOf(project)) continue
      if (!workingCopyOf(sessionPath, project)) continue
      const placement = placementForProject(project, {
        source: 'session',
        isPathAvailable,
        preferredWorktreePath: clean(session.worktreePath) || null,
        sessionCwd: session.cwd ?? null,
        sessionBranch: session.worktreeBranch ?? null
      })
      if (placement) matches.push({ project, placement })
    }
    if (matches.length === 1) return matches[0].placement
    // Ambiguous or invalid session cwd: fall through to the Bot defaults.
  } else if (rawProjectId === botWorkspaceId(input.bot.slug) || session.botHome === true) {
    return botRootPlacement(input.bot, 'session')
  }
  return null
}

function resolveDefault(
  input: ResolveBotPlacementInput,
  isPathAvailable: (path: string) => boolean
): BotPlacement | null {
  const configured = clean(input.bot.defaultWorkingDir)
  if (!configured) return null
  const wanted = normalizePath(configured)
  if (!wanted) return null
  const project = input.projects.find(
    (candidate) =>
      isActiveProject(candidate) &&
      projectRootOf(candidate) !== '' &&
      normalizePath(projectRootOf(candidate)) === wanted
  )
  if (!project) return null
  const pick = input.worktreePicks?.[project.id]
  return placementForProject(project, {
    source: 'default',
    isPathAvailable,
    preferredWorktreePath: pick ?? null
  })
}

function resolveLastUsed(
  input: ResolveBotPlacementInput,
  isPathAvailable: (path: string) => boolean
): BotPlacement | null {
  const last = input.lastProject
  if (!last) return null
  const lastId = clean(last.projectId)
  const lastPath = clean(last.path)
  if (!lastId && !lastPath) return null
  let project: Project | undefined
  if (lastId) {
    project = input.projects.find(
      (candidate) => candidate.id === lastId && isActiveProject(candidate)
    )
  }
  if (!project && lastPath) {
    const wanted = normalizePath(lastPath)
    if (wanted) {
      project = input.projects.find(
        (candidate) =>
          isActiveProject(candidate) &&
          projectRootOf(candidate) !== '' &&
          normalizePath(projectRootOf(candidate)) === wanted
      )
    }
  }
  if (!project) return null
  const pick = input.worktreePicks?.[project.id]
  return placementForProject(project, {
    source: 'last-used',
    isPathAvailable,
    preferredWorktreePath: pick ?? null
  })
}

/** Resolve where a new Bot chat starts. Never throws; the Bot root is the floor. */
export function resolveBotPlacement(input: ResolveBotPlacementInput): BotPlacement {
  const isPathAvailable = input.isPathAvailable ?? (() => true)
  return (
    resolveExplicit(input, isPathAvailable) ??
    resolveSession(input, isPathAvailable) ??
    resolveDefault(input, isPathAvailable) ??
    resolveLastUsed(input, isPathAvailable) ??
    botRootPlacement(input.bot, 'bot-root')
  )
}
