import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PersistedSnapshot } from '../../shared/types/persistence.types'

const {
  mockTerminalApiSpawn,
  mockTerminalApiKill,
  mockTerminalApiAttach,
  mockTerminalApiListPreserved,
  mockLogFrontendError,
  mockGetTerminalAttachCursor,
  mockForgetTerminalAttachCursor,
  mockCreateSnapshot,
  mockGetSnapshot,
  mockLoadSnapshots,
  mockRenameSnapshot,
  mockAddTerminal,
  mockSetTerminalPtyId,
  mockSetTerminalClaim,
  mockCloseTerminal,
  mockSelectTerminal
} = vi.hoisted(() => ({
  mockTerminalApiSpawn: vi.fn(),
  mockTerminalApiKill: vi.fn(),
  mockTerminalApiAttach: vi.fn(),
  mockTerminalApiListPreserved: vi.fn(),
  mockLogFrontendError: vi.fn(),
  mockGetTerminalAttachCursor: vi.fn(),
  mockForgetTerminalAttachCursor: vi.fn(),
  mockCreateSnapshot: vi.fn(),
  mockGetSnapshot: vi.fn(),
  mockLoadSnapshots: vi.fn(),
  mockRenameSnapshot: vi.fn(),
  mockAddTerminal: vi.fn(),
  mockSetTerminalPtyId: vi.fn(),
  mockSetTerminalClaim: vi.fn(),
  mockCloseTerminal: vi.fn(),
  mockSelectTerminal: vi.fn()
}))

const mockTerminalStoreState = {
  terminals: [] as Array<{
    id: string
    projectId: string
    name?: string
    shell?: string
    cwd?: string
    ptyId?: string
    claim?: string
    transcript?: string
    rendererAttachmentCount?: number
  }>,
  activeTerminalId: '',
  closeTerminal: mockCloseTerminal,
  addTerminal: mockAddTerminal,
  setTerminalPtyId: mockSetTerminalPtyId,
  setTerminalClaim: mockSetTerminalClaim,
  selectTerminal: mockSelectTerminal
}

const mockProjectState = {
  activeProjectId: 'proj-1',
  projects: [{ id: 'proj-1', name: 'Test', path: '/test', envVars: [] }]
}

vi.mock('@/stores/terminal-store', () => ({
  useTerminalStore: Object.assign(
    (selector?: (state: typeof mockTerminalStoreState) => unknown) =>
      selector ? selector(mockTerminalStoreState) : mockTerminalStoreState,
    { getState: () => mockTerminalStoreState }
  )
}))

vi.mock('@/stores/project-store', () => ({
  useProjectStore: Object.assign(
    (selector?: (state: typeof mockProjectState) => unknown) =>
      selector ? selector(mockProjectState) : mockProjectState,
    { getState: () => mockProjectState }
  )
}))

vi.mock('@/stores/snapshot-store', () => ({
  useSnapshotActions: () => ({
    getSnapshot: mockGetSnapshot,
    renameSnapshot: mockRenameSnapshot,
    createSnapshot: mockCreateSnapshot,
    loadSnapshots: mockLoadSnapshots
  }),
  useSnapshotLoading: () => false,
  useSnapshots: () => []
}))

vi.mock('@/lib/api', () => ({
  terminalApi: {
    spawn: mockTerminalApiSpawn,
    kill: mockTerminalApiKill,
    attach: mockTerminalApiAttach,
    listPreserved: mockTerminalApiListPreserved
  }
}))

vi.mock('@/lib/env-parser', () => ({
  passThroughProjectEnv: () => ({ env: {}, hasProjectEnv: false })
}))

vi.mock('@/lib/log-api', () => ({ logFrontendError: mockLogFrontendError }))

vi.mock('@/lib/terminal-attach-cursor', () => ({
  getTerminalAttachCursor: mockGetTerminalAttachCursor,
  forgetTerminalAttachCursor: mockForgetTerminalAttachCursor,
  rememberTerminalAttachCursor: vi.fn(),
  advanceTerminalAttachCursor: vi.fn()
}))

