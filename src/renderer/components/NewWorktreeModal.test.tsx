import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { NewWorktreeModal } from './NewWorktreeModal'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  createSymlinks: vi.fn(),
  log: vi.fn(),
  branches: vi.fn(),
  reconcile: vi.fn(),
  openTerminal: vi.fn(),
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  worktreeApi: {
    branches: mocks.branches,
    create: mocks.create,
    createSymlinks: mocks.createSymlinks
  }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: mocks.log }))
vi.mock('@/lib/worktree-api', () => ({
  worktreeApi: { createSymlinks: mocks.createSymlinks }
}))
vi.mock('@/lib/worktree-reconciler', () => ({ reconcileProjectWorktrees: mocks.reconcile }))
vi.mock('@/lib/terminal-spawn', () => ({
  openTerminalAtCwd: (...args: unknown[]) => mocks.openTerminal(...args)
}))
vi.mock('sonner', () => ({
  toast: Object.assign(mocks.toast, {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError
  })
}))
vi.mock('@/hooks/use-toast', () => ({ toast: vi.fn() }))

const initialProjects = useProjectStore.getState().projects

describe('NewWorktreeModal create failure', () => {
  beforeEach(() => {
    mocks.branches.mockResolvedValue({ success: true, data: [] })
    mocks.create.mockReset()
    mocks.log.mockReset()
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'P', color: 'blue', path: '/work', isGitRepo: true, worktrees: [] }
      ]
    } as never)
  })
  afterEach(() => {
    cleanup()
    useProjectStore.setState({ projects: initialProjects })
  })

  it('writes one durable warn log with the host error code', async () => {
    mocks.create.mockResolvedValue({
      success: false,
      error: 'A branch with that name already exists.',
      code: 'BRANCH_EXISTS'
    })
    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="p1" />)
    fireEvent.change(screen.getByPlaceholderText('e.g. try-new-hero'), {
      target: { value: 'try-hero' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create & open' }))

    await waitFor(() => expect(mocks.log).toHaveBeenCalledTimes(1))
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.worktreeCreate',
      message: 'worktree create failed code=BRANCH_EXISTS'
    })
  })

  it('logs a thrown create as code=UNKNOWN only and still shows the error', async () => {
    mocks.create.mockRejectedValue(new Error('secret detail /home/me/repo'))
    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="p1" />)
    fireEvent.change(screen.getByPlaceholderText('e.g. try-new-hero'), {
      target: { value: 'try-hero' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create & open' }))

    expect(await screen.findByText('Error: secret detail /home/me/repo')).toBeTruthy()
    expect(mocks.log).toHaveBeenCalledTimes(1)
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.worktreeCreate',
      message: 'worktree create threw code=UNKNOWN'
    })
  })
})

describe('NewWorktreeModal backend path validation', () => {
  beforeEach(() => {
    mocks.branches.mockResolvedValue({ success: true, data: [] })
    for (const fn of [
      mocks.create,
      mocks.createSymlinks,
      mocks.log,
      mocks.reconcile,
      mocks.openTerminal,
      mocks.toast,
      mocks.toastSuccess,
      mocks.toastWarning,
      mocks.toastError
    ]) {
      fn.mockReset()
    }
    mocks.openTerminal.mockResolvedValue({ status: 'opened', terminalId: 't' })
  })
  afterEach(() => {
    cleanup()
    useProjectStore.setState({ projects: initialProjects })
  })

  it.each([
    ['over 240 UTF-16 characters', `/work/${'a'.repeat(230)}`],
    ['multi-byte, under 240 characters but over 200 UTF-8 bytes', `/work/${'中'.repeat(80)}`]
  ])('passes a target path %s to the backend and shows PATH_TOO_LONG', async (_label, projectPath) => {
    useProjectStore.setState({
      projects: [
        {
          id: 'p1',
          name: 'P',
          color: 'blue',
          path: projectPath,
          isGitRepo: true,
          worktrees: []
        }
      ]
    } as never)
    mocks.create.mockResolvedValue({
      success: false,
      error: 'The worktree path is too long. Choose a shorter name.',
      code: 'PATH_TOO_LONG'
    })
    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="p1" />)
    fireEvent.change(screen.getByPlaceholderText('e.g. try-new-hero'), {
      target: { value: 'try-hero' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create & open' }))

    expect(
      await screen.findByText('The worktree path is too long. Choose a shorter name.')
    ).toBeTruthy()
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath, name: 'try-hero', branch: 'try-hero' })
    )
    expect(mocks.toastError).toHaveBeenCalledWith('Failed to create worktree', {
      description: 'The worktree path is too long. Choose a shorter name.'
    })
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.worktreeCreate',
      message: 'worktree create failed code=PATH_TOO_LONG'
    })
  })
})

