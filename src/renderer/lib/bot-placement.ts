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
 * Session placement reuses the shared `resolveBotSessionAssociation` resolver
 * (the same `workingCopyOf` + host-recorded ownership truth that the Explorer
 * and Changes panel read) instead of maintaining a second session degradation
 * path. An existing session pinned to a registered external worktree keeps
 * that working copy; `outsideProjectRoot` only forbids choosing it as a NEW
 * placement from this surface.
 *
 * Pure and store-free so the launcher hook and tests share the single rule.
 */

import type { BotView } from '@/lib/bots-api'
import {
  normalizePath,
  pickedWorkingCopy,
  type WorkingCopy,
  workingCopyOf
} from '@/lib/working-copy'
import { resolveBotSessionAssociation } from '@/lib/workspace-context'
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
  /** Existing session's worktree was removed/unavailable; placement fell back to the main project. */
  worktreeFallback: boolean
  /** The removed/unavailable worktree path behind `worktreeFallback`, else null. */
  fallbackWorktreePath: string | null
  /** An owned session could not be honored (missing/ambiguous/unavailable project). */
  sessionUnavailable: boolean
  /** The explicit project choice could not be resolved; a lower priority won. */
  explicitUnavailable: boolean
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
    worktreeBranch: null,
    worktreeFallback: false,
    fallbackWorktreePath: null,
    sessionUnavailable: false,
    explicitUnavailable: false
  }
}

interface ProjectPlacementOptions {
  source: BotPlacementSource
  isPathAvailable: (path: string) => boolean
  /** Preferred working copy path (a listed worktree path, or a pick key). */
  preferredWorktreePath?: string | null
}

/**
 * A registered worktree chosen as a NEW placement (default, last-used or an
 * explicit project pick): `outsideProjectRoot` stays unselectable here, and an
 * unavailable folder falls back to the owning project root.
 */
function selectableWorktreeCopy(
  project: Project,
  preferred: string,
  isPathAvailable: (path: string) => boolean
): WorkingCopy | null {
  const listedFor = (workingCopy: WorkingCopy) => {
    if (workingCopy.state !== 'resolved' || workingCopy.kind !== 'worktree') return undefined
    const worktreeId = workingCopy.worktreeId
    const listed = (project.worktrees ?? []).find((worktree) => worktree.id === worktreeId)
    if (!listed || listed.outsideProjectRoot === true) return undefined
    if (!isPathAvailable(workingCopy.path)) return undefined
    return listed
  }
  const fromPath = workingCopyOf(preferred, project)
  if (fromPath && listedFor(fromPath)) return fromPath
  const picked = pickedWorkingCopy(project, preferred)
  if (picked && listedFor(picked)) return picked
  return null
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
    const selected = selectableWorktreeCopy(project, preferred, isPathAvailable)
    if (selected) workingCopy = selected
  }
  if (workingCopy.state !== 'resolved') workingCopy = rootCopy
  if (workingCopy.state === 'resolved' && workingCopy.kind === 'worktree') {
    const worktreeId = workingCopy.worktreeId
    const listed = (project.worktrees ?? []).find((worktree) => worktree.id === worktreeId)
    if (!listed || listed.outsideProjectRoot === true || !isPathAvailable(listed.path)) {
      workingCopy = rootCopy
    }
  }
  if (workingCopy.state !== 'resolved') return null

  const isWorktree = workingCopy.kind === 'worktree'
  const listed = isWorktree
    ? (project.worktrees ?? []).find((worktree) => worktree.id === workingCopy.worktreeId)
    : undefined
  return {
    kind: isWorktree ? 'worktree' : 'project',
    source,
    projectId: project.id,
    project,
    projectRoot: root,
    launchCwd: workingCopy.path,
    workingCopy,
    worktreeId: isWorktree ? (workingCopy.worktreeId ?? null) : null,
    worktreePath: isWorktree ? workingCopy.path : null,
    worktreeBranch: isWorktree ? clean(listed?.branch) || null : null,
    worktreeFallback: false,
    fallbackWorktreePath: null,
    sessionUnavailable: false,
    explicitUnavailable: false
  }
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