import type { Terminal as XtermTerminal } from '@xterm/xterm'
import {
  mockAttachResult,
  mockPersistedTerminal,
  mockPreservedPty,
  mockSpawnedTerminal
} from '@/lib/test-utils/terminal'
import { clearRegistry, registerTerminal } from '@/utils/terminal-registry'
import {
  useCreateSnapshot,
  useRenameSnapshot,
  useRestoreSnapshot,
  useSnapshotLoader
} from './use-snapshots'

const snapshot: PersistedSnapshot = {
  id: 'snap-1',
  projectId: 'proj-1',
  name: 'Snap',
  createdAt: '2026-03-09T00:00:00.000Z',
  terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', cwd: '/test', scrollback: [] })],
  activeTerminalId: 't1'
}

describe('useRestoreSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetTerminalAttachCursor.mockReset()
    mockTerminalStoreState.terminals = []
    // CAP-3: spawn is the only claim issuance path — the fixture carries it.
    mockTerminalApiSpawn.mockResolvedValue({
      success: true,
      data: mockSpawnedTerminal({ claim: 'lease-claim-snapshot' })
    })
    mockTerminalApiKill.mockResolvedValue({ success: true, data: undefined })
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiAttach.mockResolvedValue({
      success: true,
      data: mockAttachResult({ id: 'pty-1' })
    })
    mockGetSnapshot.mockResolvedValue(snapshot)
    mockAddTerminal.mockReturnValue({ id: 'term-1' })
  })

  it('refuses a fetched snapshot owned by another project before any restore, write, or kill', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'term-other', projectId: 'proj-1', name: 'Project terminal', ptyId: 'pty-other' }
    ]
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      id: 'snap-other',
      projectId: 'proj-2'
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await expect(result.current('snap-other')).rejects.toThrow(/current project/i)

    expect(mockTerminalApiListPreserved).not.toHaveBeenCalled()
    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSetTerminalClaim).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
  })

  it('refuses a restore whose target changed while the snapshot fetch was in flight', async () => {
    let resolveSnapshot: (value: PersistedSnapshot | null) => void = () => {}
    mockGetSnapshot.mockReturnValue(
      new Promise<PersistedSnapshot | null>((resolve) => {
        resolveSnapshot = resolve
      })
    )
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old shell', ptyId: 'pty-old' }
    ]

    const { result, rerender } = renderHook(
      ({ target }: { target: string }) => useRestoreSnapshot(target),
      { initialProps: { target: 'proj-1' } }
    )
    const pending = result.current('snap-1')
    rerender({ target: 'proj-2' })
    resolveSnapshot(snapshot)

    await expect(pending).rejects.toThrow(/current project/i)

    expect(mockTerminalApiListPreserved).not.toHaveBeenCalled()
    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSetTerminalClaim).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
  })

  it('passes projectId into the spawn payload (web server requires non-empty projectId)', async () => {
    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-1' })
    )
    // CAP-3: the issued claim from the snapshot re-spawn lands in the terminal store.
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-1', 'lease-claim-snapshot')
  })

  it('reattaches a matching preserved PTY without spawning and only kills the superseded project terminal', async () => {
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({
          id: 'pty-kept',
          shell: 'bash',
          cwd: '/test',
          claim: 'claim-kept'
        })
      ]
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' },
      { id: 'term-kept', projectId: 'proj-1', ptyId: 'pty-kept' },
      { id: 'term-other', projectId: 'other-proj', ptyId: 'pty-other' }
    ]

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiListPreserved).toHaveBeenCalledWith('proj-1')
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-kept', 'claim-kept', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-old')
    expect(mockTerminalApiKill).not.toHaveBeenCalledWith('pty-kept')
    expect(mockTerminalApiKill).not.toHaveBeenCalledWith('pty-other')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-kept')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-kept', 'claim-kept')
  })

  it('uses the current local terminal identity to resolve two swapped same-metadata preserved PTYs', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 'term-a', name: 'A', shell: 'bash', cwd: '/same' }),
        mockPersistedTerminal({ id: 'term-b', name: 'B', shell: 'bash', cwd: '/same' })
      ],
      activeTerminalId: 'term-a'
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({ id: 'pty-1', shell: 'bash', cwd: '/same', claim: 'claim-1' }),
        mockPreservedPty({ id: 'pty-2', shell: 'bash', cwd: '/same', claim: 'claim-2' })
      ]
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-a', projectId: 'proj-1', ptyId: 'pty-2' },
      { id: 'term-b', projectId: 'proj-1', ptyId: 'pty-1' }
    ]
    mockAddTerminal.mockReturnValueOnce({ id: 'new-a' }).mockReturnValueOnce({ id: 'new-b' })

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(1, 'pty-2', 'claim-2', 1)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(2, 'pty-1', 'claim-1', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-a', 'proj-1')
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-b', 'proj-1')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('new-a', 'pty-2')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('new-b', 'pty-1')
  })

  it('does not guess a preserved PTY when either side is missing cwd', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/test' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({
          id: 'pty-no-cwd',
          shell: 'bash',
          cwd: undefined as unknown as string,
          claim: 'claim-no-cwd'
        })
      ]
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await expect(result.current('snap-1')).rejects.toThrow(/ambiguous/i)

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
  })

  it('does not guess when the snapshot terminal is missing cwd', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({ id: 'pty-no-cwd', shell: 'bash', cwd: '/test', claim: 'claim-no-cwd' })
      ]
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await expect(result.current('snap-1')).rejects.toThrow(/ambiguous/i)

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
  })

  it('does not pick the first of several same-shell same-cwd preserved candidates', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/same' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({ id: 'pty-1', shell: 'bash', cwd: '/same', claim: 'claim-1' }),
        mockPreservedPty({ id: 'pty-2', shell: 'bash', cwd: '/same', claim: 'claim-2' })
      ]
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await expect(result.current('snap-1')).rejects.toThrow(/ambiguous/i)

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
  })

  it('requires mutual uniqueness when several snapshot terminals could claim one preserved PTY', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/same' }),
        mockPersistedTerminal({ id: 't2', name: 'T2', shell: 'bash', cwd: '/same' })
      ],
      activeTerminalId: 't1'
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [mockPreservedPty({ id: 'pty-1', shell: 'bash', cwd: '/same', claim: 'claim-1' })]
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await expect(result.current('snap-1')).rejects.toThrow(/ambiguous/i)

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
  })

  it('protects a live-attached preserved PTY from kill even when a local terminal record overlaps it', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/wanted' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({
          id: 'pty-shared',
          shell: 'bash',
          cwd: '/other',
          claim: 'shared-claim',
          hasLiveAttachment: true
        })
      ]
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', ptyId: 'pty-shared' }
    ]

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockTerminalApiAttach).not.toHaveBeenCalledWith('pty-shared', 'shared-claim', 1)
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
  })

  it('can reattach a unique live-attached preserved PTY with its shared claim without killing it', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/shared' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({
          id: 'pty-shared',
          shell: 'bash',
          cwd: '/shared',
          claim: 'shared-claim',
          hasLiveAttachment: true
        })
      ]
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', ptyId: 'pty-shared' }
    ]

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-shared', 'shared-claim', 1)
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
  })

  it('leaves unmatched preserved background PTYs in place', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/same' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({ id: 'pty-keep', shell: 'bash', cwd: '/same', claim: 'claim-keep' }),
        mockPreservedPty({ id: 'pty-bg', shell: 'zsh', cwd: '/background', claim: 'claim-bg' })
      ]
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-keep', 'claim-keep', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
  })

  it('never matches or kills a preserved PTY owned by another project local record', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/same' })]
    })
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [
        mockPreservedPty({ id: 'pty-other', shell: 'bash', cwd: '/same', claim: 'claim-other' })
      ]
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-other', projectId: 'other-proj', ptyId: 'pty-other' }
    ]

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockCloseTerminal).not.toHaveBeenCalled()
  })

  it('rejects when preserved listing throws, preserves current terminals, and succeeds on retry', async () => {
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved
      .mockRejectedValueOnce(new Error('host lookup failed'))
      .mockResolvedValueOnce({ success: true, data: [] })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/host lookup failed/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()

    await result.current('snap-1')

    expect(mockTerminalApiListPreserved).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
    expect(mockAddTerminal).toHaveBeenCalledTimes(1)
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-1')
    expect(mockSelectTerminal).toHaveBeenCalledWith('term-1')
  })

  it('rejects when preserved listing returns failure without touching current terminals', async () => {
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved.mockResolvedValue({
      success: false,
      error: 'host busy',
      code: 'HOST_BUSY'
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/host busy/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
  })

  it('rejects ambiguous matches before destructive work and retries after matches are unique', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/same' })]
    })
    mockTerminalApiListPreserved
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({ id: 'pty-1', shell: 'bash', cwd: '/same', claim: 'claim-1' }),
          mockPreservedPty({ id: 'pty-2', shell: 'bash', cwd: '/same', claim: 'claim-2' })
        ]
      })
      .mockResolvedValueOnce({
        success: true,
        data: [mockPreservedPty({ id: 'pty-1', shell: 'bash', cwd: '/same', claim: 'claim-1' })]
      })
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/ambiguous/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()

    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-1', 'claim-1', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-1')
  })

  it('rejects a failed attach without spawning a duplicate and retries the same preserved PTY', async () => {
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [mockPreservedPty({ id: 'pty-keep', shell: 'bash', cwd: '/test', claim: 'claim-keep' })]
    })
    mockTerminalApiAttach
      .mockResolvedValueOnce({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })
      .mockResolvedValueOnce({
        success: true,
        data: mockAttachResult({ id: 'pty-keep' })
      })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/could not reconnect/i)
    expect(String(failure)).toMatch(/unauthorized/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-keep', 'claim-keep', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()

    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(2, 'pty-keep', 'claim-keep', 1)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-keep')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-keep', 'claim-keep')
  })

  it('rejects a thrown attach error without spawning or touching current terminals', async () => {
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved.mockResolvedValue({
      success: true,
      data: [mockPreservedPty({ id: 'pty-keep', shell: 'bash', cwd: '/test', claim: 'claim-keep' })]
    })
    mockTerminalApiAttach.mockRejectedValueOnce(new Error('ipc channel closed'))

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/ipc channel closed/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
  })

  it('rejects a failed fresh spawn, rolls back staged PTYs, and keeps current terminals', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/one' }),
        mockPersistedTerminal({ id: 't2', name: 'T2', shell: 'bash', cwd: '/two' })
      ],
      activeTerminalId: 't1'
    })
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiSpawn
      .mockResolvedValueOnce({
        success: true,
        data: mockSpawnedTerminal({ id: 'pty-new-1', claim: 'claim-new-1' })
      })
      .mockResolvedValueOnce({ success: false, error: 'spawn failed', code: 'SPAWN_FAILED' })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/could not create a terminal/i)
    expect(String(failure)).toMatch(/spawn failed/i)
    expect(String(failure)).toMatch(/left unchanged/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-new-1')
    expect(mockTerminalApiKill).not.toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
  })

  it('keeps an old terminal when its commit-stage kill returns failure, rolls back a staged PTY, and reports partial failure', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old shell', ptyId: 'pty-old' }
    ]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiKill
      .mockResolvedValueOnce({ success: false, error: 'still alive', code: 'KILL_FAILED' })
      .mockResolvedValueOnce({ success: true, data: undefined })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/partial failure/i)
    expect(String(failure)).toMatch(/could not stop/i)
    expect(String(failure)).toMatch(/Old shell \(pty-old\)/i)
    expect(String(failure)).toMatch(/still alive/i)
    expect(String(failure)).toMatch(/kept/i)
    expect(String(failure)).toMatch(/retry/i)
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(1, 'pty-old')
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(2, 'pty-1')
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSetTerminalClaim).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'use-snapshots.restoreCommit',
        message: expect.stringMatching(/pty-old.*still alive/i)
      })
    )
  })

  it('keeps an old terminal when its commit-stage kill throws and reports/logs the failure', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old shell', ptyId: 'pty-old' }
    ]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiKill
      .mockRejectedValueOnce(new Error('ipc timeout'))
      .mockResolvedValueOnce({ success: true, data: undefined })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/partial failure/i)
    expect(String(failure)).toMatch(/ipc timeout/i)
    expect(String(failure)).toMatch(/Old shell \(pty-old\)/i)
    expect(String(failure)).toMatch(/kept/i)
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(1, 'pty-old')
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(2, 'pty-1')
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'use-snapshots.restoreCommit',
        message: expect.stringMatching(/pty-old.*ipc timeout/i)
      })
    )
  })

  it('closes only explicitly stopped terminals on mixed partial failure and keeps the rest retryable', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/test' }),
        mockPersistedTerminal({ id: 't2', name: 'T2', shell: 'zsh', cwd: '/fresh' })
      ],
      activeTerminalId: 't1'
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-a', projectId: 'proj-1', name: 'A', ptyId: 'pty-a' },
      { id: 'term-b', projectId: 'proj-1', name: 'B', ptyId: 'pty-b' },
      {
        id: 'term-reused',
        projectId: 'proj-1',
        name: 'Reused',
        ptyId: 'pty-reused',
        claim: 'claim-reused',
        transcript: 'detached-output-once',
        rendererAttachmentCount: 0
      },
      {
        id: 'term-protected',
        projectId: 'proj-1',
        name: 'Protected',
        ptyId: 'pty-protected',
        claim: 'claim-protected'
      },
      { id: 'term-no-pty', projectId: 'proj-1', name: 'No PTY' }
    ]
    mockTerminalApiListPreserved
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({
            id: 'pty-reused',
            shell: 'bash',
            cwd: '/test',
            claim: 'claim-reused'
          }),
          mockPreservedPty({
            id: 'pty-protected',
            shell: 'zsh',
            cwd: '/protected',
            claim: 'claim-protected',
            hasLiveAttachment: true
          })
        ]
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({
            id: 'pty-reused',
            shell: 'bash',
            cwd: '/test',
            claim: 'claim-reused-2',
            hasLiveAttachment: true
          }),
          mockPreservedPty({
            id: 'pty-protected',
            shell: 'zsh',
            cwd: '/protected',
            claim: 'claim-protected',
            hasLiveAttachment: true
          })
        ]
      })
    mockTerminalApiKill
      .mockResolvedValueOnce({ success: true, data: undefined })
      .mockResolvedValueOnce({ success: false, error: 'busy', code: 'KILL_FAILED' })
      .mockResolvedValueOnce({ success: true, data: undefined })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/partial failure/i)
    expect(String(failure)).toMatch(/could not stop/i)
    expect(String(failure)).toMatch(/B \(pty-b\)/i)
    expect(String(failure)).toMatch(/busy/i)
    expect(String(failure)).toMatch(/terminals that stopped were closed/i)
    expect(String(failure)).toMatch(/still-running terminals were kept/i)
    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiAttach).toHaveBeenCalledWith('pty-reused', 'claim-reused', 1)
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(3)
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(1, 'pty-a')
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(2, 'pty-b')
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(3, 'pty-1')
    expect(mockCloseTerminal).toHaveBeenCalledTimes(1)
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-a', 'proj-1')
    expect(mockCloseTerminal).not.toHaveBeenCalledWith('term-b', 'proj-1')
    expect(mockCloseTerminal).not.toHaveBeenCalledWith('term-reused', 'proj-1')
    expect(mockCloseTerminal).not.toHaveBeenCalledWith('term-protected', 'proj-1')
    expect(mockCloseTerminal).not.toHaveBeenCalledWith('term-no-pty', 'proj-1')
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSetTerminalPtyId).not.toHaveBeenCalled()
    expect(mockSetTerminalClaim).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    // Retained store entries keep their valid claim bindings for retry.
    expect(
      mockTerminalStoreState.terminals.find((terminal) => terminal.id === 'term-reused')?.claim
    ).toBe('claim-reused')
    expect(
      mockTerminalStoreState.terminals.find((terminal) => terminal.id === 'term-protected')?.claim
    ).toBe('claim-protected')
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'use-snapshots.restoreCommit',
        message: expect.stringMatching(/pty-b.*busy/i)
      })
    )

    // Retry succeeds once the remaining old kill succeeds, verifying this
    // connection with a resume cursor (no retained-log replay) and spawning
    // only the unmatched snapshot terminal. `hasLiveAttachment` being true
    // from another connection does not skip that verification.
    mockGetTerminalAttachCursor.mockReturnValue({ lastSeq: 9, logEpoch: 'epoch-1' })
    mockTerminalApiKill.mockResolvedValue({ success: true, data: undefined })
    mockTerminalApiSpawn.mockResolvedValueOnce({
      success: true,
      data: mockSpawnedTerminal({ id: 'pty-retry-new', claim: 'claim-retry-new' })
    })
    mockAddTerminal
      .mockReturnValueOnce({ id: 'term-retry-1' })
      .mockReturnValueOnce({ id: 'term-retry-2' })

    await result.current('snap-1')

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(1, 'pty-reused', 'claim-reused', 1)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(
      2,
      'pty-reused',
      'claim-reused-2',
      9,
      'epoch-1'
    )
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiSpawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ shell: 'zsh', cwd: '/fresh' })
    )
    expect(mockAddTerminal).toHaveBeenCalledWith('T1', 'proj-1', 'bash', '/test', undefined, {
      transcript: 'detached-output-once'
    })
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-retry-1', 'pty-reused')
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-retry-2', 'pty-retry-new')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-reused', 'claim-reused-2')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-retry-new', 'claim-retry-new')
    expect(mockSelectTerminal).toHaveBeenCalledWith('term-retry-1')
  })

  it('verifies the current connection with a resume cursor on every failed retry without duplicate replay', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/test' })],
      activeTerminalId: 't1'
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old', ptyId: 'pty-old' }
    ]
    mockTerminalApiListPreserved
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({
            id: 'pty-keep',
            shell: 'bash',
            cwd: '/test',
            claim: 'claim-keep-1'
          })
        ]
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({
            id: 'pty-keep',
            shell: 'bash',
            cwd: '/test',
            claim: 'claim-keep-2',
            hasLiveAttachment: true
          })
        ]
      })
      .mockResolvedValueOnce({
        success: true,
        data: [
          mockPreservedPty({
            id: 'pty-keep',
            shell: 'bash',
            cwd: '/test',
            claim: 'claim-keep-3',
            hasLiveAttachment: true
          })
        ]
      })
    mockTerminalApiKill
      .mockResolvedValueOnce({ success: false, error: 'busy-1', code: 'KILL_FAILED' })
      .mockResolvedValueOnce({ success: false, error: 'busy-2', code: 'KILL_FAILED' })
      .mockResolvedValueOnce({ success: true, data: undefined })
    mockGetTerminalAttachCursor
      .mockReturnValueOnce({ lastSeq: 5, logEpoch: 'epoch-1' })
      .mockReturnValueOnce({ lastSeq: 8, logEpoch: 'epoch-1' })

    const { result } = renderHook(() => useRestoreSnapshot())
    for (const expected of ['busy-1', 'busy-2']) {
      let failure: unknown
      try {
        await result.current('snap-1')
      } catch (error) {
        failure = error
      }
      expect(String(failure)).toMatch(/partial failure/i)
      expect(String(failure)).toMatch(new RegExp(expected))
    }

    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(2)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(1, 'pty-keep', 'claim-keep-1', 1)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(
      2,
      'pty-keep',
      'claim-keep-2',
      5,
      'epoch-1'
    )
    expect(mockTerminalApiSpawn).not.toHaveBeenCalled()
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(2)
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockCloseTerminal).not.toHaveBeenCalled()

    await result.current('snap-1')

    // The third attempt verified with the latest resume cursor (no reset
    // replay), then completed once the old kill succeeded.
    expect(mockTerminalApiAttach).toHaveBeenCalledTimes(3)
    expect(mockTerminalApiAttach).toHaveBeenNthCalledWith(
      3,
      'pty-keep',
      'claim-keep-3',
      8,
      'epoch-1'
    )
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(3)
    expect(mockTerminalApiKill).toHaveBeenNthCalledWith(3, 'pty-old')
    expect(mockCloseTerminal).toHaveBeenCalledTimes(1)
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
    expect(mockAddTerminal).toHaveBeenCalledTimes(1)
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-keep')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-keep', 'claim-keep-3')
  })

  it('tracks a cleanup failure when rolling back a staged PTY returns failure', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/one' }),
        mockPersistedTerminal({ id: 't2', name: 'T2', shell: 'bash', cwd: '/two' })
      ],
      activeTerminalId: 't1'
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old shell', ptyId: 'pty-old' }
    ]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiSpawn
      .mockResolvedValueOnce({
        success: true,
        data: mockSpawnedTerminal({ id: 'pty-new-1', claim: 'claim-new-1' })
      })
      .mockResolvedValueOnce({ success: false, error: 'spawn failed', code: 'SPAWN_FAILED' })
    mockTerminalApiKill.mockResolvedValueOnce({
      success: false,
      error: 'cleanup refused',
      code: 'CLEANUP_FAILED'
    })

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/could not create a terminal/i)
    expect(String(failure)).toMatch(/cleanup failed for 1 newly created terminal/i)
    expect(String(failure)).toMatch(/pty-new-1/)
    expect(String(failure)).toMatch(/cleanup refused/i)
    expect(String(failure)).toMatch(/try again/i)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-new-1')
    expect(mockTerminalApiKill).not.toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'use-snapshots.rollbackStagedSpawns',
        message: expect.stringMatching(/pty-new-1.*cleanup refused/i)
      })
    )
  })

  it('tracks a cleanup failure when rolling back a staged PTY throws', async () => {
    mockGetSnapshot.mockResolvedValue({
      ...snapshot,
      terminals: [
        mockPersistedTerminal({ id: 't1', name: 'T1', shell: 'bash', cwd: '/one' }),
        mockPersistedTerminal({ id: 't2', name: 'T2', shell: 'bash', cwd: '/two' })
      ],
      activeTerminalId: 't1'
    })
    mockTerminalStoreState.terminals = [
      { id: 'term-old', projectId: 'proj-1', name: 'Old shell', ptyId: 'pty-old' }
    ]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })
    mockTerminalApiSpawn
      .mockResolvedValueOnce({
        success: true,
        data: mockSpawnedTerminal({ id: 'pty-new-1', claim: 'claim-new-1' })
      })
      .mockResolvedValueOnce({ success: false, error: 'spawn failed', code: 'SPAWN_FAILED' })
    mockTerminalApiKill.mockRejectedValueOnce(new Error('cleanup ipc down'))

    const { result } = renderHook(() => useRestoreSnapshot())
    let failure: unknown
    try {
      await result.current('snap-1')
    } catch (error) {
      failure = error
    }

    expect(String(failure)).toMatch(/could not create a terminal/i)
    expect(String(failure)).toMatch(/cleanup failed for 1 newly created terminal/i)
    expect(String(failure)).toMatch(/pty-new-1/)
    expect(String(failure)).toMatch(/cleanup ipc down/i)
    expect(mockTerminalApiKill).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-new-1')
    expect(mockCloseTerminal).not.toHaveBeenCalled()
    expect(mockAddTerminal).not.toHaveBeenCalled()
    expect(mockSelectTerminal).not.toHaveBeenCalled()
    expect(mockLogFrontendError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        source: 'use-snapshots.rollbackStagedSpawns',
        message: expect.stringMatching(/pty-new-1.*cleanup ipc down/i)
      })
    )
  })

  it('restores normally when the preserved list is a real empty success reply', async () => {
    mockTerminalStoreState.terminals = [{ id: 'term-old', projectId: 'proj-1', ptyId: 'pty-old' }]
    mockTerminalApiListPreserved.mockResolvedValue({ success: true, data: [] })

    const { result } = renderHook(() => useRestoreSnapshot())
    await result.current('snap-1')

    expect(mockTerminalApiAttach).not.toHaveBeenCalled()
    expect(mockTerminalApiSpawn).toHaveBeenCalledTimes(1)
    expect(mockTerminalApiSpawn).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj-1' })
    )
    expect(mockTerminalApiKill).toHaveBeenCalledWith('pty-old')
    expect(mockCloseTerminal).toHaveBeenCalledWith('term-old', 'proj-1')
    expect(mockAddTerminal).toHaveBeenCalledTimes(1)
    expect(mockSetTerminalPtyId).toHaveBeenCalledWith('term-1', 'pty-1')
    expect(mockSetTerminalClaim).toHaveBeenCalledWith('pty-1', 'lease-claim-snapshot')
    expect(mockSelectTerminal).toHaveBeenCalledWith('term-1')
  })
})

