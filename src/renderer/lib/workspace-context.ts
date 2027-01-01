/**
 * Workspace project-context resolution (#106).
 *
 * Pure and store-free: callers pass the live records (target, projects, bot,
 * group, selected mounted project, active tab/session and worktree picks) and
 * receive one context that every associated-project surface reads:
 *
 * - Explorer root / file watch
 * - Changes panel cwd + branch
 * - Git / Git History tab opening
 * - mobile Git sheet
 *
 * A Bot resolves an associated project/worktree ONLY when its active chat
 * session is owned by that Bot (`session.botSlug === target.slug`) and the
 * session's directory maps unambiguously to a real project/worktree. A group
 * uses ONLY the explicitly selected mounted project (never its first project).
 * A Bot without an associated project keeps browsing its own asset folder.
 * When a Bot session's listed worktree was removed, it falls back to that
 * Bot session's owning project's main folder (never another project or a
 * guessed removed-worktree branch). Invalid/ambiguous/unresolved contexts
 * return no directory and never fall back to another project or to a virtual
 * workspace id.
 */

import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import type { BotGroup } from '@/lib/bot-groups-api'
import type { BotView } from '@/lib/bots-api'
import {
  normalizePath,
  pickedWorkingCopy,
  type WorkingCopy,
  workingCopyOf
} from '@/lib/working-copy'
import {
  botWorkspaceId,
  groupWorkspaceId,
  isBotWorkspaceId,
  isGroupWorkspaceId,
  type WorkspaceTarget,
  workspaceTargetId
} from '@/lib/workspace-target'
import type { WorkspaceTab } from '@/stores/workspace-store'
import type { Project } from '@/types/project'

/** Session fields that matter for associated-project resolution. */
export interface WorkspaceSessionContext {
  id?: string
  botSlug?: string
  projectId?: string
  cwd?: string
  worktreePath?: string
  worktreeBranch?: string
  botHome?: boolean
}

export interface ResolveWorkspaceContextInput {
  target: WorkspaceTarget
  projects: readonly Project[]
  bot?: BotView | null
  group?: BotGroup | null
  /** Explicit group mounted-project selection (never defaulted by the resolver). */
  selectedGroupProjectId?: string | null
  /** The active tab of the tree that belongs to `target`. */
  activeTab?: WorkspaceTab | null
  /** The active agent-chat session record in the tree, when the active tab is a chat. */
  activeSession?: WorkspaceSessionContext | null
  /**
   * All agent-chat sessions of the target tree's tabs (including chat tabs
   * left behind while a Git / History / file tab is active). For a Bot, a
   * non-chat associated tab can only reuse one of these after ownership and
   * working-copy validity/match checks.
   */
  treeChatSessions?: readonly WorkspaceSessionContext[]
  /** Path a project's active tab is about (session/terminal/editor/diff). */
  activeTabPath?: string | null
  /** Worktree picks keyed by real project id. */
  worktreePicks?: Readonly<Record<string, string | undefined>>
  /**
   * Matching virtual `Project` adapter passed by shell chrome (never used as
   * an arbitrary project fallback). For a Bot it may stand in for a missing
   * bot record only with the Bot's own virtual id; for a project target it
   * may stand in for a matching project record in tests / pre-list frames.
   */
  virtualProject?: Project | null
}

export type WorkspaceContextState =
  | 'resolved'
  | 'bot-assets'
  | 'unresolved'
  | 'none'
  | 'invalid'
  | 'ambiguous'

export type WorkspaceContextSource = 'project' | 'bot-session' | 'bot' | 'group-project' | null

export interface WorkspaceContext {
  target: WorkspaceTarget
  targetId: string
  state: WorkspaceContextState
  source: WorkspaceContextSource
  /** Real owning `Project.id`, never a `bot:` / `group:` virtual id. */
  projectId: string | null
  project: Project | null
  workingCopy: WorkingCopy | null
  /** Actual directory for Explorer / Git plumbing; null when unavailable. */
  directory: string | null
  /** Actual branch for the resolved working copy; null when unknown/non-git. */
  branch: string | null
  /** Real project folder, kept for a project target's unresolved-worktree read-only root. */
  projectDirectory: string | null
  /** Bot's own asset folder for the Explorer's Bot-root scope; null for non-bot targets. */
  botDirectory: string | null
  worktreeId: string | null
  canViewChanges: boolean
  isBotAssets: boolean
  /** An unlisted/removed session worktree fell back to the owning project's main folder. */
  worktreeFallback: boolean
  /** The removed/unlisted worktree path behind `worktreeFallback`, else null. */
  fallbackWorktreePath: string | null
  reason: string | null
}

