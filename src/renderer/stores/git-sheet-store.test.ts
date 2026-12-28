import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetReconciledUnresolvedForTests } from '@/lib/active-working-copy'
import {
  _resetSheetFocusReturnForTests,
  recordSheetOpener,
  sheetCloseAutoFocus
} from '@/lib/sheet-focus-return'
import { mockAcpSession } from '@/lib/test-utils/acp'
import type { Project } from '@/types/project'

const { logFrontendError } = vi.hoisted(() => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/lib/log-api', () => ({ logFrontendError }))

const { reconcile } = vi.hoisted(() => ({ reconcile: vi.fn(async () => 'unchanged') }))
vi.mock('@/lib/worktree-reconciler', () => ({ reconcileProjectWorktrees: reconcile }))

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))

const { sessionsRef } = vi.hoisted(() => ({
  sessionsRef: { current: {} as Record<string, { cwd: string }> }
}))
vi.mock('@/stores/acp-store', () => ({
  useAcpStore: { getState: () => ({ sessions: sessionsRef.current }) }
}))

import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useGitSheetStore } from './git-sheet-store'
import { useProjectStore } from './project-store'
import { useShellLayoutStore } from './shell-layout-store'
import { useWorkspaceStore, type WorkspaceTab } from './workspace-store'

function project(overrides: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'Demo', color: 'blue', path: '/repo', ...overrides } as Project
}

function seedActiveTab(tab: WorkspaceTab): void {
  useWorkspaceStore.setState({
    root: { type: 'leaf', id: 'pane-1', tabs: [tab], activeTabId: tab.id },
    activePaneId: 'pane-1'
  })
}

const CHAT_TAB: WorkspaceTab = { type: 'agent-chat', id: 'chat-s1', sessionId: 's1' }
const TERMINAL_TAB: WorkspaceTab = { type: 'terminal', id: 'term-1', terminalId: 't1' }