describe('useCreateSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearRegistry()
    mockTerminalStoreState.activeTerminalId = ''
    mockTerminalStoreState.terminals = []
    mockCreateSnapshot.mockResolvedValue(undefined)
  })

  afterEach(() => {
    clearRegistry()
  })

  it('captures the mounted xterm scrollback by ptyId even when the store id differs', async () => {
    const lines = ['line one', 'line two']
    const xterm = {
      buffer: {
        active: {
          length: lines.length,
          getLine: (index: number) => ({
            translateToString: () => lines[index] ?? ''
          })
        }
      }
    } as unknown as XtermTerminal
    registerTerminal('pty-1', xterm)
    mockTerminalStoreState.activeTerminalId = 'term-1'
    mockTerminalStoreState.terminals = [
      {
        id: 'term-1',
        ptyId: 'pty-1',
        projectId: 'proj-1',
        name: 'T1',
        shell: 'bash',
        cwd: '/test'
      }
    ]

    const { result } = renderHook(() => useCreateSnapshot())
    await result.current('Snapshot')

    expect(mockCreateSnapshot).toHaveBeenCalledTimes(1)
    const persisted = mockCreateSnapshot.mock.calls[0][3]
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      id: 'term-1',
      name: 'T1',
      shell: 'bash',
      cwd: '/test'
    })
    expect(persisted[0].scrollback).toEqual(lines)
  })

  it('refuses virtual, bot, group, and empty project targets', async () => {
    mockTerminalStoreState.terminals = [
      { id: 'term-1', ptyId: 'pty-1', projectId: 'proj-1', name: 'T1', shell: 'bash', cwd: '/test' }
    ]
    for (const target of ['bot:dev', 'group:g1', '', null]) {
      const { result, unmount } = renderHook(() => useCreateSnapshot(target))
      await expect(result.current('Snapshot')).rejects.toThrow('No active project')
      unmount()
    }
    expect(mockCreateSnapshot).not.toHaveBeenCalled()
  })

  it('uses an explicit real project target instead of the active project', async () => {
    const { result } = renderHook(() => useCreateSnapshot('proj-2'))
    await result.current('Snapshot')

    expect(mockCreateSnapshot).toHaveBeenCalledWith('Snapshot', undefined, 'proj-2', [], null)
  })
})