function projectPlacementFromSession(
  project: Project,
  root: string,
  workingCopy: WorkingCopy,
  source: BotPlacementSource,
  worktreeBranch: string | null,
  fallback?: { worktreeFallback: boolean; fallbackWorktreePath: string | null }
): BotPlacement {
  const isWorktree = workingCopy.state === 'resolved' && workingCopy.kind === 'worktree'
  return {
    kind: isWorktree ? 'worktree' : 'project',
    source,
    projectId: project.id,
    project,
    projectRoot: root,
    launchCwd: workingCopy.state === 'resolved' ? workingCopy.path : root,
    workingCopy,
    worktreeId: isWorktree ? (workingCopy.worktreeId ?? null) : null,
    worktreePath: isWorktree ? workingCopy.path : null,
    worktreeBranch: isWorktree ? worktreeBranch : null,
    worktreeFallback: fallback?.worktreeFallback === true,
    fallbackWorktreePath: fallback?.fallbackWorktreePath ?? null,
    sessionUnavailable: false,
    explicitUnavailable: false
  }
}

function resolveSession(
  input: ResolveBotPlacementInput,
  isPathAvailable: (path: string) => boolean
): BotPlacement | null {
  const session = input.session
  if (!session) return null
  // Only this Bot's own session may pin its next chat's placement.
  if (session.botSlug !== input.bot.slug) return null

  const association = resolveBotSessionAssociation({
    botSlug: input.bot.slug,
    botFolder: clean(input.bot.folderPath) || null,
    session,
    projects: input.projects
  })
  if (association.outcome === 'bot-assets') return botRootPlacement(input.bot, 'session')
  if (
    association.outcome !== 'resolved' ||
    !association.project ||
    !association.workingCopy ||
    association.workingCopy.state !== 'resolved'
  ) {
    return null
  }
  const project = association.project
  if (!isActiveProject(project)) return null
  const root = projectRootOf(project)
  if (!root) return null
  const rootCopy = pickedWorkingCopy({ path: root, worktrees: project.worktrees }, null)
  if (!rootCopy || rootCopy.state !== 'resolved') return null
  const rootAvailable = isPathAvailable(root)
  const workingCopy = association.workingCopy

  if (workingCopy.kind === 'worktree') {
    const listed = (project.worktrees ?? []).find(
      (worktree) => worktree.id === workingCopy.worktreeId
    )
    if (listed && isPathAvailable(workingCopy.path)) {
      // Existing session on a registered worktree (external included): keep it.
      const branch = clean(session.worktreeBranch) || clean(listed.branch) || null
      return projectPlacementFromSession(project, root, workingCopy, 'session', branch)
    }
    // The worktree folder/registration is gone: fall back to the main project.
    if (!rootAvailable) return null
    return projectPlacementFromSession(project, root, rootCopy, 'session', null, {
      worktreeFallback: true,
      fallbackWorktreePath: workingCopy.path
    })
  }

  if (!rootAvailable) return null
  return projectPlacementFromSession(project, root, rootCopy, 'session', null, {
    worktreeFallback: association.worktreeFallback,
    fallbackWorktreePath: association.fallbackWorktreePath
  })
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
  const fromExplicit = resolveExplicit(input, isPathAvailable)
  const sessionOwned = Boolean(input.session && input.session.botSlug === input.bot.slug)
  const fromSession = resolveSession(input, isPathAvailable)
  const chosen =
    fromExplicit ??
    fromSession ??
    resolveDefault(input, isPathAvailable) ??
    resolveLastUsed(input, isPathAvailable) ??
    botRootPlacement(input.bot, 'bot-root')
  return {
    ...chosen,
    sessionUnavailable: !fromExplicit && !fromSession && sessionOwned,
    explicitUnavailable: Boolean(input.explicit) && !fromExplicit
  }
}