function clean(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function keyEndsWith(key: string, base: string): boolean {
  if (!base) return false
  return key === base || key.startsWith(base.endsWith('/') ? base : `${base}/`)
}

function branchOf(
  project: Project,
  workingCopy: WorkingCopy,
  sessionBranch?: string
): string | null {
  if (workingCopy.state !== 'resolved') return null
  if (workingCopy.kind === 'worktree') {
    const fromSession = clean(sessionBranch)
    if (fromSession) return fromSession
    const worktree = (project.worktrees ?? []).find((w) => w.id === workingCopy.worktreeId)
    return clean(worktree?.branch) || null
  }
  const sessionLocal = clean(sessionBranch)
  if (sessionLocal && !clean(project.gitBranch)) return sessionLocal
  return clean(project.gitBranch) || null
}

interface BaseResult {
  target: WorkspaceTarget
  targetId: string
}

function baseOf(target: WorkspaceTarget): BaseResult {
  return { target, targetId: workspaceTargetId(target) }
}

function result(
  target: WorkspaceTarget,
  partial: Partial<Omit<WorkspaceContext, keyof BaseResult | 'target' | 'targetId'>>
): WorkspaceContext {
  return {
    ...baseOf(target),
    projectId: null,
    project: null,
    workingCopy: null,
    directory: null,
    branch: null,
    projectDirectory: null,
    botDirectory: null,
    worktreeId: null,
    canViewChanges: false,
    isBotAssets: false,
    worktreeFallback: false,
    fallbackWorktreePath: null,
    reason: null,
    ...partial,
    state: partial.state ?? 'none',
    source: partial.source ?? null
  }
}

function resolvedContext(
  target: WorkspaceTarget,
  source: WorkspaceContextSource,
  project: Project,
  workingCopy: WorkingCopy,
  sessionBranch?: string,
  extras?: { worktreeFallback?: boolean; fallbackWorktreePath?: string | null }
): WorkspaceContext {
  const directory = workingCopy.state === 'resolved' ? workingCopy.path : null
  const worktreeId = workingCopy.state === 'resolved' ? workingCopy.worktreeId : null
  return result(target, {
    state: 'resolved',
    source,
    projectId: project.id,
    project,
    workingCopy,
    directory,
    branch: workingCopy.state === 'resolved' ? branchOf(project, workingCopy, sessionBranch) : null,
    projectDirectory: clean(project.path) || null,
    worktreeId,
    canViewChanges: Boolean(project.id && directory && project.isGitRepo !== false),
    isBotAssets: false,
    worktreeFallback: extras?.worktreeFallback === true,
    fallbackWorktreePath: extras?.fallbackWorktreePath ?? null
  })
}

/**
 * Pure result of resolving an owned Bot session's associated project/working
 * copy. Shared by the workspace-context resolver (Explorer / Changes / tabs)
 * and Bot launcher placement so both read the exact same ownership truth.
 */
export interface BotSessionAssociation {
  outcome: 'resolved' | 'bot-assets' | 'unresolved' | 'none' | 'invalid' | 'ambiguous'
  project: Project | null
  workingCopy: WorkingCopy | null
  /** The session's working copy was removed; it fell back to the main project folder. */
  worktreeFallback: boolean
  fallbackWorktreePath: string | null
  reason: string | null
}

export interface ResolveBotSessionAssociationInput {
  botSlug: string
  botFolder?: string | null
  session: WorkspaceSessionContext
  projects: readonly Project[]
}

function sessionAssociation(
  outcome: BotSessionAssociation['outcome'],
  reason: string | null,
  extra: Partial<BotSessionAssociation> = {}
): BotSessionAssociation {
  return {
    outcome,
    project: null,
    workingCopy: null,
    worktreeFallback: false,
    fallbackWorktreePath: null,
    reason,
    ...extra
  }
}

function resolvedSessionAssociation(
  project: Project,
  workingCopy: WorkingCopy,
  extras?: { worktreeFallback?: boolean; fallbackWorktreePath?: string | null }
): BotSessionAssociation {
  return sessionAssociation('resolved', null, {
    project,
    workingCopy,
    worktreeFallback: extras?.worktreeFallback === true,
    fallbackWorktreePath: extras?.fallbackWorktreePath ?? null
  })
}

function unresolvedSessionAssociation(
  project: Project,
  workingCopy: WorkingCopy
): BotSessionAssociation {
  return sessionAssociation('unresolved', 'unresolved-worktree', { project, workingCopy })
}

/**
 * A session's working copy is gone: fall back to the owning project's main
 * folder, never to another worktree and never carrying the removed worktree
 * branch as a guess.
 */
function fallbackSessionAssociation(
  project: Project,
  worktreePath: string
): BotSessionAssociation | null {
  const projectFolder = pickedWorkingCopy(project, null)
  if (!projectFolder || projectFolder.state !== 'resolved') return null
  return resolvedSessionAssociation(project, projectFolder, {
    worktreeFallback: true,
    fallbackWorktreePath: clean(worktreePath) || projectFolder.key
  })
}

function sessionWorkingCopyAssociation(
  project: Project,
  session: WorkspaceSessionContext
): BotSessionAssociation {
  const worktreePath = clean(session.worktreePath)
  const cwd = clean(session.cwd)
  let workingCopy: WorkingCopy | null
  if (worktreePath) {
    workingCopy = workingCopyOf(worktreePath, project)
    if (!workingCopy) {
      // A declared worktree path can be a registered external worktree that
      // was removed (outside `<project>/.termul/worktrees/`), so `workingCopyOf`
      // returns null. The session's own project ownership is unique here; fall
      // back only when the recorded cwd is consistent with that worktree.
      if (cwd && !keyEndsWith(normalizePath(cwd), normalizePath(worktreePath))) {
        return sessionAssociation('invalid', 'session-path-mismatch')
      }
      return (
        fallbackSessionAssociation(project, worktreePath) ??
        sessionAssociation('none', 'project-no-path')
      )
    }
    if (cwd) {
      const cwdCopy = workingCopyOf(cwd, project)
      if (!cwdCopy || cwdCopy.state !== workingCopy.state || cwdCopy.key !== workingCopy.key) {
        return sessionAssociation('invalid', 'session-path-mismatch')
      }
    }
  } else if (cwd) {
    workingCopy = workingCopyOf(cwd, project)
    if (!workingCopy) return sessionAssociation('invalid', 'session-path-outside-project')
  } else {
    workingCopy = pickedWorkingCopy(project, null)
    if (!workingCopy) return sessionAssociation('none', 'project-no-path')
  }
  if (workingCopy.state === 'unresolved') {
    return (
      fallbackSessionAssociation(project, workingCopy.path) ??
      unresolvedSessionAssociation(project, workingCopy)
    )
  }
  return resolvedSessionAssociation(project, workingCopy)
}

/**
 * Resolve an owned Bot session's associated project/working copy using
 * `workingCopyOf` and the session's host-recorded project id / worktree path
 * as the single source of truth. Bot launcher placement and workspace-context
 * consumers both call this so they can never disagree about an external
 * worktree or a removed worktree fallback.
 */
export function resolveBotSessionAssociation(
  input: ResolveBotSessionAssociationInput
): BotSessionAssociation {
  const session = input.session
  const sessionProjectId = clean(session.projectId)
  // A bot's own virtual workspace id is not a real project: keep browsing the
  // bot's own asset folder instead of rejecting the session.
  if (sessionProjectId === botWorkspaceId(input.botSlug)) {
    return sessionAssociation('bot-assets', null)
  }
  // `__unassigned__` means no external project is mounted (bot home / quick
  // chat). Treat it as absent and continue with the session's worktree/cwd
  // resolution, falling back to the bot's own folder.
  if (sessionProjectId && sessionProjectId !== UNASSIGNED_PROJECT_ID) {
    if (
      isBotWorkspaceId(sessionProjectId) ||
      isGroupWorkspaceId(sessionProjectId) ||
      sessionProjectId.startsWith('bot:') ||
      sessionProjectId.startsWith('group:')
    ) {
      return sessionAssociation('invalid', 'session-virtual-project-id')
    }
    const project = input.projects.find((p) => p.id === sessionProjectId) ?? null
    if (!project) return sessionAssociation('invalid', 'session-project-missing')
    return sessionWorkingCopyAssociation(project, session)
  }

  const worktreePath = clean(session.worktreePath)
  const cwd = clean(session.cwd)
  if (worktreePath) {
    const matches = input.projects
      .map((project) => ({ project, workingCopy: workingCopyOf(worktreePath, project) }))
      .filter((match): match is { project: Project; workingCopy: WorkingCopy } =>
        Boolean(match.workingCopy)
      )
    if (matches.length === 0) {
      return sessionAssociation('invalid', 'worktree-project-missing')
    }
    if (matches.length > 1) {
      return sessionAssociation('ambiguous', 'worktree-matches-multiple-projects')
    }
    const match = matches[0]
    if (cwd) {
      const cwdCopy = workingCopyOf(cwd, match.project)
      if (
        !cwdCopy ||
        cwdCopy.state !== match.workingCopy.state ||
        cwdCopy.key !== match.workingCopy.key
      ) {
        return sessionAssociation('invalid', 'session-path-mismatch')
      }
    }
    if (match.workingCopy.state === 'unresolved') {
      return (
        fallbackSessionAssociation(match.project, match.workingCopy.path) ??
        unresolvedSessionAssociation(match.project, match.workingCopy)
      )
    }
    return resolvedSessionAssociation(match.project, match.workingCopy)
  }

  if (!cwd) return sessionAssociation('bot-assets', null)
  const botFolder = clean(input.botFolder) || null
  if (botFolder && keyEndsWith(normalizePath(cwd), normalizePath(botFolder))) {
    return sessionAssociation('bot-assets', null)
  }
  const matches = input.projects
    .map((project) => ({ project, workingCopy: workingCopyOf(cwd, project) }))
    .filter((match): match is { project: Project; workingCopy: WorkingCopy } =>
      Boolean(match.workingCopy)
    )
  if (matches.length === 0) return sessionAssociation('bot-assets', null)
  if (matches.length > 1) {
    return sessionAssociation('ambiguous', 'session-cwd-matches-multiple-projects')
  }
  const match = matches[0]
  if (match.workingCopy.state === 'unresolved') {
    return (
      fallbackSessionAssociation(match.project, match.workingCopy.path) ??
      unresolvedSessionAssociation(match.project, match.workingCopy)
    )
  }
  return resolvedSessionAssociation(match.project, match.workingCopy)
}

function associationContext(
  target: WorkspaceTarget,
  source: WorkspaceContextSource,
  botFolder: string | null,
  association: BotSessionAssociation,
  sessionBranch?: string
): WorkspaceContext {
  if (association.outcome === 'resolved') {
    if (!association.project || !association.workingCopy) {
      return noneContext(target, 'invalid', 'project-no-path')
    }
    return resolvedContext(
      target,
      source,
      association.project,
      association.workingCopy,
      association.worktreeFallback ? undefined : sessionBranch,
      {
        worktreeFallback: association.worktreeFallback,
        fallbackWorktreePath: association.fallbackWorktreePath
      }
    )
  }
  if (association.outcome === 'bot-assets') {
    return botAssetsContext(target, botFolder, association.reason)
  }
  if (association.outcome === 'unresolved') {
    if (!association.project || !association.workingCopy) {
      return noneContext(target, 'invalid', 'unresolved-worktree')
    }
    return unresolvedContext(target, source, association.project, association.workingCopy)
  }
  return noneContext(target, association.outcome, association.reason ?? association.outcome)
}

function unresolvedContext(
  target: WorkspaceTarget,
  source: WorkspaceContextSource,
  project: Project,
  workingCopy: WorkingCopy
): WorkspaceContext {
  return result(target, {
    state: 'unresolved',
    source,
    projectId: project.id,
    project,
    workingCopy,
    directory: null,
    branch: null,
    projectDirectory: clean(project.path) || null,
    worktreeId: null,
    canViewChanges: false,
    isBotAssets: false,
    reason: 'unresolved-worktree'
  })
}

function botAssetsContext(
  target: WorkspaceTarget,
  directory: string | null,
  reason: string | null = null
): WorkspaceContext {
  return result(target, {
    state: 'bot-assets',
    source: 'bot',
    directory: directory && clean(directory) ? directory : null,
    branch: null,
    canViewChanges: false,
    isBotAssets: true,
    reason
  })
}

function noneContext(
  target: WorkspaceTarget,
  state: 'none' | 'invalid' | 'ambiguous',
  reason: string,
  extra: Partial<
    Pick<WorkspaceContext, 'source' | 'project' | 'projectId' | 'projectDirectory'>
  > = {}
): WorkspaceContext {
  return result(target, {
    state,
    source: extra.source ?? null,
    project: extra.project ?? null,
    projectId: extra.projectId ?? null,
    projectDirectory: (extra.projectDirectory ?? clean(extra.project?.path)) || null,
    reason
  })
}

function resolveBotSession(
  target: Extract<WorkspaceTarget, { kind: 'bot' }>,
  botFolder: string | null,
  session: WorkspaceSessionContext,
  input: ResolveWorkspaceContextInput
): WorkspaceContext {
  const association = resolveBotSessionAssociation({
    botSlug: target.slug,
    botFolder,
    session,
    projects: input.projects
  })
  return associationContext(target, 'bot-session', botFolder, association, session.worktreeBranch)
}

/** Path a non-chat tab carries for Bot project-source matching, or null if unrelated. */
function botAssociatedTabPath(tab: WorkspaceTab): string | null {
  switch (tab.type) {
    case 'git':
    case 'git-history':
    case 'github-item':
    case 'diff':
    case 'commit-diff':
      return clean(tab.cwd)
    case 'editor':
      return clean(tab.filePath)
    default:
      return null
  }
}

function botTabMatchesSource(
  tab: WorkspaceTab,
  tabPath: string,
  source: WorkspaceContext
): boolean {
  const project = source.project
  const sourceCopy = source.workingCopy
  if (!project || !sourceCopy || sourceCopy.state !== 'resolved' || !source.directory) return false
  if (source.worktreeFallback && source.fallbackWorktreePath) {
    // A tracked tab that was opened inside the removed worktree follows the
    // same fallback to the owning project as the chat session.
    const tabKey = normalizePath(tabPath)
    const removedKey = normalizePath(source.fallbackWorktreePath)
    const prefix = removedKey.endsWith('/') ? removedKey : `${removedKey}/`
    if (tabKey === removedKey || tabKey.startsWith(prefix)) return true
  }
  const tabCopy = workingCopyOf(tabPath, project)
  if (tab.type === 'git-history' || tab.type === 'commit-diff' || tab.type === 'github-item') {
    // Whole-repo tabs sit at the project root but belong to the same chat's
    // project; reuse that chat's working copy so Explorer/Changes keep the
    // original worktree instead of dropping to the project folder.
    const projectRoot = clean(project.path)
    if (projectRoot && normalizePath(tabPath) === normalizePath(projectRoot)) return true
    return tabCopy?.state === 'resolved' && tabCopy.key === sourceCopy.key
  }
  // Git/diff/editor tabs must be inside the exact verified working copy.
  return tabCopy?.state === 'resolved' && tabCopy.key === sourceCopy.key
}

function resolveBotNonChatInheritance(
  target: Extract<WorkspaceTarget, { kind: 'bot' }>,
  botFolder: string | null,
  activeTab: WorkspaceTab,
  input: ResolveWorkspaceContextInput
): WorkspaceContext {
  const tabPath = botAssociatedTabPath(activeTab)
  if (!tabPath) return botAssetsContext(target, botFolder, null)
  if (botFolder && keyEndsWith(normalizePath(tabPath), normalizePath(botFolder))) {
    return botAssetsContext(target, botFolder, null)
  }

  // Reuse only a source that is (1) owned by this Bot, (2) still resolves to a
  // real project/worktree, and (3) matches this associated tab's own path.
  const unique = new Map<string, WorkspaceContext>()
  for (const session of input.treeChatSessions ?? []) {
    if (session.botSlug !== target.slug) continue
    const candidate = resolveBotSession(target, botFolder, session, input)
    if (
      candidate.state !== 'resolved' ||
      !candidate.directory ||
      !candidate.project ||
      !candidate.workingCopy ||
      candidate.workingCopy.state !== 'resolved'
    ) {
      continue
    }
    if (!botTabMatchesSource(activeTab, tabPath, candidate)) continue
    unique.set(`${candidate.projectId}:${candidate.workingCopy.key}`, candidate)
  }

  if (unique.size === 1) return [...unique.values()][0]
  if (unique.size > 1) {
    return noneContext(target, 'ambiguous', 'bot-tab-source-ambiguous')
  }
  return botAssetsContext(target, botFolder, 'no-verified-bot-source')
}

function resolveBot(
  target: Extract<WorkspaceTarget, { kind: 'bot' }>,
  input: ResolveWorkspaceContextInput
): WorkspaceContext {
  const id = botWorkspaceId(target.slug)
  const bot = input.bot && input.bot.slug === target.slug ? input.bot : null
  const virtual =
    input.virtualProject && input.virtualProject.id === id ? input.virtualProject : null
  const botFolderRaw = clean(bot?.folderPath) || clean(virtual?.path)
  const botFolder = botFolderRaw || null
  const withBotDirectory = (context: WorkspaceContext): WorkspaceContext =>
    context.botDirectory === botFolder ? context : { ...context, botDirectory: botFolder }
  if (!bot && !botFolder) {
    return withBotDirectory(noneContext(target, 'invalid', 'bot-missing'))
  }

  const activeTab = input.activeTab ?? null
  if (!activeTab) return withBotDirectory(botAssetsContext(target, botFolder, null))
  if (activeTab.type !== 'agent-chat') {
    return withBotDirectory(resolveBotNonChatInheritance(target, botFolder, activeTab, input))
  }

  const session = input.activeSession ?? null
  if (!session) {
    return withBotDirectory(botAssetsContext(target, botFolder, null))
  }
  if (session.id && session.id !== activeTab.sessionId) {
    return withBotDirectory(noneContext(target, 'invalid', 'session-tab-mismatch'))
  }
  // Ownership is mandatory: a session with no botSlug or another bot's slug
  // never resolves a project for this Bot.
  if (session.botSlug !== target.slug) {
    return withBotDirectory(noneContext(target, 'invalid', 'session-not-owned'))
  }
  return withBotDirectory(resolveBotSession(target, botFolder, session, input))
}

function resolveGroup(
  target: Extract<WorkspaceTarget, { kind: 'group' }>,
  input: ResolveWorkspaceContextInput
): WorkspaceContext {
  const id = groupWorkspaceId(target.groupId)
  const group = input.group && input.group.id === target.groupId ? input.group : null
  if (!group) {
    return noneContext(target, 'invalid', 'group-missing')
  }
  const selected = clean(input.selectedGroupProjectId)
  if (!selected) {
    return noneContext(target, 'none', 'no-selected-group-project')
  }
  if (selected === id || isBotWorkspaceId(selected) || isGroupWorkspaceId(selected)) {
    return noneContext(target, 'invalid', 'group-selected-virtual-id')
  }
  if (!group.projectIds.includes(selected)) {
    return noneContext(target, 'invalid', 'group-project-not-mounted')
  }
  const project = input.projects.find((p) => p.id === selected) ?? null
  if (!project) {
    return noneContext(target, 'invalid', 'group-project-missing')
  }
  const pick = input.worktreePicks?.[project.id]
  const workingCopy = pickedWorkingCopy(project, pick)
  if (workingCopy?.state !== 'resolved' || !workingCopy.path) {
    return noneContext(target, 'none', 'group-project-no-path', {
      source: 'group-project',
      project,
      projectId: project.id,
      projectDirectory: clean(project.path) || null
    })
  }
  return resolvedContext(target, 'group-project', project, workingCopy)
}

function resolveProject(
  target: Extract<WorkspaceTarget, { kind: 'project' }>,
  input: ResolveWorkspaceContextInput
): WorkspaceContext {
  const project =
    input.projects.find((p) => p.id === target.projectId) ??
    (input.virtualProject && input.virtualProject.id === target.projectId
      ? input.virtualProject
      : null)
  if (!project) {
    return noneContext(target, 'none', 'project-missing')
  }
  const tabPath = clean(input.activeTabPath)
  let workingCopy: WorkingCopy | null = null
  if (tabPath) workingCopy = workingCopyOf(tabPath, project)
  if (!workingCopy) workingCopy = pickedWorkingCopy(project, input.worktreePicks?.[project.id])
  if (workingCopy?.state === 'unresolved') {
    return unresolvedContext(target, 'project', project, workingCopy)
  }
  if (workingCopy?.state !== 'resolved' || !workingCopy.path) {
    return noneContext(target, 'none', 'project-no-path', {
      source: 'project',
      project,
      projectId: project.id,
      projectDirectory: clean(project.path) || null
    })
  }
  return resolvedContext(target, 'project', project, workingCopy)
}

export function resolveWorkspaceContext(input: ResolveWorkspaceContextInput): WorkspaceContext {
  if (input.target.kind === 'group') return resolveGroup(input.target, input)
  if (input.target.kind === 'bot') return resolveBot(input.target, input)
  return resolveProject(input.target, input)
}

export type ExplorerBrowseMode = 'workspace' | 'bot'

export interface ExplorerRootPlan {
  /** Live Explorer root and file-watch target; null when no root is permitted. */
  root: string | null
  /** Trusted project boundary stored as the Explorer's scope root. */
  scopeRoot: string | null
  /** Worktree override applied through `setWorktreeRoot`; null for project/bot roots. */
  worktreeRoot: string | null
  /** The Explorer is currently browsing the Bot's own asset folder. */
  isBotRoot: boolean
  /** The workspace offers both its job directory and the Bot asset folder. */
  canSwitchToBotRoot: boolean
}

/**
 * Explorer-only root plan. The workspace context always keeps the job
 * directory for Git/Changes/tab plumbing; choosing the Bot root narrows only
 * what the Explorer shows and watches.
 */
export function resolveExplorerRoot(
  context: WorkspaceContext,
  mode: ExplorerBrowseMode = 'workspace'
): ExplorerRootPlan {
  if (context.state === 'resolved' && context.directory) {
    const jobRoot = context.directory
    const projectRoot = clean(context.project?.path) || jobRoot
    const worktreeRoot = normalizePath(jobRoot) !== normalizePath(projectRoot) ? jobRoot : null
    const botDir = clean(context.botDirectory)
    const canSwitchToBotRoot =
      context.target.kind === 'bot' &&
      botDir !== '' &&
      normalizePath(botDir) !== normalizePath(jobRoot)
    if (canSwitchToBotRoot && mode === 'bot') {
      return {
        root: botDir,
        scopeRoot: botDir,
        worktreeRoot: null,
        isBotRoot: true,
        canSwitchToBotRoot: true
      }
    }
    return {
      root: jobRoot,
      scopeRoot: projectRoot,
      worktreeRoot,
      isBotRoot: false,
      canSwitchToBotRoot
    }
  }
  if (context.state === 'bot-assets' && context.directory) {
    return {
      root: context.directory,
      scopeRoot: context.directory,
      worktreeRoot: null,
      isBotRoot: true,
      canSwitchToBotRoot: false
    }
  }
  if (
    context.state === 'unresolved' &&
    context.target.kind === 'project' &&
    context.projectDirectory
  ) {
    return {
      root: context.projectDirectory,
      scopeRoot: context.projectDirectory,
      worktreeRoot: null,
      isBotRoot: false,
      canSwitchToBotRoot: false
    }
  }
  return {
    root: null,
    scopeRoot: null,
    worktreeRoot: null,
    isBotRoot: false,
    canSwitchToBotRoot: false
  }
}

/** Stable identity of a resolved workspace context for snapshot/close guards. */
export function workspaceContextKey(context: WorkspaceContext): string {
  const base = context.targetId
  if (context.state === 'resolved') {
    return [
      'resolved',
      base,
      context.projectId ?? '',
      context.workingCopy?.key ?? normalizePath(context.directory ?? ''),
      context.branch ?? ''
    ].join(':')
  }
  if (context.state === 'bot-assets') {
    return ['bot-assets', base, normalizePath(context.directory ?? '')].join(':')
  }
  return [context.state, base, context.projectId ?? '', context.reason ?? ''].join(':')
}