describe('useGitSheetStore', () => {
  beforeEach(() => {
    logFrontendError.mockClear()
    reconcile.mockClear()
    toastError.mockClear()
    resetReconciledUnresolvedForTests()
    _resetSheetFocusReturnForTests()
    sessionsRef.current = {}
    useGitSheetStore.setState({ open: false, cwd: '', projectId: '', contextKey: '' })
    useProjectStore.setState({ projects: [project()], activeProjectId: 'p1' })
    useShellLayoutStore.setState({ worktreePickByProject: {} })
    useBotWorkspaceStore.setState({ bots: [] })
    useBotGroupsStore.setState({ groups: [], selectedProjectByGroup: {} })
    useWorkspaceStore.setState({
      activeProjectId: '',
      root: { type: 'leaf', id: 'pane-1', tabs: [], activeTabId: null },
      activePaneId: 'pane-1'
    })
  })

  it('opens on an explicit cwd and records the active project', () => {
    useGitSheetStore.getState().openGitSheet('/repo/.worktrees/a')
    expect(useGitSheetStore.getState()).toMatchObject({
      open: true,
      cwd: '/repo/.worktrees/a',
      projectId: 'p1'
    })
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('explicit') })
    )
  })

  it("uses an explicit cwd instead of the active chat's session cwd", () => {
    seedActiveTab(CHAT_TAB)
    sessionsRef.current = { s1: mockAcpSession({ id: 's1', cwd: '/repo/.worktrees/chat/src' }) }
    useGitSheetStore.getState().openGitSheet('/repo/.worktrees/other')
    expect(useGitSheetStore.getState()).toMatchObject({
      open: true,
      cwd: '/repo/.worktrees/other',
      projectId: 'p1'
    })
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('explicit') })
    )
  })

  it("opens on the active chat's session cwd", () => {
    seedActiveTab(CHAT_TAB)
    useProjectStore.setState({
      projects: [
        project({
          worktrees: [{ id: 'w2', name: 'chat', path: '/repo/.worktrees/chat' }] as never
        })
      ]
    })
    sessionsRef.current = { s1: mockAcpSession({ id: 's1', cwd: '/repo/.worktrees/chat/src' }) }
    useGitSheetStore.getState().openGitSheet()
    expect(useGitSheetStore.getState()).toMatchObject({ open: true, cwd: '/repo/.worktrees/chat' })
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('working-copy') })
    )
  })

  it('stays closed, toasts and reconciles once when the active chat sits in an unlisted worktree', () => {
    seedActiveTab(CHAT_TAB)
    sessionsRef.current = {
      s1: mockAcpSession({ id: 's1', cwd: '/repo/.termul/worktrees/gone/src' })
    }
    useGitSheetStore.getState().openGitSheet()
    useGitSheetStore.getState().openGitSheet()
    expect(useGitSheetStore.getState().open).toBe(false)
    expect(toastError).toHaveBeenCalledTimes(2)
    expect(reconcile).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledWith('p1')
  })

  it('opens on the picked worktree from a tab with no path', () => {
    seedActiveTab(TERMINAL_TAB)
    useProjectStore.setState({
      projects: [
        project({
          worktrees: [{ id: 'w1', name: 'feat', path: '/repo/.worktrees/feat' }] as never
        })
      ]
    })
    useShellLayoutStore.setState({ worktreePickByProject: { p1: '/repo/.worktrees/feat' } })
    useGitSheetStore.getState().openGitSheet()
    expect(useGitSheetStore.getState()).toMatchObject({
      open: true,
      cwd: '/repo/.worktrees/feat',
      projectId: 'p1'
    })
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('working-copy') })
    )
  })

  it('falls back to the project path with no chat and no worktree', () => {
    useGitSheetStore.getState().openGitSheet()
    expect(useGitSheetStore.getState()).toMatchObject({ open: true, cwd: '/repo' })
    expect(logFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: expect.stringContaining('working-copy') })
    )
  })

  it('stays closed and warns when no cwd resolves', () => {
    useProjectStore.setState({ projects: [project({ path: undefined })] })
    useGitSheetStore.getState().openGitSheet()
    expect(useGitSheetStore.getState().open).toBe(false)
    expect(logFrontendError).toHaveBeenCalledTimes(1)
    expect(logFrontendError).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))
  })

  describe('focus-return opener', () => {
    const closeEvent = (): Event => new Event('focusScope.autoFocusOnUnmount', { cancelable: true })
    const mountButton = (): HTMLButtonElement => {
      const button = document.createElement('button')
      document.body.append(button)
      return button
    }

    afterEach(() => {
      ;(document.activeElement as HTMLElement | null)?.blur()
      document.body.innerHTML = ''
    })

    it('records the opener when the sheet opens, so closing returns focus to it', () => {
      const gitAction = mountButton()
      useGitSheetStore.getState().openGitSheet('/repo/.worktrees/a', gitAction)
      expect(useGitSheetStore.getState().open).toBe(true)

      sheetCloseAutoFocus('git-sheet')(closeEvent())

      expect(document.activeElement).toBe(gitAction)
    })

    it('keeps an opener a caller already recorded (the header ⋯ row) when none is passed', () => {
      const more = mountButton()
      recordSheetOpener('git-sheet', more)

      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState().open).toBe(true)
      sheetCloseAutoFocus('git-sheet')(closeEvent())

      expect(document.activeElement).toBe(more)
    })

    it('replaces an earlier opener with the one passed', () => {
      const more = mountButton()
      const gitAction = mountButton()
      recordSheetOpener('git-sheet', more)

      useGitSheetStore.getState().openGitSheet('/repo', gitAction)
      sheetCloseAutoFocus('git-sheet')(closeEvent())

      expect(document.activeElement).toBe(gitAction)
    })

    it('records nothing when the sheet does not open', () => {
      const more = mountButton()
      const gitAction = mountButton()
      recordSheetOpener('git-sheet', more)
      useProjectStore.setState({ projects: [project({ path: undefined })] })

      useGitSheetStore.getState().openGitSheet(undefined, gitAction)
      expect(useGitSheetStore.getState().open).toBe(false)
      sheetCloseAutoFocus('git-sheet')(closeEvent())

      expect(document.activeElement).toBe(more)
    })
  })

  it('closes without dropping the cwd, so the exit animation keeps its content', () => {
    useGitSheetStore.getState().openGitSheet('/repo/x')
    useGitSheetStore.getState().closeGitSheet()
    expect(useGitSheetStore.getState()).toMatchObject({ open: false, cwd: '/repo/x' })
  })

  describe('associated-project contexts (#106)', () => {
    const ROOT_B = '/repo-b'
    const withWorktree = () =>
      project({
        worktrees: [
          { id: 'w1', name: 'a', path: '/repo/.worktrees/a' },
          { id: 'w2', name: 'b', path: '/repo/.worktrees/b' }
        ] as never
      })
    const BOT = {
      slug: 'dev',
      name: 'Dev',
      folderPath: '/bots/dev'
    } as never

    function seedBotWorkspace(session?: { botSlug?: string; cwd: string; worktreePath?: string }) {
      useBotWorkspaceStore.setState({ bots: [BOT] })
      useWorkspaceStore.setState({ activeProjectId: 'bot:dev' })
      seedActiveTab(CHAT_TAB)
      if (session) {
        sessionsRef.current = {
          s1: mockAcpSession({ id: 's1', ...session })
        }
      }
    }

    it('opens a bot sheet on the real associated worktree path and real project id', () => {
      useProjectStore.setState({
        projects: [withWorktree(), project({ id: 'p2', path: ROOT_B })],
        activeProjectId: 'p1'
      })
      seedBotWorkspace({
        botSlug: 'dev',
        cwd: '/repo/.worktrees/b/src',
        worktreePath: '/repo/.worktrees/b'
      })
      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState()).toMatchObject({
        open: true,
        cwd: '/repo/.worktrees/b',
        projectId: 'p1'
      })
      expect(useGitSheetStore.getState().contextKey).toContain('/repo/.worktrees/b')
      expect(useGitSheetStore.getState().projectId).not.toContain('bot:')
    })

    it('keeps a project-less bot closed and never falls back to project-store active project', () => {
      useProjectStore.setState({ projects: [project()], activeProjectId: 'p1' })
      seedBotWorkspace()
      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState().open).toBe(false)
      expect(toastError).not.toHaveBeenCalled()
      expect(logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'warn', source: 'git-sheet-store' })
      )
      expect(reconcile).not.toHaveBeenCalled()
    })

    it('keeps the sheet closed for a bot session owned by another bot', () => {
      useProjectStore.setState({ projects: [withWorktree()], activeProjectId: 'p1' })
      seedBotWorkspace({
        botSlug: 'someone-else',
        cwd: '/repo/.worktrees/b/src',
        worktreePath: '/repo/.worktrees/b'
      })
      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState().open).toBe(false)
      expect(logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'warn', source: 'git-sheet-store' })
      )
    })

    it('opens a group sheet only for the explicitly selected mounted project and closes without selection', () => {
      useProjectStore.setState({
        projects: [project(), project({ id: 'p2', name: 'Two', path: ROOT_B })],
        activeProjectId: 'p1'
      })
      useBotGroupsStore.setState({
        groups: [
          {
            id: 'g1',
            slug: 'crew',
            name: 'Crew',
            description: '',
            projectIds: ['p1', 'p2'],
            createdAt: 1,
            updatedAt: 1,
            members: []
          }
        ],
        selectedProjectByGroup: { g1: 'p2' }
      })
      useWorkspaceStore.setState({ activeProjectId: 'group:g1' })
      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState()).toMatchObject({
        open: true,
        cwd: ROOT_B,
        projectId: 'p2'
      })
      expect(useGitSheetStore.getState().projectId).not.toContain('group:')

      useGitSheetStore.setState({ open: false, cwd: '', projectId: '', contextKey: '' })
      useBotGroupsStore.setState({ selectedProjectByGroup: {} })
      useGitSheetStore.getState().openGitSheet()
      expect(useGitSheetStore.getState().open).toBe(false)
      expect(logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'warn', source: 'git-sheet-store' })
      )
    })

    it('rejects explicit virtual workspace ids', () => {
      useGitSheetStore.getState().openGitSheet('bot:dev')
      expect(useGitSheetStore.getState().open).toBe(false)
      useGitSheetStore.getState().openGitSheet('group:g1')
      expect(useGitSheetStore.getState().open).toBe(false)
      expect(logFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'warn', source: 'git-sheet-store' })
      )
    })
  })
})
