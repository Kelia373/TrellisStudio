/**
 * Web-branch tests for tauri-filesystem-api.ts.
 *
 * The desktop path (`@tauri-apps/plugin-fs`) is covered by the sibling
 * `tauri-filesystem-api.test.ts` (which pins `isTauriContext()` to true).
 * This file pins it to FALSE and asserts the facade delegates the
 * server-backed methods (`createDirectory`, `createFile`, `writeFile`,
 * `readDirectory`, `readFile`, `getFileInfo`, `deletePath`, `renameFile`,
 * `copyFile`) to `webServerFilesystem` — i.e. the fetch client that hits
 * `/fs/*`. The filename-search stream methods route through the one-shot
 * `GET /search/file-names` request + in-module batch/done emitters (issue
 * #848); `watchDirectory` maps the path to a registered project and watches
 * it through the host `fs` watch (see the fs watch block); the content-search
 * stream methods route through the one-shot `POST /search/content` request +
 * in-module batch/done emitters (Item #274).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockFetch, mockIsTauriContext } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockIsTauriContext: vi.fn()
}))

vi.mock('../tauri-runtime', () => ({
  isTauriContext: mockIsTauriContext
}))

const { mockLogFrontendError } = vi.hoisted(() => ({ mockLogFrontendError: vi.fn() }))
vi.mock('../log-api', () => ({ logFrontendError: mockLogFrontendError }))

// Minimal project store: the facade only reads `getState().projects`.
// (The real store pulls the whole `lib/api` graph into this file's mocks.)
vi.mock('@/stores/project-store', () => {
  const state = { projects: [] as unknown[] }
  return {
    useProjectStore: {
      getState: () => state,
      setState: (next: { projects: unknown[] }) => {
        state.projects = next.projects
      }
    }
  }
})

// The Tauri plugin-fs is imported by the facade module even in web mode (the
// desktop branch is in the same file). Mock it so the module loads without a
// real Tauri runtime. These are never called in the web branch.
vi.mock('@tauri-apps/plugin-fs', () => ({
  open: vi.fn(),
  readDir: vi.fn(),
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
  mkdir: vi.fn(),
  remove: vi.fn(),
  rename: vi.fn(),
  copyFile: vi.fn(),
  stat: vi.fn(),
  watchImmediate: vi.fn()
}))

import { useProjectStore } from '@/stores/project-store'
import { _resetFilesystemStateForTesting, tauriFilesystemApi } from '../tauri-filesystem-api'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: () => Promise.resolve(body)
  } as unknown as Response
}

describe('tauriFilesystemApi (web branch)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetFilesystemStateForTesting()
    mockIsTauriContext.mockReturnValue(false)
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('createDirectory delegates to webServerFilesystem (/fs/mkdir) when !isTauriContext()', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }))

    const result = await tauriFilesystemApi.createDirectory('/web/proj')

    expect(result.success).toBe(true)
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/mkdir`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ path: '/web/proj' })
      })
    )
  })

  it('createFile delegates to webServerFilesystem (/fs/write) when !isTauriContext()', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }))

    const result = await tauriFilesystemApi.createFile('/web/proj/README.md', 'hi')

    expect(result.success).toBe(true)
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/write`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ path: '/web/proj/README.md', content: 'hi' })
      })
    )
  })

  it('readDirectory delegates to webServerFilesystem (/fs/ls) when !isTauriContext()', async () => {
    const entries = [
      { name: 'src', path: '/web/src', type: 'directory', extension: null, size: 0, modifiedAt: 1 }
    ]
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: entries }))

    const result = await tauriFilesystemApi.readDirectory('/web')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual(entries)
    }
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/ls?path=${encodeURIComponent('/web')}`,
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('readDirectory normalizes Windows backslash entry paths to forward slashes (web)', async () => {
    // fs_api.rs `ls` joins paths with PathBuf and returns to_string_lossy() —
    // backslash separators on a Windows server. The file-explorer store keys
    // expandedDirs/directoryContents by normalizePath (`\`→`/`) but
    // FileTreeNode reads by raw entry.path; without this normalization the
    // desktop tree can't expand subdirs at level 2+ on web.
    const entries = [
      {
        name: 'src',
        path: 'C:\\web\\src',
        type: 'directory',
        extension: null,
        size: 0,
        modifiedAt: 1
      },
      {
        name: 'a.txt',
        path: 'C:\\web\\a.txt',
        type: 'file',
        extension: 'txt',
        size: 4,
        modifiedAt: 2
      }
    ]
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: entries }))

    const result = await tauriFilesystemApi.readDirectory('C:\\web')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.map((e) => e.path)).toEqual(['C:/web/src', 'C:/web/a.txt'])
    }
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/ls?path=${encodeURIComponent('C:\\web')}`,
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('propagates a server-side failure body (e.g. MKDIR_ERROR) from the web client', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'permission denied', code: 'MKDIR_ERROR' })
    )

    const result = await tauriFilesystemApi.createDirectory('/bad')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('MKDIR_ERROR')
      expect(result.error).toBe('permission denied')
    }
  })

  it('maps a fetch throw to NETWORK_ERROR through the web branch', async () => {
    mockFetch.mockRejectedValueOnce(new Error('offline'))

    const result = await tauriFilesystemApi.createDirectory('/x')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('NETWORK_ERROR')
    }
  })

  it('getFileInfo delegates to webServerFilesystem (/fs/info) when !isTauriContext()', async () => {
    const fileInfo = {
      path: '/web/file.txt',
      size: 100,
      modifiedAt: 1234567890,
      type: 'file',
      isReadOnly: false,
      isBinary: false
    }
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: fileInfo }))

    const result = await tauriFilesystemApi.getFileInfo('/web/file.txt')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual(fileInfo)
    }
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/info?path=${encodeURIComponent('/web/file.txt')}`,
      expect.objectContaining({ method: 'GET' })
    )
  })

  it('getFileInfo returns directory metadata from /fs/info on web', async () => {
    const fileInfo = {
      path: '/web/dir',
      size: 0,
      modifiedAt: 1234567890,
      type: 'directory',
      isReadOnly: false,
      isBinary: false
    }
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data: fileInfo }))

    const result = await tauriFilesystemApi.getFileInfo('/web/dir')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.type).toBe('directory')
    }
  })

  it('getFileInfo preserves a structured NOT_FOUND code from /fs/info on web', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: false,
        error: 'The system cannot find the path specified. (os error 3)',
        code: 'NOT_FOUND'
      })
    )

    const result = await tauriFilesystemApi.getFileInfo('/web/missing')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('NOT_FOUND')
    }
  })

  it('getFileInfo classifies a legacy missing-path failure as NOT_FOUND on web', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: false,
        error: '系统找不到指定的路径。 (os error 3)',
        code: 'STAT_ERROR'
      })
    )

    const result = await tauriFilesystemApi.getFileInfo('/web/missing')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('NOT_FOUND')
    }
  })

  it('getFileInfo keeps Windows network-path error 53 retryable on web', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: false,
        error: 'The network path was not found. (os error 53)',
        code: 'STAT_ERROR'
      })
    )

    const result = await tauriFilesystemApi.getFileInfo('/web/network')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('STAT_ERROR')
    }
  })

  it('getFileInfo keeps a generic STAT_ERROR retryable on web', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'I/O failure', code: 'STAT_ERROR' })
    )

    const result = await tauriFilesystemApi.getFileInfo('/web/busy')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('STAT_ERROR')
    }
  })

  it('writeFile delegates to webServerFilesystem (/fs/write) when !isTauriContext()', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }))

    const result = await tauriFilesystemApi.writeFile('/web/existing.txt', 'new content')

    expect(result.success).toBe(true)
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/fs/write`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ path: '/web/existing.txt', content: 'new content' })
      })
    )
  })

  it('writeFile creates a new file via /fs/write on web', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true }))

    const result = await tauriFilesystemApi.writeFile('/web/new.txt', 'hello')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toBeUndefined()
    }
  })

  it('searchContent delegates to the one-shot POST /search/content on web', async () => {
    const data = {
      results: [
        { filePath: '/work/proj/src/a.ts', matches: [{ lineNumber: 2, lineText: 'needle' }] }
      ],
      truncated: false,
      scannedFiles: 4,
      failedFiles: 0
    }
    mockFetch.mockResolvedValueOnce(jsonResponse({ success: true, data }))

    const result = await tauriFilesystemApi.searchContent('/work/proj', '/work/proj/src', 'needle')

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual(data)
    }
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/search/content`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          scopeRoot: '/work/proj',
          rootPath: '/work/proj/src',
          query: 'needle'
        })
      })
    )
  })

  it('searchContent maps a backend failure to SEARCH_ERROR on web', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'rg spawn failed', code: 'SEARCH_ERROR' })
    )

    const result = await tauriFilesystemApi.searchContent('/scope', '/root', 'query')

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe('SEARCH_ERROR')
      expect(result.error).toContain('rg spawn failed')
    }
  })

  it('searchContentStreamStart emits content batch + done through the web callback channel', async () => {
    const events: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchContentBatch((event) => {
      events.push({ kind: 'batch', ...event })
    })
    const unsubDone = tauriFilesystemApi.onSearchContentDone((event) => {
      events.push({ kind: 'done', ...event })
    })
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          results: [
            { filePath: '/work/proj/a.ts', matches: [{ lineNumber: 1, lineText: 'hello' }] }
          ],
          truncated: true,
          scannedFiles: 7,
          failedFiles: 1
        }
      })
    )

    const result = await tauriFilesystemApi.searchContentStreamStart(
      'content-1',
      '/work/proj',
      '/work/proj',
      'hello'
    )

    expect(result.success).toBe(true)
    await vi.waitFor(() => {
      expect(events).toHaveLength(2)
    })
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/search/content`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ scopeRoot: '/work/proj', rootPath: '/work/proj', query: 'hello' })
      })
    )
    expect(events[0]).toMatchObject({
      kind: 'batch',
      searchId: 'content-1',
      truncated: true,
      results: [{ filePath: '/work/proj/a.ts', matches: [{ lineNumber: 1, lineText: 'hello' }] }]
    })
    expect(events[1]).toMatchObject({
      kind: 'done',
      searchId: 'content-1',
      truncated: true,
      scannedFiles: 7,
      failedFiles: 1
    })
    expect(events[1].code).toBeUndefined()
    unsubBatch()
    unsubDone()
  })

  it('runs concurrent filename and content searches and delivers both results on web', async () => {
    const filenameEvents: Array<Record<string, unknown>> = []
    const contentEvents: Array<Record<string, unknown>> = []
    const unsubFileBatch = tauriFilesystemApi.onSearchFileNamesBatch((event) => {
      filenameEvents.push({ kind: 'batch', ...event })
    })
    const unsubFileDone = tauriFilesystemApi.onSearchFileNamesDone((event) => {
      filenameEvents.push({ kind: 'done', ...event })
    })
    const unsubContentBatch = tauriFilesystemApi.onSearchContentBatch((event) => {
      contentEvents.push({ kind: 'batch', ...event })
    })
    const unsubContentDone = tauriFilesystemApi.onSearchContentDone((event) => {
      contentEvents.push({ kind: 'done', ...event })
    })
    mockFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('/search/file-names')) {
        return jsonResponse({
          success: true,
          data: { files: [{ path: 'src/alpha.ts', ignored: false }], truncated: false }
        })
      }
      if (String(url).includes('/search/content')) {
        return jsonResponse({
          success: true,
          data: {
            results: [
              {
                filePath: '/work/proj/src/alpha.ts',
                matches: [{ lineNumber: 3, lineText: 'alpha' }]
              }
            ],
            truncated: false,
            scannedFiles: 1,
            failedFiles: 0
          }
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    const [contentStart, fileNameStart] = await Promise.all([
      tauriFilesystemApi.searchContentStreamStart('search-9', '/work/proj', '/work/proj', 'alpha'),
      tauriFilesystemApi.searchFileNamesStreamStart('search-9', '/work/proj', '/work/proj', 'alpha')
    ])

    expect(contentStart.success).toBe(true)
    expect(fileNameStart.success).toBe(true)
    await vi.waitFor(() => {
      expect(filenameEvents).toHaveLength(2)
      expect(contentEvents).toHaveLength(2)
    })
    expect(filenameEvents[0]).toMatchObject({
      kind: 'batch',
      searchId: 'search-9',
      files: [{ path: 'src/alpha.ts', ignored: false }]
    })
    expect(contentEvents[0]).toMatchObject({
      kind: 'batch',
      searchId: 'search-9',
      results: [
        { filePath: '/work/proj/src/alpha.ts', matches: [{ lineNumber: 3, lineText: 'alpha' }] }
      ]
    })
    expect(contentEvents[1]).toMatchObject({
      kind: 'done',
      searchId: 'search-9',
      truncated: false,
      scannedFiles: 1,
      failedFiles: 0
    })
    unsubFileBatch()
    unsubFileDone()
    unsubContentBatch()
    unsubContentDone()
  })

  it('drops a late response from a superseded web content query (rapid query change)', async () => {
    const batchEvents: Array<Record<string, unknown>> = []
    const doneEvents: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchContentBatch((event) => {
      batchEvents.push(event as unknown as Record<string, unknown>)
    })
    const unsubDone = tauriFilesystemApi.onSearchContentDone((event) => {
      doneEvents.push(event as unknown as Record<string, unknown>)
    })
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string }
      if (String(url).includes('/search/content') && body.query === 'old') return first.promise
      if (String(url).includes('/search/content') && body.query === 'new') return second.promise
      throw new Error(`unexpected fetch ${url}`)
    })

    await tauriFilesystemApi.searchContentStreamStart(
      'search-old',
      '/work/proj',
      '/work/proj',
      'old'
    )
    await tauriFilesystemApi.searchContentStreamStart(
      'search-new',
      '/work/proj',
      '/work/proj',
      'new'
    )

    // The newer query resolves first, then the stale older response lands.
    second.resolve(
      jsonResponse({
        success: true,
        data: {
          results: [
            { filePath: '/work/proj/new.ts', matches: [{ lineNumber: 1, lineText: 'new' }] }
          ],
          truncated: false,
          scannedFiles: 2,
          failedFiles: 0
        }
      })
    )
    await vi.waitFor(() => {
      expect(doneEvents).toHaveLength(1)
    })
    first.resolve(
      jsonResponse({
        success: true,
        data: {
          results: [
            { filePath: '/work/proj/old.ts', matches: [{ lineNumber: 1, lineText: 'old' }] }
          ],
          truncated: false,
          scannedFiles: 1,
          failedFiles: 0
        }
      })
    )
    await Promise.resolve()
    await Promise.resolve()

    expect(batchEvents).toHaveLength(1)
    expect(doneEvents).toHaveLength(1)
    expect(batchEvents[0].searchId).toBe('search-new')
    expect(batchEvents[0].results).toEqual([
      { filePath: '/work/proj/new.ts', matches: [{ lineNumber: 1, lineText: 'new' }] }
    ])
    expect(doneEvents[0].searchId).toBe('search-new')
    expect(doneEvents[0].scannedFiles).toBe(2)
    unsubBatch()
    unsubDone()
  })

  it('drops the late response of a cancelled web content search', async () => {
    const batchEvents: Array<Record<string, unknown>> = []
    const doneEvents: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchContentBatch((event) => {
      batchEvents.push(event as unknown as Record<string, unknown>)
    })
    const unsubDone = tauriFilesystemApi.onSearchContentDone((event) => {
      doneEvents.push(event as unknown as Record<string, unknown>)
    })
    const deferred = Promise.withResolvers<Response>()
    mockFetch.mockReturnValueOnce(deferred.promise)

    const started = await tauriFilesystemApi.searchContentStreamStart(
      'search-cancel',
      '/work/proj',
      '/work/proj',
      'stale'
    )
    expect(started.success).toBe(true)
    const cancelled = await tauriFilesystemApi.searchContentStreamCancel('search-cancel')
    expect(cancelled.success).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    deferred.resolve(
      jsonResponse({
        success: true,
        data: {
          results: [
            {
              filePath: '/work/proj/stale.ts',
              matches: [{ lineNumber: 1, lineText: 'stale' }]
            }
          ],
          truncated: false,
          scannedFiles: 1,
          failedFiles: 0
        }
      })
    )
    await Promise.resolve()
    await Promise.resolve()

    expect(batchEvents).toEqual([])
    expect(doneEvents).toEqual([])
    unsubBatch()
    unsubDone()
  })

  it('drops an old in-flight response when the same search id restarts after cancel', async () => {
    const batchEvents: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchContentBatch((event) => {
      batchEvents.push(event as unknown as Record<string, unknown>)
    })
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    mockFetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    await tauriFilesystemApi.searchContentStreamStart(
      'search-same',
      '/work/proj',
      '/work/proj',
      'old'
    )
    await tauriFilesystemApi.searchContentStreamCancel('search-same')
    await tauriFilesystemApi.searchContentStreamStart(
      'search-same',
      '/work/proj',
      '/work/proj',
      'new'
    )

    second.resolve(
      jsonResponse({
        success: true,
        data: {
          results: [
            { filePath: '/work/proj/new.ts', matches: [{ lineNumber: 1, lineText: 'new' }] }
          ],
          truncated: false,
          scannedFiles: 1,
          failedFiles: 0
        }
      })
    )
    await vi.waitFor(() => {
      expect(batchEvents).toHaveLength(1)
    })
    first.resolve(
      jsonResponse({
        success: true,
        data: {
          results: [
            { filePath: '/work/proj/old.ts', matches: [{ lineNumber: 1, lineText: 'old' }] }
          ],
          truncated: false,
          scannedFiles: 1,
          failedFiles: 0
        }
      })
    )
    await Promise.resolve()
    await Promise.resolve()

    expect(batchEvents).toHaveLength(1)
    expect(batchEvents[0].results).toEqual([
      { filePath: '/work/proj/new.ts', matches: [{ lineNumber: 1, lineText: 'new' }] }
    ])
    unsubBatch()
  })

  it('content search backend failure leaves the independent filename search result intact', async () => {
    const filenameEvents: Array<Record<string, unknown>> = []
    const contentDoneEvents: Array<Record<string, unknown>> = []
    const unsubFileBatch = tauriFilesystemApi.onSearchFileNamesBatch((event) => {
      filenameEvents.push({ kind: 'batch', ...event })
    })
    const unsubFileDone = tauriFilesystemApi.onSearchFileNamesDone((event) => {
      filenameEvents.push({ kind: 'done', ...event })
    })
    const unsubContentDone = tauriFilesystemApi.onSearchContentDone((event) => {
      contentDoneEvents.push(event as unknown as Record<string, unknown>)
    })
    const content = Promise.withResolvers<Response>()
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('/search/file-names')) {
        return Promise.resolve(
          jsonResponse({
            success: true,
            data: { files: [{ path: 'src/keep.ts', ignored: false }], truncated: false }
          })
        )
      }
      if (String(url).includes('/search/content')) return content.promise
      throw new Error(`unexpected fetch ${url}`)
    })

    const [contentStart, fileNameStart] = await Promise.all([
      tauriFilesystemApi.searchContentStreamStart('search-err', '/work/proj', '/work/proj', 'keep'),
      tauriFilesystemApi.searchFileNamesStreamStart(
        'search-err',
        '/work/proj',
        '/work/proj',
        'keep'
      )
    ])
    expect(contentStart.success).toBe(true)
    expect(fileNameStart.success).toBe(true)
    await vi.waitFor(() => {
      expect(filenameEvents).toHaveLength(2)
    })
    // Content backend reports an application error after filename results landed.
    content.resolve(
      jsonResponse({ success: false, error: 'rg spawn failed', code: 'SEARCH_ERROR' })
    )
    await vi.waitFor(() => {
      expect(contentDoneEvents).toHaveLength(1)
    })

    expect(contentDoneEvents[0]).toMatchObject({
      searchId: 'search-err',
      code: 'SEARCH_ERROR',
      error: 'rg spawn failed'
    })
    // Filename batches and done are untouched by the content failure.
    expect(filenameEvents[0]).toMatchObject({
      kind: 'batch',
      searchId: 'search-err',
      files: [{ path: 'src/keep.ts', ignored: false }]
    })
    expect(filenameEvents[1]).toMatchObject({
      kind: 'done',
      searchId: 'search-err',
      totalFiles: 1
    })
    expect((filenameEvents[1] as { error?: string }).error).toBeUndefined()
    unsubFileBatch()
    unsubFileDone()
    unsubContentDone()
  })

  // Issue #848: filename search now routes through `GET /search/file-names`
  // on web (single batch + done through the in-module emitter) instead of
  // returning WEB_UNSUPPORTED.
  it('searchFileNamesStreamStart runs the one-shot HTTP search and emits batch + done (web)', async () => {
    const events: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchFileNamesBatch((event) => {
      events.push({ kind: 'batch', ...event })
    })
    const unsubDone = tauriFilesystemApi.onSearchFileNamesDone((event) => {
      events.push({ kind: 'done', ...event })
    })
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          files: [
            { path: 'src/alpha.ts', ignored: false },
            { path: 'node_modules/beta.js', ignored: true }
          ],
          truncated: true
        }
      })
    )

    const result = await tauriFilesystemApi.searchFileNamesStreamStart(
      'web-search-1',
      '/work/proj',
      '/work/proj',
      'query',
      true
    )

    expect(result.success).toBe(true)
    await vi.waitFor(() => {
      expect(events).toHaveLength(2)
    })
    expect(mockFetch).toHaveBeenCalledWith(
      `${window.location.origin}/search/file-names?root=${encodeURIComponent(
        '/work/proj'
      )}&query=query&includeIgnored=true`,
      expect.objectContaining({ method: 'GET' })
    )
    const batch = events[0]
    expect(batch.kind).toBe('batch')
    expect(batch.searchId).toBe('web-search-1')
    expect(batch.files).toEqual([
      { path: 'src/alpha.ts', ignored: false },
      { path: 'node_modules/beta.js', ignored: true }
    ])
    expect(batch.truncated).toBe(true)
    const done = events[1]
    expect(done.kind).toBe('done')
    expect(done.searchId).toBe('web-search-1')
    expect(done.truncated).toBe(true)
    expect(done.totalFiles).toBe(2)
    expect(done.code).toBeUndefined()
    unsubBatch()
    unsubDone()
  })

  it('searchFileNamesStreamStart passes kind:dir hits through the web batch unchanged', async () => {
    const batches: Array<{ files: unknown[] }> = []
    const unsubBatch = tauriFilesystemApi.onSearchFileNamesBatch((event) => {
      batches.push(event)
    })
    const files = [
      { path: 'src/components.ts', ignored: false },
      { path: 'src/renderer/components', ignored: false, kind: 'dir' },
      { path: 'node_modules/components', ignored: true, kind: 'dir' }
    ]
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ success: true, data: { files, truncated: false } })
    )

    await tauriFilesystemApi.searchFileNamesStreamStart(
      'web-search-dir',
      '/work/proj',
      '/work/proj',
      'components',
      true
    )

    await vi.waitFor(() => {
      expect(batches).toHaveLength(1)
    })
    expect(batches[0].files).toEqual(files)
    unsubBatch()
  })

  it('searchFileNamesStreamStart surfaces a transport failure as a done error event (web)', async () => {
    const doneEvents: Array<Record<string, unknown>> = []
    const unsubDone = tauriFilesystemApi.onSearchFileNamesDone((event) => {
      doneEvents.push(event as unknown as Record<string, unknown>)
    })
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ success: false, error: 'boom', code: 'SEARCH_ERROR' })
    )

    const result = await tauriFilesystemApi.searchFileNamesStreamStart(
      'web-search-2',
      '/work/proj',
      '/work/proj',
      'query'
    )

    expect(result.success).toBe(true)
    await vi.waitFor(() => {
      expect(doneEvents).toHaveLength(1)
    })
    expect(doneEvents[0].searchId).toBe('web-search-2')
    expect(doneEvents[0].code).toBe('NETWORK_ERROR')
    expect(doneEvents[0].error).toBe('boom')
    unsubDone()
  })

  it('searchFileNamesStreamCancel marks the web search cancelled (late batch dropped)', async () => {
    const batchEvents: Array<Record<string, unknown>> = []
    const unsubBatch = tauriFilesystemApi.onSearchFileNamesBatch((event) => {
      batchEvents.push(event as unknown as Record<string, unknown>)
    })

    const cancel = await tauriFilesystemApi.searchFileNamesStreamCancel('web-search-3')
    expect(cancel.success).toBe(true)

    // A start with the same id clears the cancellation (mirrors the desktop
    // stream, where a new start supersedes any prior cancel of that id).
    mockFetch.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: { files: [{ path: 'a.ts', ignored: false }], truncated: false }
      })
    )
    await tauriFilesystemApi.searchFileNamesStreamStart(
      'web-search-3',
      '/work/proj',
      '/work/proj',
      'q'
    )
    await vi.waitFor(() => {
      expect(batchEvents).toHaveLength(1)
    })
    expect(batchEvents[0].searchId).toBe('web-search-3')
    unsubBatch()
  })
})

// ---------------------------------------------------------------------------
// #856: web FS-change watch — the host's `fs` watch deltas dispatch through the
// shared onFileChanged/onFileCreated/onFileDeleted chain so the explorer tree
// refreshes (debounced, by useFileWatcher) exactly as it does on desktop.
// ---------------------------------------------------------------------------

interface FsHandlers {
  onState: (state: unknown) => void
  onDelta?: (delta: unknown) => void
  onRefused?: (error: unknown) => void
}

describe('tauriFilesystemApi fs watch (web)', () => {
  // The facade subscribes through the transport's watch client; mock it to capture.
  const { mockAcpTransport, subscriptions } = vi.hoisted(() => {
    const subscriptions: Array<{
      watch: string
      scope: string
      handlers: FsHandlers
      released: boolean
    }> = []
    const transport = {
      watches: {
        subscribe: vi.fn((watch: string, handlers: FsHandlers, scope = '') => {
          const entry = { watch, scope, handlers, released: false }
          subscriptions.push(entry)
          return () => {
            entry.released = true
          }
        })
      }
    }
    return { mockAcpTransport: transport, subscriptions }
  })

  vi.mock('../acp-transport', () => ({
    getAcpTransport: () => mockAcpTransport
  }))

  const live = (projectId: string) =>
    subscriptions.filter((entry) => entry.scope === projectId && !entry.released)
  const handlersOf = (projectId: string): FsHandlers => {
    const entry = subscriptions.filter((candidate) => candidate.scope === projectId).at(-1)
    if (!entry) throw new Error(`no fs watch for ${projectId}`)
    return entry.handlers
  }

  beforeEach(() => {
    vi.clearAllMocks()
    subscriptions.length = 0
    _resetFilesystemStateForTesting()
    mockIsTauriContext.mockReturnValue(false)
    useProjectStore.setState({
      projects: [
        { id: 'proj-1', name: 'P1', color: 'blue', path: '/web/proj' },
        { id: 'proj-nested', name: 'Nested', color: 'green', path: '/web/proj/nested' },
        { id: 'proj-gone', name: 'Gone', color: 'red', path: '/web/gone', isArchived: true }
      ]
    })
  })

  it('watchDirectory watches the containing project once (refcounted per project)', async () => {
    const first = await tauriFilesystemApi.watchDirectory('/web/proj')
    const second = await tauriFilesystemApi.watchDirectory('/web/proj/src/')

    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    // Two directories of one project share ONE host watch.
    expect(mockAcpTransport.watches.subscribe).toHaveBeenCalledTimes(1)
    expect(mockAcpTransport.watches.subscribe).toHaveBeenCalledWith(
      'fs',
      expect.any(Object),
      'proj-1'
    )
    expect(mockFetch).not.toHaveBeenCalled()

    await tauriFilesystemApi.unwatchDirectory('/web/proj')
    expect(live('proj-1')).toHaveLength(1)
    await tauriFilesystemApi.unwatchDirectory('/web/proj/src')
    expect(live('proj-1')).toHaveLength(0)
  })

  it('maps a nested path to the most specific project and ignores archived/unregistered paths', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj/nested/deep')
    expect(live('proj-nested')).toHaveLength(1)

    mockAcpTransport.watches.subscribe.mockClear()
    for (const dir of ['/web/gone', '/elsewhere']) {
      const result = await tauriFilesystemApi.watchDirectory(dir)
      // No registered project contains it: nothing to watch, not an error.
      expect(result.success).toBe(true)
    }
    expect(mockAcpTransport.watches.subscribe).not.toHaveBeenCalled()
  })

  it('maps nested directories of a project rooted at / (or a drive root)', async () => {
    useProjectStore.setState({
      projects: [
        { id: 'root-proj', name: 'Root', color: 'blue', path: '/' },
        { id: 'drive-proj', name: 'Drive', color: 'green', path: 'C:\\' }
      ]
    })

    await tauriFilesystemApi.watchDirectory('/home/user/src')
    expect(live('root-proj')).toHaveLength(1)
    await tauriFilesystemApi.watchDirectory('C:\\work\\app')
    expect(live('drive-proj')).toHaveLength(1)
  })

  it('dispatches the paths of a delta through the change callbacks', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj')
    const received: Array<{ type: string; path: string }> = []
    const unsubscribe = tauriFilesystemApi.onFileChanged((event) => {
      received.push({ type: event.type, path: event.path })
    })
    handlersOf('proj-1').onState({ root: '/web/proj' })

    handlersOf('proj-1').onDelta?.({
      root: '/web/proj',
      paths: ['/web/proj/src/new.ts', '/web/proj/README.md']
    })

    expect(received).toEqual([
      { type: 'change', path: '/web/proj/src/new.ts' },
      { type: 'change', path: '/web/proj/README.md' }
    ])
    unsubscribe()
  })

  it('does not dispatch a delta that arrives after the last unwatch', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj')
    const received: string[] = []
    const unsubscribe = tauriFilesystemApi.onFileChanged((event) => {
      received.push(event.path)
    })
    const handlers = handlersOf('proj-1')

    await tauriFilesystemApi.unwatchDirectory('/web/proj')
    handlers.onDelta?.({ root: '/web/proj', paths: ['/web/proj/late.ts'] })

    expect(received).toEqual([])
    unsubscribe()
  })

  it('filters paths outside the delta root', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj')
    const received: string[] = []
    const unsubscribe = tauriFilesystemApi.onFileChanged((event) => {
      received.push(event.path)
    })

    handlersOf('proj-1').onDelta?.({
      root: '/web/proj',
      paths: ['/other/proj/file.ts', '/web/proj/src/a.ts']
    })

    // Only the in-root path dispatched (the tree refreshes the project's
    // own directories; foreign paths are not its concern).
    expect(received).toEqual(['/web/proj/src/a.ts'])
    unsubscribe()
  })

  it('normalizes a backslash root before the prefix check (Windows, CodeRabbit)', async () => {
    useProjectStore.setState({
      projects: [{ id: 'win', name: 'Win', color: 'blue', path: 'C:\\proj\\app' }]
    })
    await tauriFilesystemApi.watchDirectory('C:\\proj\\app')
    const received: string[] = []
    const unsubscribe = tauriFilesystemApi.onFileChanged((event) => {
      received.push(event.path)
    })

    handlersOf('win').onDelta?.({
      root: 'C:\\proj\\app',
      paths: ['C:/proj/app/src/main.rs']
    })

    expect(received).toEqual(['C:/proj/app/src/main.rs'])
    unsubscribe()
  })

  it('ignores malformed deltas (no crash, no dispatch)', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj')
    const received: string[] = []
    const unsubscribe = tauriFilesystemApi.onFileDeleted((event) => {
      received.push(event.path)
    })

    handlersOf('proj-1').onDelta?.({ root: '/web/proj' })
    handlersOf('proj-1').onDelta?.(null)
    handlersOf('proj-1').onDelta?.({ root: '/web/proj', paths: 'not-an-array' })

    expect(received).toEqual([])
    unsubscribe()
  })

  it('refreshes every watched directory when a later state replaces the stream', async () => {
    await tauriFilesystemApi.watchDirectory('/web/proj')
    await tauriFilesystemApi.watchDirectory('/web/proj/src')
    const received: string[] = []
    const unsubscribe = tauriFilesystemApi.onFileChanged((event) => {
      received.push(event.path)
    })

    // The first state only confirms the watch.
    handlersOf('proj-1').onState({ root: '/web/proj' })
    expect(received).toEqual([])

    // A second one (reconnect, lost delta, host restart): changes may be missed.
    handlersOf('proj-1').onState({ root: '/web/proj' })
    expect(received.sort()).toEqual(['/web/proj/.', '/web/proj/src/.'])
    unsubscribe()
  })

  it('re-arms a still-wanted directory with backoff after the host ended its watch', async () => {
    vi.useFakeTimers()
    try {
      await tauriFilesystemApi.watchDirectory('/web/proj')
      await tauriFilesystemApi.watchDirectory('/web/proj/src')
      handlersOf('proj-1').onState({ root: '/web/proj' })
      expect(subscriptions).toHaveLength(1)

      handlersOf('proj-1').onDelta?.({ ended: true, reason: 'project_unavailable' })
      expect(live('proj-1')).toHaveLength(0)
      await tauriFilesystemApi.unwatchDirectory('/web/proj/src') // no longer wanted
      await vi.advanceTimersByTimeAsync(2_000)
      expect(subscriptions).toHaveLength(2)
      expect(live('proj-1')).toHaveLength(1)

      // Re-armed and confirmed: nothing further is scheduled.
      handlersOf('proj-1').onState({ root: '/web/proj' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(subscriptions).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a refused watch with growing delays and gives up after three tries', async () => {
    vi.useFakeTimers()
    try {
      await tauriFilesystemApi.watchDirectory('/web/proj')
      const refuse = (): void => handlersOf('proj-1').onRefused?.({ code: 'not_found' })

      refuse()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(subscriptions).toHaveLength(2)
      refuse()
      await vi.advanceTimersByTimeAsync(9_000)
      expect(subscriptions).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(subscriptions).toHaveLength(3)
      refuse()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(subscriptions).toHaveLength(4)
      refuse()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(subscriptions).toHaveLength(4)
      expect(mockLogFrontendError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          source: expect.stringContaining('startProjectFsWatch')
        })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('watching another directory before the re-arm keeps the lost directories claimed', async () => {
    vi.useFakeTimers()
    try {
      await tauriFilesystemApi.watchDirectory('/web/proj')
      await tauriFilesystemApi.watchDirectory('/web/proj/src')
      handlersOf('proj-1').onDelta?.({ ended: true, reason: 'project_unavailable' })
      expect(subscriptions).toHaveLength(1)

      // A new directory of the same project is watched before the retry fires.
      await tauriFilesystemApi.watchDirectory('/web/proj/lib')
      expect(subscriptions).toHaveLength(2)

      // Unwatching it must NOT release the project: the two lost directories
      // are still mounted and were adopted into the active bookkeeping.
      await tauriFilesystemApi.unwatchDirectory('/web/proj/lib')
      expect(live('proj-1')).toHaveLength(1)

      // No retry is left to fire, and releasing the rest drops the watch.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(subscriptions).toHaveLength(2)
      await tauriFilesystemApi.unwatchDirectory('/web/proj')
      await tauriFilesystemApi.unwatchDirectory('/web/proj/src')
      expect(live('proj-1')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not watch on Tauri (desktop uses the native watcher)', async () => {
    mockIsTauriContext.mockReturnValue(true)

    await tauriFilesystemApi.watchDirectory('/web/proj')

    expect(mockAcpTransport.watches.subscribe).not.toHaveBeenCalled()
  })
})
