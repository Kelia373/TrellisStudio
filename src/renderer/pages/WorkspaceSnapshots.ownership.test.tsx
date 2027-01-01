import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Snapshot } from '@/types/project'

const { workspaceRef, projectRef, mobileRef, spies, mocks } = vi.hoisted(() => ({
  workspaceRef: { current: 'proj-a' },
  projectRef: {
    current: { id: 'proj-a', name: 'Alpha', color: 'blue' as const }
  } as { current: { id: string; name: string; color: 'blue' | 'green' } },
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
  useActiveProject: () => projectRef.current,
  useActiveProjectId: () => projectRef.current.id,
  useProjectsLoaded: () => true,
  useProjectActions: () => ({ addProject: vi.fn() })
}))
vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: (selector: (state: { activeProjectId: string }) => unknown) =>
    selector({ activeProjectId: workspaceRef.current })
}))
vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: (selector: (state: { terminals: unknown[] }) => unknown) =>
    selector({
      terminals: [
        { id: 'term-a', projectId: 'proj-a', name: 'A terminal', ptyId: 'pty-a' },
        { id: 'term-b', projectId: 'proj-b', name: 'B terminal', ptyId: 'pty-b' }
      ]
    })
}))
vi.mock('@/components/CreateSnapshotModal', () => ({
  CreateSnapshotModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="create-snapshot-modal" /> : null
}))
vi.mock('@/components/RestoreSnapshotModal', () => ({
  RestoreSnapshotModal: ({
    isOpen,
    snapshot,
    onRestore
  }: {
    isOpen: boolean
    snapshot: Snapshot | null
    onRestore: () => Promise<void>
  }) =>
    isOpen ? (
      <div data-testid="restore-snapshot-modal" data-snapshot={snapshot?.id ?? ''}>
        <button type="button" onClick={() => void onRestore()}>
          Confirm Restore
        </button>
      </div>
    ) : null
}))
vi.mock('@/components/DeleteSnapshotModal', () => ({
  DeleteSnapshotModal: ({
    isOpen,
    snapshot,
    onDelete
  }: {
    isOpen: boolean
    snapshot: Snapshot | null
    onDelete: () => Promise<void>
  }) =>
    isOpen ? (
      <div data-testid="delete-snapshot-modal" data-snapshot={snapshot?.id ?? ''}>
        <button type="button" onClick={() => void onDelete()}>
          Confirm Delete
        </button>
      </div>
    ) : null
}))
vi.mock('@/components/NewProjectModal', () => ({ NewProjectModal: () => null }))

import WorkspaceSnapshots from './WorkspaceSnapshots'

const snapshotA: Snapshot = {
  id: 'snap-a',
  projectId: 'proj-a',
  name: 'Snapshot A',
  description: 'Old project snapshot',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  paneCount: 1,
  processCount: 0
}

const snapshotB: Snapshot = {
  id: 'snap-b',
  projectId: 'proj-b',
  name: 'Snapshot B',
  description: 'Current project snapshot',
  createdAt: new Date('2026-01-02T00:00:00.000Z'),
  paneCount: 2,
  processCount: 1
}

function renderTree() {
  return (
    <MemoryRouter>
      <WorkspaceSnapshots />
    </MemoryRouter>
  )
}

/** Switch workspace target while keeping the previous project-store fallback on virtual targets. */
function switchTarget(target: 'proj-a' | 'proj-b' | 'bot:dev' | 'group:g1') {
  workspaceRef.current = target
  if (target === 'proj-a') {
    projectRef.current = { id: 'proj-a', name: 'Alpha', color: 'blue' }
  } else if (target === 'proj-b') {
    projectRef.current = { id: 'proj-b', name: 'Beta', color: 'green' }
  }
}