describe('useSnapshotLoader project target', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockProjectState.activeProjectId = 'proj-1'
  })

  afterEach(() => {
    mockProjectState.activeProjectId = 'proj-1'
  })

  it('does not load snapshots for virtual or null targets', () => {
    mockProjectState.activeProjectId = 'bot:dev'
    const implicit = renderHook(() => useSnapshotLoader())
    expect(mockLoadSnapshots).not.toHaveBeenCalled()
    implicit.unmount()

    for (const target of ['bot:dev', 'group:g1', null]) {
      const { unmount } = renderHook(() => useSnapshotLoader(target))
      expect(mockLoadSnapshots).not.toHaveBeenCalled()
      unmount()
    }
  })

  it('loads snapshots for a real explicit or active project', () => {
    const explicit = renderHook(() => useSnapshotLoader('proj-2'))
    expect(mockLoadSnapshots).toHaveBeenCalledWith('proj-2')
    explicit.unmount()

    mockLoadSnapshots.mockClear()
    const implicit = renderHook(() => useSnapshotLoader())
    expect(mockLoadSnapshots).toHaveBeenCalledWith('proj-1')
    implicit.unmount()
  })
})

describe('useRenameSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRenameSnapshot.mockResolvedValue(undefined)
  })

  it('delegates to the store renameSnapshot action', async () => {
    const { result } = renderHook(() => useRenameSnapshot())
    await result.current('snap-1', 'Fresh Name')

    expect(mockRenameSnapshot).toHaveBeenCalledTimes(1)
    expect(mockRenameSnapshot).toHaveBeenCalledWith('snap-1', 'Fresh Name')
  })

  it('propagates store failures so callers can surface a toast', async () => {
    mockRenameSnapshot.mockRejectedValue(new Error('Failed to persist snapshot rename: Disk full'))

    const { result } = renderHook(() => useRenameSnapshot())
    await expect(result.current('snap-1', 'Doomed')).rejects.toThrow(
      'Failed to persist snapshot rename: Disk full'
    )
  })
})
