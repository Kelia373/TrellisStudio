import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockRead,
  mockWriteDebounced,
  mockFlushPendingWrites,
  mockReadFile,
  mockWriteFile,
  mockToastError
} = vi.hoisted(() => ({
  mockRead: vi.fn(),
  mockWriteDebounced: vi.fn(async () => ({ success: true })),
  mockFlushPendingWrites: vi.fn(async () => ({ success: true })),
  mockReadFile: vi.fn(),
  mockWriteFile: vi.fn(),
  mockToastError: vi.fn()
}))

vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: mockRead,
      write: vi.fn(async () => ({ success: true })),
      writeDebounced: mockWriteDebounced,
      flushPendingWrites: mockFlushPendingWrites,
      delete: vi.fn(async () => ({ success: true }))
    },
    filesystemApi: {
      readFile: mockReadFile,
      writeFile: mockWriteFile
    }
  }
})
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/useTerminalAutoSave', () => ({ loadPersistedTerminals: vi.fn(async () => null) }))
vi.mock('sonner', () => ({ toast: { error: mockToastError } }))

import { useBlockNote } from '@/hooks/use-blocknote'
import { useCodeMirror } from '@/hooks/use-codemirror'
import {
  registerEditorContentFlusher,
  unregisterEditorContentFlusher
} from '@/lib/editor-content-flush'
import { hasPendingEditorContent } from '@/lib/editor-pending-content'
import { mockProject } from '@/lib/test-utils/store'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useEditorStore } from '@/stores/editor-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import { createProjectSwitchCoordinator } from './coordinator'
import { useProjectSwitchStatus } from './status-store'
import { createProjectSwitchDeps } from './wiring'

function editorFile(filePath: string, content: string): Record<string, unknown> {
  return {
    filePath,
    content,
    kind: 'text',
    originalContent: content,
    isDirty: false,
    language: 'text',
    lastModified: 100,
    viewMode: 'code',
    cursorPosition: { line: 1, col: 1 },
    scrollTop: 0,
    operationStatus: 'idle'
  }
}

function persistedFile(filePath: string, _content: string) {
  return {
    filePath,
    cursorPosition: { line: 1, col: 1 },
    scrollTop: 0,
    viewMode: 'code',
    isDirty: false,
    lastModified: 100,
    draftContent: undefined
  }
}

function seedStores(): void {
  useAppSettingsStore.setState({
    settings: { ...DEFAULT_APP_SETTINGS },
    isLoaded: true
  })
  useProjectStore.setState({
    projects: [
      mockProject({ id: 'old', name: 'Old', path: '/old' }),
      mockProject({ id: 'new', name: 'New', path: '/new' })
    ],
    activeProjectId: 'new',
    isLoaded: true
  })
  useWorkspaceStore.setState({
    activeProjectId: 'old',
    parkedTrees: {},
    root: { type: 'leaf', id: 'pane-old', tabs: [], activeTabId: null },
    activePaneId: 'pane-old',
    agentLauncherPaneId: null
  })
}

const containers: HTMLDivElement[] = []
const unregisters: Array<() => void> = []

afterEach(() => {
  for (const unregister of unregisters.splice(0)) unregister()
  for (const container of containers.splice(0)) container.remove()
  useEditorStore.setState({
    openFiles: new Map(),
    activeFilePath: null
  })
  useProjectSwitchStatus.setState({ pending: null, failed: null })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  vi.clearAllMocks()
  mockWriteDebounced.mockResolvedValue({ success: true })
  mockFlushPendingWrites.mockResolvedValue({ success: true })
  mockWriteFile.mockResolvedValue({ success: true, data: undefined })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 0
  })
  seedStores()
})

