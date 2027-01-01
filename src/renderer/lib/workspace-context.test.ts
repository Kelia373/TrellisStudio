import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import { describe, expect, it } from 'vitest'
import type { BotGroup } from '@/lib/bot-groups-api'
import type { BotView } from '@/lib/bots-api'
import { normalizePath } from '@/lib/working-copy'
import { botWorkspaceId, groupWorkspaceId, type WorkspaceTarget } from '@/lib/workspace-target'
import type { WorkspaceTab } from '@/stores/workspace-store'
import type { Project, Worktree } from '@/types/project'
import {
  resolveExplorerRoot,
  resolveWorkspaceContext,
  type WorkspaceSessionContext,
  workspaceContextKey
} from './workspace-context'

const ROOT_A = '/repo-a'
const ROOT_B = '/repo-b'
const WT_A = `${ROOT_A}/.termul/worktrees/a`
const WT_B = `${ROOT_B}/.termul/worktrees/b`

function wt(id: string, path: string, branch = `branch/${id}`): Worktree {
  return { id, name: id, branch, path, createdAt: '2026-01-01T00:00:00.000Z' }
}

function proj(
  id: string,
  path: string | undefined,
  worktrees: Worktree[] = [],
  extra: Partial<Project> = {}
): Project {
  return {
    id,
    name: id,
    color: 'blue',
    path,
    worktrees,
    isGitRepo: true,
    gitBranch: 'main',
    ...extra
  } as Project
}

const BOT: BotView = {
  slug: 'dev',
  name: 'Dev',
  folderPath: 'C:/data/bots/dev',
  engineBinding: { kind: 'acp', agentId: 'agent-1' },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  soulBytes: 1,
  memoryLines: 0,
  skills: []
} as BotView

const GROUP: BotGroup = {
  id: 'g1',
  slug: 'crew',
  name: 'Review crew',
  description: '',
  projectIds: ['p1', 'p2'],
  createdAt: 1,
  updatedAt: 1,
  members: []
}

const CHAT_TAB: WorkspaceTab = { type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }

function baseInput(overrides: Partial<Parameters<typeof resolveWorkspaceContext>[0]> = {}) {
  return {
    target: { kind: 'project', projectId: 'p1' } as WorkspaceTarget,
    projects: [
      proj('p1', ROOT_A, [wt('wa', WT_A, 'feat/a')]),
      proj('p2', ROOT_B, [wt('wb', WT_B, 'feat/b')])
    ],
    ...overrides
  }
}

