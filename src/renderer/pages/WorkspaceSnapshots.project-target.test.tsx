import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@/types/project'

const { targetRef, mobileRef, spies, mocks } = vi.hoisted(() => ({
  targetRef: { current: 'proj-1' },
  mobileRef: { current: false },
  spies: {
    loader: vi.fn(),
    createHook: vi.fn(),
    restoreHook: vi.fn(),
    renameHook: vi.fn()
  },
  mocks: {
    create: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    deleteSnapshot: vi.fn(async () => undefined),
    renameSnapshot: vi.fn(async () => undefined),
    snapshots: [] as Snapshot[]
  }
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn(async () => {}) }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileRef.current,
  MOBILE_WEB_SHELL_MAX_PX: 767
}))
vi.mock('@/hooks/use-snapshots', () => ({
  useSnapshotLoader: spies.loader,
  useCreateSnapshot: spies.createHook.mockImplementation(() => mocks.create),
  useRestoreSnapshot: spies.restoreHook.mockImplementation(() => mocks.restore),
  useRenameSnapshot: spies.renameHook.mockImplementation(() => mocks.renameSnapshot),
  useSnapshotActions: () => ({
    loadSnapshots: vi.fn(),
    createSnapshot: mocks.create,
    deleteSnapshot: mocks.deleteSnapshot,
    getSnapshot: vi.fn(),
    clearSnapshots: vi.fn(),
    renameSnapshot: mocks.renameSnapshot
  }),
  useSnapshotLoading: () => false,
  useSnapshots: () => mocks.snapshots
}))
vi.mock('@/stores/project-store', () => ({
  useActiveProject: () => ({ id: 'proj-1', name: 'Alpha', color: 'blue' as const }),
  useActiveProjectId: () => 'proj-1',
  useProjectsLoaded: () => true,
  useProjectActions: () => ({ addProject: vi.fn() })
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: (selector: (state: { activeProjectId: string }) => unknown) =>
    selector({ activeProjectId: targetRef.current })
}))
vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: (selector: (state: { terminals: unknown[] }) => unknown) =>
    selector({
      terminals: [{ id: 'term-a', projectId: 'proj-1', name: 'A terminal', ptyId: 'pty-a' }]
    })
}))
vi.mock('@/components/CreateSnapshotModal', () => ({
  CreateSnapshotModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="create-snapshot-modal" /> : null
}))
vi.mock('@/components/RestoreSnapshotModal', () => ({
  RestoreSnapshotModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="restore-snapshot-modal" /> : null
}))
vi.mock('@/components/DeleteSnapshotModal', () => ({
  DeleteSnapshotModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="delete-snapshot-modal" /> : null
}))
vi.mock('@/components/NewProjectModal', () => ({ NewProjectModal: () => null }))

import WorkspaceSnapshots from './WorkspaceSnapshots'

const oldSnapshot: Snapshot = {
  id: 'snap-old',
  projectId: 'proj-1',
  name: 'Old project snapshot',
  description: 'must not show in bot/group',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  paneCount: 1,
  processCount: 0
}

function renderPage() {
  return render(
    <MemoryRouter>
      <WorkspaceSnapshots />
    </MemoryRouter>
  )
}

describe('WorkspaceSnapshots effective workspace project target', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    targetRef.current = 'proj-1'
    mobileRef.current = false
    mocks.snapshots = [oldSnapshot]
  })

  it.each([
    'bot:dev',
    'group:g1'
  ])('does not load, display, or create/restore the previous project snapshots in %s', (target) => {
    targetRef.current = target
    renderPage()

    expect(spies.loader).toHaveBeenCalledWith(null)
    expect(spies.createHook).toHaveBeenCalledWith(null)
    expect(spies.restoreHook).toHaveBeenCalledWith(null)
    expect(screen.queryByText('Old project snapshot')).not.toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create New Snapshot' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create First Snapshot' })).not.toBeInTheDocument()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.restore).not.toHaveBeenCalled()
    expect(mocks.deleteSnapshot).not.toHaveBeenCalled()
  })

  it('keeps explicit real-project snapshots working with the same target', () => {
    renderPage()

    expect(spies.loader).toHaveBeenCalledWith('proj-1')
    expect(spies.createHook).toHaveBeenCalledWith('proj-1')
    expect(spies.restoreHook).toHaveBeenCalledWith('proj-1')
    expect(screen.getByText('Old project snapshot')).toBeInTheDocument()
    expect(screen.getByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Create New Snapshot' }))
    expect(screen.getByTestId('create-snapshot-modal')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByTestId('restore-snapshot-modal')).toBeInTheDocument()
  })

  it('keeps a project-less mobile workspace free of old snapshots and create CTAs', () => {
    targetRef.current = 'bot:dev'
    mobileRef.current = true
    renderPage()

    expect(screen.queryByText('Old project snapshot')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Create First Snapshot' })).not.toBeInTheDocument()
  })
})