function mountLeavingEditor(path: string, content: string) {
  useEditorStore.setState({
    openFiles: new Map([[path, editorFile(path, content) as never]]),
    activeFilePath: path
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  containers.push(container)
  const containerRef = { current: container }
  const onChange = vi.fn((next: string) => {
    useEditorStore.getState().updateContent(path, next)
  })
  const hook = renderHook(() =>
    useCodeMirror(containerRef, {
      filePath: path,
      content,
      language: 'text',
      onChange,
      onCursorChange: vi.fn(),
      onScrollChange: vi.fn()
    })
  )
  return { hook, onChange }
}

async function waitForView(
  hook: ReturnType<typeof mountLeavingEditor>['hook']
): Promise<NonNullable<ReturnType<typeof useCodeMirror>['view']>> {
  await waitFor(() => expect(hook.result.current.view).not.toBeNull(), { timeout: 5000 })
  return hook.result.current.view!
}

function mountBlockNoteEditor(path: string, initialMarkdown: string, seedStore = true) {
  if (seedStore) {
    useEditorStore.setState({
      openFiles: new Map([[path, editorFile(path, initialMarkdown) as never]]),
      activeFilePath: path
    })
  }
  const onChange = vi.fn((next: string) => {
    useEditorStore.getState().updateContent(path, next)
  })
  const hook = renderHook(() =>
    useBlockNote({
      filePath: path,
      initialMarkdown,
      onChange
    })
  )
  registerEditorContentFlusher(path, () => hook.result.current.flushPendingContent())
  unregisters.push(() => unregisterEditorContentFlusher(path))
  return { hook, onChange }
}

async function waitForBlockNote(hook: ReturnType<typeof mountBlockNoteEditor>['hook']) {
  await waitFor(() => expect(hook.result.current.editor.document.length).toBeGreaterThan(0))
}

function editBlockNote(editor: ReturnType<typeof useBlockNote>['editor'], text: string) {
  act(() => {
    editor.replaceBlocks(editor.document, [{ type: 'paragraph', content: text } as never])
  })
}

describe('project switch editor hydration window', () => {
  it('persists edits typed into the still-visible leaving editor while the target hydrates', async () => {
    const path = '/old/a.ts'
    const { hook } = mountLeavingEditor(path, 'disk old')
    registerEditorContentFlusher(path, () => hook.result.current.flushPendingContent())
    unregisters.push(() => unregisterEditorContentFlusher(path))
    const view = await waitForView(hook)

    let resolveTargetRead: ((value: unknown) => void) | undefined
    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return new Promise((resolve) => {
          resolveTargetRead = resolve
        })
      }
      return Promise.resolve({ success: true, data: null })
    })

    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    const switching = coordinator.request({ kind: 'pick', projectId: 'new' })
    await waitFor(() => expect(resolveTargetRead).toBeDefined())

    // The user keeps typing during the target hydration window; the 300 ms
    // CodeMirror debounce has not reached the editor store yet.
    act(() => {
      view.dispatch({
        changes: { from: view.state.doc.length, insert: ' + typed during hydration' }
      })
    })
    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({
      content: 'disk old',
      isDirty: false
    })

    resolveTargetRead?.({ success: true, data: null })
    expect(await switching).toBe('committed')

    const oldWrites = (
      mockWriteDebounced.mock.calls as Array<[string, Record<string, unknown>]>
    ).filter(([key]) => key === 'workspace/old')
    expect(oldWrites.length).toBeGreaterThan(0)
    const [, persisted] = oldWrites.at(-1)!
    expect(persisted.openFiles).toEqual([
      expect.objectContaining({
        filePath: path,
        isDirty: true,
        draftContent: 'disk old + typed during hydration'
      })
    ])

    // And the target project did not inherit the leaving project's edit.
    const newWrites = (mockWriteDebounced.mock.calls as Array<[string, unknown]>)
      .filter(([key]) => key === 'workspace/new')
      .map(([, data]) => JSON.stringify(data))
    expect(newWrites.join('\n')).not.toContain('typed during hydration')
    expect(useEditorStore.getState().openFiles.size).toBe(0)
  })

  it('drops a late leaving debounce after the target swapped in, even for the same file path', async () => {
    const path = '/shared/file.ts'
    const { hook } = mountLeavingEditor(path, 'old disk')
    registerEditorContentFlusher(path, () => hook.result.current.flushPendingContent())
    unregisters.push(() => unregisterEditorContentFlusher(path))
    const view = await waitForView(hook)

    let resolveTargetRead: ((value: unknown) => void) | undefined
    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return new Promise((resolve) => {
          resolveTargetRead = resolve
        })
      }
      return Promise.resolve({ success: true, data: null })
    })
    mockReadFile.mockResolvedValue({
      success: true,
      data: { content: 'target disk', modifiedAt: 100 }
    })

    vi.useFakeTimers()
    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    const switching = coordinator.request({ kind: 'pick', projectId: 'new' })
    // Let leave() finish and the target hydration start while the user types
    // into the still-visible leaving editor.
    await vi.advanceTimersByTimeAsync(0)
    expect(resolveTargetRead).toBeDefined()
    act(() => {
      view.dispatch({
        changes: { from: view.state.doc.length, insert: ' + typed' }
      })
    })
    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({
      content: 'old disk',
      isDirty: false
    })
    resolveTargetRead?.({
      success: true,
      data: {
        openFiles: [persistedFile(path, 'target disk')],
        activeFilePath: path,
        expandedDirs: [],
        activeTabId: null
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(await switching).toBe('committed')

    // A debounce scheduled before the swap must not land on the target.
    await vi.advanceTimersByTimeAsync(500)

    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({
      content: 'target disk',
      isDirty: false
    })
    const newWrites = (
      mockWriteDebounced.mock.calls as Array<[string, Record<string, unknown>]>
    ).filter(([key]) => key === 'workspace/new')
    expect(newWrites).toEqual([])
  })

  it('ignores a stale leaving editor flush after the target committed', async () => {
    const path = '/shared/file.ts'
    const { hook } = mountLeavingEditor(path, 'old disk')
    registerEditorContentFlusher(path, () => hook.result.current.flushPendingContent())
    unregisters.push(() => unregisterEditorContentFlusher(path))
    await waitForView(hook)

    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return Promise.resolve({
          success: true,
          data: {
            openFiles: [persistedFile(path, 'target disk')],
            activeFilePath: path,
            expandedDirs: [],
            activeTabId: null
          }
        })
      }
      return Promise.resolve({ success: true, data: null })
    })
    mockReadFile.mockResolvedValue({
      success: true,
      data: { content: 'target disk', modifiedAt: 100 }
    })

    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    expect(await coordinator.request({ kind: 'pick', projectId: 'new' })).toBe('committed')

    // Simulate a late flush from the leaving editor while it is still
    // registered (before React unmounts it).
    act(() => {
      hook.result.current.flushPendingContent()
    })

    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({
      content: 'target disk',
      isDirty: false
    })
    expect(
      (mockWriteDebounced.mock.calls as Array<[string, unknown]>).filter(
        ([key]) => key === 'workspace/new'
      )
    ).toEqual([])
  })

  it('rejects a direct BlockNote flush and keeps the pending draft when conversion throws', async () => {
    const path = '/old/direct.md'
    const { hook } = mountBlockNoteEditor(path, 'disk old')
    await waitForBlockNote(hook)
    vi.spyOn(hook.result.current.editor, 'blocksToMarkdownLossy').mockImplementation(
      () => Promise.reject(new Error('conversion failed')) as unknown as string
    )

    editBlockNote(hook.result.current.editor, 'disk old + direct edit')
    expect(hasPendingEditorContent(path)).toBe(true)

    await expect(hook.result.current.flushPendingContent()).rejects.toThrow(/try switching again/i)
    expect(hasPendingEditorContent(path)).toBe(true)
    expect(useEditorStore.getState().openFiles.get(path)).toMatchObject({ content: 'disk old' })
  })

  it('keeps the leaving project and draft when BlockNote conversion rejects, then commits on retry', async () => {
    const path = '/old/doc.md'
    const { hook } = mountBlockNoteEditor(path, 'disk old')
    await waitForBlockNote(hook)
    const editor = hook.result.current.editor
    let resolveTargetRead: ((value: unknown) => void) | undefined
    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return new Promise((resolve) => {
          resolveTargetRead = resolve
        })
      }
      return Promise.resolve({ success: true, data: null })
    })

    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    const switching = coordinator.request({ kind: 'pick', projectId: 'new' })
    await waitFor(() => expect(resolveTargetRead).toBeDefined())

    let rejectConversion: ((error: unknown) => void) | undefined
    const conversion = vi.spyOn(editor, 'blocksToMarkdownLossy').mockImplementation(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectConversion = reject
        }) as unknown as string
    )
    editBlockNote(editor, 'disk old + typed during hydration')
    expect(hasPendingEditorContent(path)).toBe(true)

    resolveTargetRead?.({ success: true, data: null })
    await waitFor(() => expect(rejectConversion).toBeDefined())
    rejectConversion?.(new Error('blocknote conversion failed'))

    expect(await switching).toBe('failed')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('old')
    expect(useProjectStore.getState().activeProjectId).toBe('old')
    expect(useEditorStore.getState().openFiles.get(path)?.content).toContain('disk old')
    expect(hasPendingEditorContent(path)).toBe(true)
    expect(useProjectSwitchStatus.getState().failed?.message.toLowerCase()).toContain('try')
    expect(mockToastError).toHaveBeenCalledWith('Could not switch project. Try again.')
    expect(
      (mockWriteDebounced.mock.calls as Array<[string, unknown]>).filter(
        ([key]) => key === 'workspace/new'
      )
    ).toEqual([])

    // A later retry with a recovered conversion succeeds and persists the draft.
    mockRead.mockImplementation(() => Promise.resolve({ success: true, data: null }))
    conversion.mockImplementation(async () => 'disk old + typed during hydration')
    useProjectStore.getState().selectProject('new')
    const retried = await coordinator.request({ kind: 'pick', projectId: 'new' })
    expect(retried).toBe('committed')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('new')
    const oldWrites = (
      mockWriteDebounced.mock.calls as Array<[string, Record<string, unknown>]>
    ).filter(([key]) => key === 'workspace/old')
    expect(oldWrites.at(-1)?.[1].openFiles).toEqual([
      expect.objectContaining({
        filePath: path,
        isDirty: true,
        draftContent: 'disk old + typed during hydration'
      })
    ])
  })

  it('refuses the switch when BlockNote conversion never stabilizes after repeated edits', async () => {
    const path = '/old/racing.md'
    const { hook } = mountBlockNoteEditor(path, 'disk old')
    await waitForBlockNote(hook)
    const editor = hook.result.current.editor
    let resolveTargetRead: ((value: unknown) => void) | undefined
    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return new Promise((resolve) => {
          resolveTargetRead = resolve
        })
      }
      return Promise.resolve({ success: true, data: null })
    })

    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    const switching = coordinator.request({ kind: 'pick', projectId: 'new' })
    await waitFor(() => expect(resolveTargetRead).toBeDefined())

    const conversions: Array<{ resolve: (markdown: string) => void }> = []
    const conversion = vi.spyOn(editor, 'blocksToMarkdownLossy').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          conversions.push({ resolve })
        }) as unknown as string
    )
    editBlockNote(editor, 'racing edit 0')
    resolveTargetRead?.({ success: true, data: null })
    await waitFor(() => expect(conversions).toHaveLength(1))

    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) {
        await waitFor(() => expect(conversions).toHaveLength(attempt + 1))
      }
      editBlockNote(editor, `racing edit ${attempt + 1}`)
      conversions[attempt].resolve(`stale markdown ${attempt}`)
    }

    expect(await switching).toBe('failed')
    expect(conversion).toHaveBeenCalledTimes(5)
    expect(useWorkspaceStore.getState().activeProjectId).toBe('old')
    expect(useProjectStore.getState().activeProjectId).toBe('old')
    expect(useEditorStore.getState().openFiles.get(path)?.content).toContain('disk old')
    expect(hasPendingEditorContent(path)).toBe(true)
    expect(useProjectSwitchStatus.getState().failed?.message.toLowerCase()).toContain('again')
    expect(mockToastError).toHaveBeenCalledWith('Could not switch project. Try again.')
  })

  it('refuses the switch when another editor types while a slow BlockNote flush is pending', async () => {
    const aPath = '/old/a.md'
    const bPath = '/old/b.ts'
    const { hook: bHook } = mountLeavingEditor(bPath, 'b disk')
    registerEditorContentFlusher(bPath, () => bHook.result.current.flushPendingContent())
    unregisters.push(() => unregisterEditorContentFlusher(bPath))
    const bView = await waitForView(bHook)
    useEditorStore.setState((s) => {
      const openFiles = new Map(s.openFiles)
      openFiles.set(aPath, editorFile(aPath, 'a disk') as never)
      return { openFiles }
    })
    const { hook: aHook } = mountBlockNoteEditor(aPath, 'a disk', false)
    await waitForBlockNote(aHook)

    let resolveTargetRead: ((value: unknown) => void) | undefined
    mockRead.mockImplementation((key: string) => {
      if (key === 'workspace/new') {
        return new Promise((resolve) => {
          resolveTargetRead = resolve
        })
      }
      return Promise.resolve({ success: true, data: null })
    })

    const coordinator = createProjectSwitchCoordinator(createProjectSwitchDeps())
    const switching = coordinator.request({ kind: 'pick', projectId: 'new' })
    await waitFor(() => expect(resolveTargetRead).toBeDefined())

    let resolveConversion: ((markdown: string) => void) | undefined
    vi.spyOn(aHook.result.current.editor, 'blocksToMarkdownLossy').mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveConversion = resolve
        }) as unknown as string
    )
    editBlockNote(aHook.result.current.editor, 'a disk + typed during hydration')
    act(() => {
      bView.dispatch({
        changes: { from: bView.state.doc.length, insert: ' + first edit' }
      })
    })

    resolveTargetRead?.({ success: true, data: null })
    await waitFor(() => expect(resolveConversion).toBeDefined())

    // The B editor's flush already ran, then the user types again while the
    // slow BlockNote conversion for A is still awaiting.
    act(() => {
      bView.dispatch({
        changes: { from: bView.state.doc.length, insert: ' + typed while slow' }
      })
    })
    resolveConversion?.('a disk + typed during hydration')

    expect(await switching).toBe('failed')
    expect(useWorkspaceStore.getState().activeProjectId).toBe('old')
    expect(useProjectStore.getState().activeProjectId).toBe('old')
    expect(hasPendingEditorContent(bPath)).toBe(true)
    expect(useEditorStore.getState().openFiles.get(bPath)).toMatchObject({
      content: 'b disk + first edit'
    })
    expect(bView.state.doc.toString()).toBe('b disk + first edit + typed while slow')
    expect(useProjectSwitchStatus.getState().failed?.message.toLowerCase()).toContain('try')
    expect(mockToastError).toHaveBeenCalledWith('Could not switch project. Try again.')
  })
})