describe('resolveWorkspaceContext', () => {
  describe('ordinary project', () => {
    it('resolves the project folder and its branch when there is no tab or pick', () => {
      const ctx = resolveWorkspaceContext(baseInput())
      expect(ctx).toMatchObject({
        targetId: 'p1',
        state: 'resolved',
        source: 'project',
        projectId: 'p1',
        directory: ROOT_A,
        branch: 'main',
        canViewChanges: true
      })
    })

    it('prefers the active tab path, then the worktree pick, then the project folder', () => {
      const withTab = resolveWorkspaceContext(
        baseInput({
          activeTab: CHAT_TAB,
          activeTabPath: `${WT_A}/src`,
          worktreePicks: { p1: WT_A }
        })
      )
      expect(withTab).toMatchObject({ directory: WT_A, branch: 'feat/a', projectId: 'p1' })

      const withPick = resolveWorkspaceContext(
        baseInput({ activeTabPath: null, worktreePicks: { p1: WT_A } })
      )
      expect(withPick).toMatchObject({ directory: WT_A, branch: 'feat/a', projectId: 'p1' })

      const noPick = resolveWorkspaceContext(baseInput({ activeTabPath: `${ROOT_A}/src` }))
      expect(noPick).toMatchObject({ directory: ROOT_A, branch: 'main', projectId: 'p1' })
    })

    it('never adds the project folder on an unresolved managed worktree', () => {
      const ctx = resolveWorkspaceContext(
        baseInput({
          activeTab: CHAT_TAB,
          activeTabPath: `${ROOT_A}/.termul/worktrees/gone/src`
        })
      )
      expect(ctx.state).toBe('unresolved')
      expect(ctx.projectId).toBe('p1')
      expect(ctx.directory).toBeNull()
      expect(ctx.canViewChanges).toBe(false)
      expect(ctx.workingCopy).toMatchObject({ state: 'unresolved' })
    })

    it('returns none when the project record is missing and ignores a virtual project of another id', () => {
      const missing = resolveWorkspaceContext(
        baseInput({
          target: { kind: 'project', projectId: 'missing' },
          virtualProject: proj('p1', ROOT_A)
        })
      )
      expect(missing.state).toBe('none')
      expect(missing.directory).toBeNull()
      expect(missing.projectId).toBeNull()
    })

    it('accepts a matching virtual project record when the store list has not caught up', () => {
      const ctx = resolveWorkspaceContext(
        baseInput({ projects: [], virtualProject: proj('p1', ROOT_A) })
      )
      expect(ctx).toMatchObject({ state: 'resolved', source: 'project', directory: ROOT_A })
    })

    it('hides Git Changes for a non-Git project but keeps the Explorer root plan', () => {
      const ctx = resolveWorkspaceContext(
        baseInput({ projects: [proj('p1', ROOT_A, [], { isGitRepo: false })] })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        directory: ROOT_A,
        canViewChanges: false
      })
      expect(resolveExplorerRoot(ctx, 'workspace')).toEqual({
        root: ROOT_A,
        scopeRoot: ROOT_A,
        worktreeRoot: null,
        isBotRoot: false,
        canSwitchToBotRoot: false
      })
    })
  })

  describe('bot workspace', () => {
    const botInput = (overrides: Partial<Parameters<typeof resolveWorkspaceContext>[0]> = {}) =>
      baseInput({ target: { kind: 'bot', slug: 'dev' }, bot: BOT, ...overrides })

    it('keeps bot asset browsing for a project-less (or session-less) bot', () => {
      const noSession = resolveWorkspaceContext(botInput())
      expect(noSession).toMatchObject({
        targetId: botWorkspaceId('dev'),
        state: 'bot-assets',
        source: 'bot',
        projectId: null,
        directory: BOT.folderPath,
        branch: null,
        canViewChanges: false,
        isBotAssets: true
      })

      const homeChat = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            cwd: BOT.folderPath,
            botHome: true
          }
        })
      )
      expect(homeChat.state).toBe('bot-assets')
      expect(homeChat.directory).toBe(BOT.folderPath)
    })

    it('resolves an owned bot task session worktree to the associated real project/worktree', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: '',
            cwd: WT_A,
            worktreePath: WT_A,
            worktreeBranch: 'feat/a'
          }
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: WT_A,
        branch: 'feat/a',
        canViewChanges: true,
        isBotAssets: false
      })
      expect(ctx.workingCopy).toMatchObject({ kind: 'worktree', worktreeId: 'wa' })
    })

    it('resolves a declared real project id and rejects a declared path outside that project', () => {
      const ok = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: { id: 's1', botSlug: 'dev', projectId: 'p1', cwd: ROOT_A }
        })
      )
      expect(ok).toMatchObject({ state: 'resolved', projectId: 'p1', directory: ROOT_A })

      const mismatch = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: { id: 's1', botSlug: 'dev', projectId: 'p1', cwd: WT_B }
        })
      )
      expect(mismatch.state).toBe('invalid')
      expect(mismatch.projectId).toBeNull()
      expect(mismatch.directory).toBeNull()
      expect(mismatch.canViewChanges).toBe(false)
    })

    it('never resolves a session owned by another bot', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'other-bot',
            projectId: 'p1',
            cwd: WT_A
          }
        })
      )
      expect(ctx.state).toBe('invalid')
      expect(ctx.projectId).toBeNull()
      expect(ctx.directory).toBeNull()
      expect(ctx.canViewChanges).toBe(false)
    })

    it('never resolves a time-of-check session missing a bot slug', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: { id: 's1', cwd: `${WT_A}/src` }
        })
      )
      expect(ctx.state).toBe('invalid')
      expect(ctx.directory).toBeNull()
      expect(ctx.projectId).toBeNull()
    })

    it('uses own bot assets and rejects other virtual workspace ids', () => {
      const ownBot = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: botWorkspaceId('dev'),
            cwd: WT_A
          }
        })
      )
      expect(ownBot).toMatchObject({
        state: 'bot-assets',
        source: 'bot',
        projectId: null,
        directory: BOT.folderPath,
        isBotAssets: true
      })

      const otherBot = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: botWorkspaceId('other'),
            cwd: WT_A
          }
        })
      )
      expect(otherBot.state).toBe('invalid')
      expect(otherBot.directory).toBeNull()
      expect(otherBot.projectId).toBeNull()

      const groupVirtual = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: groupWorkspaceId('g1'),
            cwd: WT_A
          }
        })
      )
      expect(groupVirtual.state).toBe('invalid')
      expect(groupVirtual.directory).toBeNull()
    })

    it('falls back to bot assets for an unassigned bot session instead of reporting a missing project', () => {
      const home = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: UNASSIGNED_PROJECT_ID,
            cwd: BOT.folderPath,
            botHome: true
          }
        })
      )
      expect(home).toMatchObject({
        state: 'bot-assets',
        source: 'bot',
        projectId: null,
        directory: BOT.folderPath,
        isBotAssets: true,
        reason: null
      })

      const bare = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: UNASSIGNED_PROJECT_ID
          }
        })
      )
      expect(bare).toMatchObject({
        state: 'bot-assets',
        projectId: null,
        directory: BOT.folderPath,
        isBotAssets: true
      })

      // A worktree path still resolves to its real project when the sentinel is set.
      const worktree = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: UNASSIGNED_PROJECT_ID,
            cwd: WT_A,
            worktreePath: WT_A,
            worktreeBranch: 'feat/a'
          }
        })
      )
      expect(worktree).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: WT_A,
        branch: 'feat/a'
      })
    })

    it('rejects ambiguous session paths matching more than one project', () => {
      const nested = proj('inner', `${ROOT_A}/nested`)
      const ctx = resolveWorkspaceContext(
        botInput({
          projects: [proj('p1', ROOT_A), nested],
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: '',
            cwd: `${ROOT_A}/nested/src`
          }
        })
      )
      expect(ctx.state).toBe('ambiguous')
      expect(ctx.projectId).toBeNull()
      expect(ctx.directory).toBeNull()
      expect(ctx.canViewChanges).toBe(false)
    })

    it('falls back an unlisted managed worktree to the owning main project without guessing its branch', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            worktreePath: `${ROOT_A}/.termul/worktrees/gone`,
            worktreeBranch: 'feat/gone'
          },
          worktreePicks: { p1: WT_A }
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: ROOT_A,
        branch: 'main',
        canViewChanges: true,
        worktreeFallback: true,
        fallbackWorktreePath: `${ROOT_A}/.termul/worktrees/gone`,
        botDirectory: BOT.folderPath,
        workingCopy: { state: 'resolved', kind: 'project', key: normalizePath(ROOT_A) }
      })
      expect(ctx.worktreeId).toBeNull()
      expect(ctx.branch).not.toBe('feat/gone')
    })

    it('hides Git Changes for a non-Git associated project', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          projects: [proj('p1', ROOT_A, [wt('wa', WT_A, 'feat/a')], { isGitRepo: false })],
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            cwd: WT_A,
            worktreePath: WT_A,
            worktreeBranch: 'feat/a'
          }
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        projectId: 'p1',
        directory: WT_A,
        canViewChanges: false
      })
    })

    it('resolves the Explorer root plan for the job directory and the Bot asset folder', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            cwd: WT_A,
            worktreePath: WT_A,
            worktreeBranch: 'feat/a'
          }
        })
      )
      expect(resolveExplorerRoot(ctx, 'workspace')).toEqual({
        root: WT_A,
        scopeRoot: ROOT_A,
        worktreeRoot: WT_A,
        isBotRoot: false,
        canSwitchToBotRoot: true
      })
      expect(resolveExplorerRoot(ctx, 'bot')).toEqual({
        root: BOT.folderPath,
        scopeRoot: BOT.folderPath,
        worktreeRoot: null,
        isBotRoot: true,
        canSwitchToBotRoot: true
      })
    })

    it('uses a matching virtual bot project for assets only, never as an associated project', () => {
      const virtual = proj(botWorkspaceId('dev'), BOT.folderPath, [], { isGitRepo: false })
      const assets = resolveWorkspaceContext(botInput({ bot: null, virtualProject: virtual }))
      expect(assets.state).toBe('bot-assets')
      expect(assets.directory).toBe(BOT.folderPath)

      const foreign = resolveWorkspaceContext(
        botInput({ bot: null, virtualProject: proj(botWorkspaceId('other'), '/bots/other') })
      )
      expect(foreign.state).toBe('invalid')
      expect(foreign.directory).toBeNull()
    })

    it('takes the actual worktree directory from the session and branch from the listed worktree/session', () => {
      const ctx = resolveWorkspaceContext(
        botInput({
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            cwd: `${WT_A}/src`,
            worktreePath: WT_A,
            worktreeBranch: 'renamed/a'
          }
        })
      )
      expect(ctx.directory).toBe(WT_A)
      expect(ctx.branch).toBe('renamed/a')
    })

    describe('non-chat tabs reusing a verified owned Bot source', () => {
      const ownedSession = {
        id: 's1',
        botSlug: 'dev',
        projectId: '',
        cwd: WT_A,
        worktreePath: WT_A,
        worktreeBranch: 'feat/a'
      }

      function botWithTab(
        activeTab: WorkspaceTab,
        sources: WorkspaceSessionContext[] = [ownedSession]
      ) {
        return resolveWorkspaceContext(
          botInput({
            activeTab,
            activeSession: null,
            treeChatSessions: sources
          })
        )
      }

      it.each<[string, WorkspaceTab]>([
        ['git', { type: 'git', id: 'git-1', cwd: WT_A }],
        ['git history at repo root', { type: 'git-history', id: 'hist-1', cwd: ROOT_A }],
        ['associated editor file', { type: 'editor', id: 'ed-1', filePath: `${WT_A}/src/a.ts` }],
        ['diff', { type: 'diff', id: 'diff-1', cwd: WT_A, path: 'src/a.ts', staged: false }],
        [
          'commit diff from repo-root history',
          { type: 'commit-diff', id: 'cd-1', cwd: ROOT_A, commit: 'abc', path: 'src/a.ts' }
        ]
      ])('keeps the owned project/worktree on an active %s tab', (_label, activeTab) => {
        const ctx = botWithTab(activeTab)
        expect(ctx).toMatchObject({
          state: 'resolved',
          source: 'bot-session',
          projectId: 'p1',
          directory: WT_A,
          branch: 'feat/a',
          canViewChanges: true
        })
      })

      it('does not inherit for unrelated tabs even when an owned chat source exists', () => {
        for (const activeTab of [
          { type: 'browser', id: 'b1', browserTabId: 'bt1' },
          { type: 'terminal', id: 't1', terminalId: 'term1' },
          { type: 'canvas', id: 'c1', projectId: 'p1', docPath: '/x.figcraft' }
        ] as WorkspaceTab[]) {
          const ctx = botWithTab(activeTab)
          expect(ctx).toMatchObject({
            state: 'bot-assets',
            source: 'bot',
            projectId: null,
            directory: BOT.folderPath,
            canViewChanges: false
          })
        }
      })

      it('keeps bot assets for an associated-tab file that lives in the bot asset folder', () => {
        const ctx = botWithTab({
          type: 'editor',
          id: 'ed-asset',
          filePath: `${BOT.folderPath}/SOUL.md`
        })
        expect(ctx.state).toBe('bot-assets')
        expect(ctx.directory).toBe(BOT.folderPath)
      })

      it('does not inherit a cross-Bot chat source', () => {
        const ctx = botWithTab({ type: 'git', id: 'git-1', cwd: WT_A }, [
          {
            id: 's-other',
            botSlug: 'other-bot',
            projectId: '',
            cwd: WT_A,
            worktreePath: WT_A
          }
        ])
        expect(ctx).toMatchObject({
          state: 'bot-assets',
          projectId: null,
          directory: BOT.folderPath,
          canViewChanges: false
        })
      })

      it('does not inherit an unowned (slugless) chat source', () => {
        const ctx = botWithTab({ type: 'git', id: 'git-1', cwd: WT_A }, [
          { id: 's-none', cwd: WT_A, worktreePath: WT_A }
        ])
        expect(ctx.state).toBe('bot-assets')
        expect(ctx.projectId).toBeNull()
      })

      it('does not inherit a stale/unresolved owned source even when the tab path itself is still listed', () => {
        const ctx = botWithTab({ type: 'git', id: 'git-1', cwd: WT_A }, [
          {
            id: 's-stale',
            botSlug: 'dev',
            projectId: '',
            cwd: `${ROOT_A}/.termul/worktrees/gone`,
            worktreePath: `${ROOT_A}/.termul/worktrees/gone`
          }
        ])
        expect(ctx).toMatchObject({
          state: 'bot-assets',
          projectId: null,
          directory: BOT.folderPath,
          canViewChanges: false
        })
      })

      it('does not inherit an invalid declared-project source', () => {
        const ctx = botWithTab({ type: 'git', id: 'git-1', cwd: WT_A }, [
          {
            id: 's-bad',
            botSlug: 'dev',
            projectId: 'missing-project',
            cwd: WT_A,
            worktreePath: WT_A
          }
        ])
        expect(ctx.state).toBe('bot-assets')
        expect(ctx.projectId).toBeNull()
      })

      it('refuses to pick between multiple owned worktrees for a repo-root History tab', () => {
        const WT_C = `${ROOT_A}/.termul/worktrees/c`
        const projects = [proj('p1', ROOT_A, [wt('wa', WT_A, 'feat/a'), wt('wc', WT_C, 'feat/c')])]
        const ctx = resolveWorkspaceContext(
          botInput({
            projects,
            activeTab: { type: 'git-history', id: 'hist-1', cwd: ROOT_A },
            activeSession: null,
            treeChatSessions: [
              ownedSession,
              {
                id: 's2',
                botSlug: 'dev',
                projectId: '',
                cwd: WT_C,
                worktreePath: WT_C,
                worktreeBranch: 'feat/c'
              }
            ]
          })
        )
        expect(ctx).toMatchObject({
          state: 'ambiguous',
          projectId: null,
          directory: null,
          canViewChanges: false
        })
      })
    })
  })

  describe('group workspace', () => {
    const groupInput = (overrides: Partial<Parameters<typeof resolveWorkspaceContext>[0]> = {}) =>
      baseInput({ target: { kind: 'group', groupId: 'g1' }, group: GROUP, ...overrides })

    it('resolves only the explicitly selected mounted project and its actual worktree/branch', () => {
      const ctx = resolveWorkspaceContext(
        groupInput({ selectedGroupProjectId: 'p2', worktreePicks: { p2: WT_B } })
      )
      expect(ctx).toMatchObject({
        targetId: groupWorkspaceId('g1'),
        state: 'resolved',
        source: 'group-project',
        projectId: 'p2',
        directory: WT_B,
        branch: 'feat/b',
        canViewChanges: true
      })

      const folder = resolveWorkspaceContext(groupInput({ selectedGroupProjectId: 'p1' }))
      expect(folder).toMatchObject({ projectId: 'p1', directory: ROOT_A, branch: 'main' })
    })

    it('does not fall back to the first mounted project when none is selected', () => {
      const ctx = resolveWorkspaceContext(groupInput({ selectedGroupProjectId: undefined }))
      expect(ctx).toMatchObject({
        state: 'none',
        source: null,
        projectId: null,
        directory: null,
        canViewChanges: false
      })
      const empty = resolveWorkspaceContext(groupInput({ selectedGroupProjectId: '' }))
      expect(empty.state).toBe('none')
      expect(empty.directory).toBeNull()
    })

    it('rejects an unselected/unmounted/missing project id without falling back', () => {
      const unmounted = resolveWorkspaceContext(
        groupInput({
          selectedGroupProjectId: 'p3',
          projects: [...baseInput().projects, proj('p3', '/repo-c')]
        })
      )
      expect(unmounted.state).toBe('invalid')
      expect(unmounted.directory).toBeNull()
      expect(unmounted.projectId).toBeNull()

      const missing = resolveWorkspaceContext(
        groupInput({
          selectedGroupProjectId: 'gone',
          group: { ...GROUP, projectIds: ['gone', 'p2'] }
        })
      )
      expect(missing.state).toBe('invalid')
      expect(missing.directory).toBeNull()
      expect(missing.projectId).toBeNull()
    })

    it('rejects a missing group record and ignores a virtual group project path', () => {
      const ctx = resolveWorkspaceContext(
        groupInput({
          group: null,
          selectedGroupProjectId: 'p1',
          virtualProject: proj(groupWorkspaceId('g1'), ROOT_A)
        })
      )
      expect(ctx.state).toBe('invalid')
      expect(ctx.directory).toBeNull()
      expect(ctx.projectId).toBeNull()
    })
  })

  it('changes the context key when the resolved working copy or target changes', () => {
    const a = resolveWorkspaceContext(baseInput({ worktreePicks: { p1: WT_A } }))
    const b = resolveWorkspaceContext(baseInput())
    const stop = resolveWorkspaceContext(
      baseInput({ target: { kind: 'project', projectId: 'p2' } })
    )
    expect(workspaceContextKey(a)).not.toBe(workspaceContextKey(b))
    expect(workspaceContextKey(a)).not.toBe(workspaceContextKey(stop))
    expect(workspaceContextKey(a)).toContain(normalizePath(WT_A))
  })

  describe('registered external worktrees and non-Git file inheritance', () => {
    const EXT = 'D:/wt'

    it('resolves an owned Bot session on a registered external worktree', () => {
      const project = proj('p1', ROOT_A, [
        { ...wt('ext', EXT, 'chat/ext'), outsideProjectRoot: true }
      ])
      const ctx = resolveWorkspaceContext(
        baseInput({
          target: { kind: 'bot', slug: 'dev' },
          bot: BOT,
          projects: [project],
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: 'p1',
            cwd: `${EXT}/src`,
            worktreePath: EXT,
            worktreeBranch: 'chat/ext'
          }
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: EXT,
        branch: 'chat/ext',
        canViewChanges: true,
        worktreeFallback: false
      })
      expect(ctx.workingCopy).toMatchObject({ kind: 'worktree', worktreeId: 'ext' })
    })

    it('falls back a removed external worktree to the uniquely owned main project', () => {
      const ctx = resolveWorkspaceContext(
        baseInput({
          target: { kind: 'bot', slug: 'dev' },
          bot: BOT,
          projects: [proj('p1', ROOT_A, [])],
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: 'p1',
            cwd: `${EXT}/src`,
            worktreePath: EXT,
            worktreeBranch: 'chat/ext'
          }
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: ROOT_A,
        branch: 'main',
        canViewChanges: true,
        worktreeFallback: true,
        fallbackWorktreePath: EXT
      })
      expect(ctx.branch).not.toBe('chat/ext')
    })

    it('does not fall back a removed external worktree without a real project id', () => {
      const ctx = resolveWorkspaceContext(
        baseInput({
          target: { kind: 'bot', slug: 'dev' },
          bot: BOT,
          projects: [proj('p1', ROOT_A, [])],
          activeTab: CHAT_TAB,
          activeSession: {
            id: 's1',
            botSlug: 'dev',
            projectId: '',
            cwd: `${EXT}/src`,
            worktreePath: EXT
          }
        })
      )
      expect(ctx.state).not.toBe('resolved')
      expect(ctx.directory).toBeNull()
    })

    it('keeps a non-Git project file tab owned by the project instead of jumping to the Bot root', () => {
      const plain = proj('p1', ROOT_A, [], { isGitRepo: false })
      const ctx = resolveWorkspaceContext(
        baseInput({
          target: { kind: 'bot', slug: 'dev' },
          bot: BOT,
          projects: [plain],
          activeTab: {
            type: 'editor',
            id: 'ed-1',
            filePath: `${ROOT_A}/notes.md`
          },
          activeSession: null,
          treeChatSessions: [{ id: 's1', botSlug: 'dev', projectId: 'p1', cwd: ROOT_A }]
        })
      )
      expect(ctx).toMatchObject({
        state: 'resolved',
        source: 'bot-session',
        projectId: 'p1',
        directory: ROOT_A,
        canViewChanges: false,
        isBotAssets: false
      })
    })
  })
})
