import { describe, expect, it } from 'vitest'
import type { Project } from '@/types/project'
import { type ResolveBotPlacementInput, resolveBotPlacement } from './bot-placement'

const BOT = {
  slug: 'dev',
  name: 'Dev Bot',
  folderPath: 'C:/data/bots/dev',
  defaultWorkingDir: null as string | null
}

function project(id: string, path: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: id.toUpperCase(),
    color: 'blue',
    path,
    ...overrides
  }
}

function resolve(overrides: Partial<ResolveBotPlacementInput> = {}) {
  return resolveBotPlacement({
    bot: BOT,
    projects: [],
    ...overrides
  })
}

describe('resolveBotPlacement', () => {
  describe('priority: session > default > last used > Bot root', () => {
    const projects = [project('p1', 'C:/work/one'), project('p2', 'C:/work/two')]

    it('keeps the active session project even when default and last differ', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        lastProject: { projectId: 'p2', path: 'C:/work/two' },
        session: { botSlug: 'dev', projectId: 'p1', cwd: 'C:/work/one' }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'session',
        projectId: 'p1',
        projectRoot: 'C:/work/one',
        launchCwd: 'C:/work/one'
      })
    })

    it('keeps a dispatched session worktree over the default project', () => {
      const worktreePath = 'C:/work/one/.termul/worktrees/feat'
      const withWorktree = [
        project('p1', 'C:/work/one', {
          isGitRepo: true,
          worktrees: [
            {
              id: 'w1',
              name: 'feat',
              branch: 'chat/feat',
              path: worktreePath,
              createdAt: '2026-01-01'
            }
          ]
        })
      ]
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects: withWorktree,
        session: {
          botSlug: 'dev',
          projectId: 'p1',
          cwd: worktreePath,
          worktreePath,
          worktreeBranch: 'chat/feat'
        }
      })
      expect(placement).toMatchObject({
        kind: 'worktree',
        source: 'session',
        projectId: 'p1',
        projectRoot: 'C:/work/one',
        launchCwd: worktreePath,
        worktreeId: 'w1',
        worktreePath,
        worktreeBranch: 'chat/feat'
      })
    })

    it('falls back from a removed session worktree to the owning project root', () => {
      const removed = 'C:/work/one/.termul/worktrees/gone'
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects: [project('p1', 'C:/work/one', { isGitRepo: true, worktrees: [] })],
        session: { botSlug: 'dev', projectId: 'p1', cwd: removed, worktreePath: removed }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'session',
        projectId: 'p1',
        projectRoot: 'C:/work/one',
        launchCwd: 'C:/work/one'
      })
    })

    it('ignores another Bot session', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        session: { botSlug: 'other', projectId: 'p1', cwd: 'C:/work/one' }
      })
      expect(placement).toMatchObject({
        source: 'default',
        projectId: 'p2',
        launchCwd: 'C:/work/two'
      })
    })

    it('lets the default project beat the remembered last project', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        lastProject: { projectId: 'p1', path: 'C:/work/one' }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'default',
        projectId: 'p2',
        projectRoot: 'C:/work/two',
        launchCwd: 'C:/work/two'
      })
    })

    it('uses the last project when no default is configured', () => {
      const placement = resolve({
        projects,
        lastProject: { projectId: 'p1', path: 'C:/work/one' }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'last-used',
        projectId: 'p1',
        launchCwd: 'C:/work/one'
      })
    })

    it('lands in the Bot root when nothing is configured or remembered', () => {
      const placement = resolve({ projects })
      expect(placement).toMatchObject({
        kind: 'bot-root',
        source: 'bot-root',
        projectId: null,
        project: null,
        projectRoot: 'C:/data/bots/dev',
        launchCwd: 'C:/data/bots/dev'
      })
    })
  })

  describe('ordinary folders and Git projects share the same rule', () => {
    it('places a plain non-Git folder exactly like a Git project', () => {
      const plain = project('plain', 'C:/work/notes', { isGitRepo: false })
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/notes' },
        projects: [plain]
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'default',
        projectId: 'plain',
        project: plain,
        launchCwd: 'C:/work/notes'
      })
    })

    it('uses a Git project root when no worktree is picked', () => {
      const git = project('git', 'C:/work/repo', { isGitRepo: true })
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/repo' },
        projects: [git]
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'default',
        projectId: 'git',
        launchCwd: 'C:/work/repo',
        worktreeId: null
      })
    })

    it('honors a project workspace worktree pick and falls back when its folder is gone', () => {
      const worktreePath = 'C:/work/repo/.termul/worktrees/w1'
      const git = project('git', 'C:/work/repo', {
        isGitRepo: true,
        worktrees: [
          {
            id: 'w1',
            name: 'w1',
            branch: 'chat/w1',
            path: worktreePath,
            createdAt: '2026-01-01'
          }
        ]
      })
      const withPick = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/repo' },
        projects: [git],
        worktreePicks: { git: worktreePath }
      })
      expect(withPick).toMatchObject({
        kind: 'worktree',
        source: 'default',
        projectId: 'git',
        projectRoot: 'C:/work/repo',
        launchCwd: worktreePath,
        worktreeId: 'w1'
      })

      const missing = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/repo' },
        projects: [git],
        worktreePicks: { git: worktreePath },
        isPathAvailable: (path) => path !== worktreePath
      })
      expect(missing).toMatchObject({
        kind: 'project',
        source: 'default',
        launchCwd: 'C:/work/repo',
        worktreeId: null
      })
    })
  })

  describe('graceful degradation for stale paths', () => {
    const projects = [
      project('p1', 'C:/work/one'),
      project('p2', 'C:/work/two'),
      project('gone', 'C:/work/gone', { isArchived: true })
    ]

    it('skips a default project removed from the registry and uses the last project', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/removed' },
        projects,
        lastProject: { projectId: 'p1', path: 'C:/work/one' }
      })
      expect(placement).toMatchObject({ source: 'last-used', projectId: 'p1' })
    })

    it('skips a default project whose directory does not exist', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        lastProject: { projectId: 'p1', path: 'C:/work/one' },
        isPathAvailable: (path) => path !== 'C:/work/two'
      })
      expect(placement).toMatchObject({ source: 'last-used', projectId: 'p1' })
    })

    it('skips an archived default project', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/gone' },
        projects
      })
      expect(placement).toMatchObject({ source: 'bot-root', launchCwd: 'C:/data/bots/dev' })
    })

    it('skips a last project that is archived, removed or missing on disk', () => {
      expect(
        resolve({
          projects,
          lastProject: { projectId: 'gone', path: 'C:/work/gone' }
        })
      ).toMatchObject({ source: 'bot-root' })
      expect(
        resolve({
          projects,
          lastProject: { projectId: 'removed', path: 'C:/work/removed' }
        })
      ).toMatchObject({ source: 'bot-root' })
      expect(
        resolve({
          projects,
          lastProject: { projectId: 'p1', path: 'C:/work/one' },
          isPathAvailable: (path) => path !== 'C:/work/one'
        })
      ).toMatchObject({ source: 'bot-root' })
    })

    it('matches a last project by path when its id changed', () => {
      const placement = resolve({
        projects: [project('new-id', 'C:/work/one')],
        lastProject: { projectId: 'old-id', path: 'C:/work/one' }
      })
      expect(placement).toMatchObject({ source: 'last-used', projectId: 'new-id' })
    })

    it('never throws when session data is inconsistent and falls through', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        session: { botSlug: 'dev', projectId: 'missing', cwd: 'C:/outside' },
        lastProject: { projectId: 'p1', path: 'C:/work/one' }
      })
      expect(placement).toMatchObject({ source: 'default', projectId: 'p2' })
    })
  })

  describe('explicit pick this launch', () => {
    const projects = [project('p1', 'C:/work/one'), project('p2', 'C:/work/two')]

    it('overrides the configured default and the remembered last project', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        lastProject: { projectId: 'p2', path: 'C:/work/two' },
        explicit: { kind: 'project', projectId: 'p1' }
      })
      expect(placement).toMatchObject({
        source: 'explicit',
        projectId: 'p1',
        launchCwd: 'C:/work/one'
      })
    })

    it('explicitly switching back to the Bot root wins for this launch', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        session: { botSlug: 'dev', projectId: 'p1', cwd: 'C:/work/one' },
        explicit: { kind: 'bot-root' }
      })
      expect(placement).toMatchObject({
        kind: 'bot-root',
        source: 'explicit',
        projectId: null,
        launchCwd: 'C:/data/bots/dev'
      })
    })

    it('falls back gracefully when the explicit project disappeared', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects,
        explicit: { kind: 'project', projectId: 'removed' }
      })
      expect(placement).toMatchObject({ source: 'default', projectId: 'p2' })
      expect(placement.explicitUnavailable).toBe(true)
    })
  })

  describe('registered external worktrees and removed worktree fallback', () => {
    const EXT = 'D:/wt'
    const git = project('git', 'C:/work/repo', {
      isGitRepo: true,
      worktrees: [
        {
          id: 'ext',
          name: 'ext',
          branch: 'chat/ext',
          path: EXT,
          createdAt: '2026-01-01',
          outsideProjectRoot: true
        }
      ]
    })

    it('honors an existing session on a registered external worktree instead of dropping to C:/p', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/repo' },
        projects: [git],
        session: {
          botSlug: 'dev',
          projectId: 'git',
          cwd: `${EXT}/src`,
          worktreePath: EXT,
          worktreeBranch: 'chat/ext'
        }
      })
      expect(placement).toMatchObject({
        kind: 'worktree',
        source: 'session',
        projectId: 'git',
        projectRoot: 'C:/work/repo',
        launchCwd: EXT,
        worktreeId: 'ext',
        worktreePath: EXT,
        worktreeBranch: 'chat/ext',
        worktreeFallback: false
      })
    })

    it('still forbids choosing an outside-root worktree as a new placement', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/repo' },
        projects: [git],
        worktreePicks: { git: EXT }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'default',
        projectRoot: 'C:/work/repo',
        launchCwd: 'C:/work/repo',
        worktreeId: null
      })
    })

    it('gracefully falls back to the owning project when the external worktree was removed', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/other' },
        projects: [project('git', 'C:/work/repo', { isGitRepo: true, worktrees: [] })],
        session: {
          botSlug: 'dev',
          projectId: 'git',
          cwd: `${EXT}/src`,
          worktreePath: EXT,
          worktreeBranch: 'chat/ext'
        }
      })
      expect(placement).toMatchObject({
        kind: 'project',
        source: 'session',
        projectId: 'git',
        projectRoot: 'C:/work/repo',
        launchCwd: 'C:/work/repo',
        worktreeId: null,
        worktreeFallback: true,
        fallbackWorktreePath: EXT
      })
    })

    it('marks a session whose project vanished as unavailable instead of silently hiding it', () => {
      const placement = resolve({
        bot: { ...BOT, defaultWorkingDir: 'C:/work/two' },
        projects: [project('p2', 'C:/work/two')],
        session: { botSlug: 'dev', projectId: 'missing', cwd: 'C:/work/one' }
      })
      expect(placement).toMatchObject({
        source: 'default',
        projectId: 'p2',
        sessionUnavailable: true
      })
    })
  })
})