describe('NewWorktreeModal symlink setup', () => {
  beforeEach(() => {
    useProjectStore.setState({
      projects: [
        {
          id: 'p1',
          name: 'P',
          color: 'blue',
          path: '/work',
          isGitRepo: true,
          worktrees: [],
          symlinkDirs: ['node_modules', '.cache']
        }
      ]
    } as never)
    mocks.branches.mockResolvedValue({ success: true, data: [] })
    for (const fn of [
      mocks.create,
      mocks.createSymlinks,
      mocks.log,
      mocks.reconcile,
      mocks.openTerminal,
      mocks.toast,
      mocks.toastSuccess,
      mocks.toastWarning,
      mocks.toastError
    ]) {
      fn.mockReset()
    }
    mocks.create.mockResolvedValue({
      success: true,
      data: {
        name: 'try-hero',
        branch: 'try-hero',
        path: '/work/.termul/worktrees/try-hero',
        headCommit: ''
      }
    })
    mocks.reconcile.mockResolvedValue('updated')
    mocks.openTerminal.mockResolvedValue({ status: 'opened', terminalId: 't' })
  })
  afterEach(() => {
    cleanup()
    useProjectStore.setState({ projects: initialProjects })
  })

  async function submitCreate(onClose = vi.fn()): Promise<void> {
    render(<NewWorktreeModal isOpen onClose={onClose} projectId="p1" />)
    fireEvent.change(screen.getByPlaceholderText('e.g. try-new-hero'), {
      target: { value: 'try-hero' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create & open' }))
    await waitFor(() => expect(mocks.reconcile).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled())
  }

  it('shows symlink warnings and logs a warn when a link fails', async () => {
    mocks.createSymlinks.mockResolvedValue({
      success: true,
      data: [
        {
          path: '/work/.termul/worktrees/try-hero/node_modules',
          target: '/work/node_modules',
          status: 'failed'
        },
        {
          path: '/work/.termul/worktrees/try-hero/.cache',
          target: '/work/.cache',
          status: 'skipped'
        }
      ]
    })
    await submitCreate()
    expect(mocks.createSymlinks).toHaveBeenCalledWith('/work', '/work/.termul/worktrees/try-hero', [
      'node_modules',
      '.cache'
    ])
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Worktree created with symlink warnings', {
      description: '0 symlink(s) created, 1 skipped, 1 failed.'
    })
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.symlinks',
      message: '[worktree-symlinks] symlink setup partial: created=0 skipped=1 failed=1'
    })
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('try-hero')
  })

  it('warns when createSymlinks reports an unsuccessful result', async () => {
    const onClose = vi.fn()
    mocks.createSymlinks.mockResolvedValue({
      success: false,
      error: 'FORBIDDEN /work/.termul/worktrees/try-hero',
      code: 'FORBIDDEN'
    })
    await submitCreate(onClose)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Worktree created', {
      description: '"try-hero" created on branch "try-hero". Symlink setup had issues.'
    })
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.symlinks',
      message: '[worktree-symlinks] symlink setup failed code=FORBIDDEN'
    })
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('try-hero')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('warns when createSymlinks throws and keeps the worktree created', async () => {
    const onClose = vi.fn()
    mocks.createSymlinks.mockRejectedValue(new Error('denied /work/.termul/worktrees/try-hero'))
    await submitCreate(onClose)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Worktree created', {
      description: '"try-hero" created on branch "try-hero". Symlink setup skipped.'
    })
    expect(mocks.log).toHaveBeenCalledWith({
      level: 'warn',
      source: 'newWorktreeModal.symlinks',
      message: '[worktree-symlinks] symlink setup threw code=UNKNOWN'
    })
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain('try-hero')
    expect(mocks.openTerminal).toHaveBeenCalledWith('p1', '/work/.termul/worktrees/try-hero')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('shows the normal success toast when symlinks succeed without failures', async () => {
    mocks.createSymlinks.mockResolvedValue({
      success: true,
      data: [
        {
          path: '/work/.termul/worktrees/try-hero/node_modules',
          target: '/work/node_modules',
          status: 'created'
        }
      ]
    })
    await submitCreate()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith('Worktree created', {
      description: '"try-hero" created on branch "try-hero" with 1 symlink(s).'
    })
    expect(mocks.log).not.toHaveBeenCalled()
  })
})

describe('NewWorktreeModal Enter on the branch search', () => {
  beforeEach(() => {
    mocks.branches.mockResolvedValue({
      success: true,
      data: [{ name: 'feature/x', isCurrent: false, isRemote: false }]
    })
    mocks.create.mockReset()
    mocks.create.mockResolvedValue({ success: false, error: 'stop', code: 'BRANCH_EXISTS' })
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'P', color: 'blue', path: '/work', isGitRepo: true, worktrees: [] }
      ]
    } as never)
  })
  afterEach(() => {
    cleanup()
    useProjectStore.setState({ projects: initialProjects })
  })

  it('does not create the worktree when the keyboard Search key is pressed', async () => {
    render(<NewWorktreeModal isOpen onClose={vi.fn()} projectId="p1" />)
    fireEvent.change(screen.getByPlaceholderText('e.g. try-new-hero'), {
      target: { value: 'try-hero' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Existing Branch' }))
    fireEvent.click(await screen.findByRole('button', { name: /feature\/x/ }))
    const search = screen.getByLabelText('Search branches')
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(mocks.create).not.toHaveBeenCalled()

    // Control: Enter from the name field still creates.
    fireEvent.keyDown(screen.getByPlaceholderText('e.g. try-new-hero'), { key: 'Enter' })
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1))
  })
})