describe('WorkspaceSnapshots modal ownership across workspace targets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    workspaceRef.current = 'proj-a'
    projectRef.current = { id: 'proj-a', name: 'Alpha', color: 'blue' }
    mobileRef.current = false
    mocks.snapshots = [snapshotA, snapshotB]
    mocks.create.mockResolvedValue(undefined)
    mocks.restore.mockResolvedValue(undefined)
    mocks.deleteSnapshot.mockResolvedValue(undefined)
    mocks.renameSnapshot.mockResolvedValue(undefined)
  })

  it('clears project A restore/create dialogs when switching to B directly or through a virtual workspace', () => {
    const view = render(renderTree())

    fireEvent.click(screen.getByRole('button', { name: 'Create New Snapshot' }))
    expect(screen.getByTestId('create-snapshot-modal')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[0] as HTMLElement)
    expect(screen.getByTestId('restore-snapshot-modal')).toHaveAttribute('data-snapshot', 'snap-a')

    switchTarget('proj-b')
    view.rerender(renderTree())

    expect(screen.queryByTestId('restore-snapshot-modal')).not.toBeInTheDocument()
    expect(screen.queryByTestId('create-snapshot-modal')).not.toBeInTheDocument()
    expect(screen.queryByText('Snapshot A')).not.toBeInTheDocument()
    expect(screen.getByText('Snapshot B')).toBeInTheDocument()
    expect(mocks.restore).not.toHaveBeenCalled()

    // Open B's restore confirmation, then leave through a Bot workspace and
    // return to B: the old confirmation must not silently become usable again.
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    expect(screen.getByTestId('restore-snapshot-modal')).toHaveAttribute('data-snapshot', 'snap-b')

    switchTarget('bot:dev')
    view.rerender(renderTree())
    expect(screen.queryByTestId('restore-snapshot-modal')).not.toBeInTheDocument()
    expect(screen.queryByText('Snapshot A')).not.toBeInTheDocument()
    expect(screen.queryByText('Snapshot B')).not.toBeInTheDocument()

    switchTarget('proj-b')
    view.rerender(renderTree())
    expect(screen.queryByTestId('restore-snapshot-modal')).not.toBeInTheDocument()
    expect(screen.getByText('Snapshot B')).toBeInTheDocument()
    expect(mocks.restore).not.toHaveBeenCalled()
  })

  it('clears stale delete confirmation and inline rename across target switches and only mutates the current project snapshot', async () => {
    mobileRef.current = true
    const view = render(renderTree())

    fireEvent.click(screen.getByRole('button', { name: 'Delete snapshot' }))
    expect(screen.getByTestId('delete-snapshot-modal')).toHaveAttribute('data-snapshot', 'snap-a')

    switchTarget('group:g1')
    view.rerender(renderTree())
    expect(screen.queryByTestId('delete-snapshot-modal')).not.toBeInTheDocument()

    switchTarget('proj-a')
    view.rerender(renderTree())
    expect(screen.queryByTestId('delete-snapshot-modal')).not.toBeInTheDocument()
    expect(mocks.deleteSnapshot).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Rename snapshot' }))
    const input = await screen.findByRole('textbox', { name: 'Rename snapshot' })
    fireEvent.change(input, { target: { value: 'Stale A rename' } })

    switchTarget('bot:dev')
    view.rerender(renderTree())
    expect(screen.queryByRole('textbox', { name: 'Rename snapshot' })).not.toBeInTheDocument()

    switchTarget('proj-a')
    view.rerender(renderTree())
    expect(screen.queryByRole('textbox', { name: 'Rename snapshot' })).not.toBeInTheDocument()
    expect(mocks.renameSnapshot).not.toHaveBeenCalled()

    switchTarget('proj-b')
    view.rerender(renderTree())

    fireEvent.click(screen.getByRole('button', { name: 'Delete snapshot' }))
    expect(screen.getByTestId('delete-snapshot-modal')).toHaveAttribute('data-snapshot', 'snap-b')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))
    await waitFor(() => {
      expect(mocks.deleteSnapshot).toHaveBeenCalledWith('snap-b')
    })
    expect(mocks.deleteSnapshot).not.toHaveBeenCalledWith('snap-a')
    await waitFor(() => {
      expect(screen.queryByTestId('delete-snapshot-modal')).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Rename snapshot' }))
    const bInput = await screen.findByRole('textbox', { name: 'Rename snapshot' })
    fireEvent.change(bInput, { target: { value: 'Beta renamed' } })
    fireEvent.keyDown(bInput, { key: 'Enter' })
    await waitFor(() => {
      expect(mocks.renameSnapshot).toHaveBeenCalledWith('snap-b', 'Beta renamed')
    })
    expect(mocks.renameSnapshot).not.toHaveBeenCalledWith('snap-a', expect.anything())
  })

  it('surfaces a visible toast when delete fails (rollback handled by the store)', async () => {
    mobileRef.current = true
    mocks.deleteSnapshot.mockRejectedValue(new Error('disk full'))
    render(renderTree())

    fireEvent.click(screen.getByRole('button', { name: 'Delete snapshot' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Could not delete the snapshot. Try again.')
    })
    expect(screen.getByTestId('delete-snapshot-modal')).toBeInTheDocument()
  })
})
