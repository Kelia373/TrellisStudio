import type {
  DirectoryEntry,
  FileChangeCallback,
  FileChangeEvent,
  FileInfo,
  FilesystemApi,
  FsScopeGrantSummary,
  FsWriteExpected,
  HashedFileContent,
  IpcResult,
  SearchFileHit
} from '@shared/types/ipc.types'
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  copyFile,
  mkdir,
  open,
  readDir,
  remove,
  rename,
  stat,
  type WatchEvent,
  watchImmediate,
  writeTextFile
} from '@tauri-apps/plugin-fs'
import { currentDirectoryWatchOwner } from './desktop-watch-owner'
import { sortDirectoryEntries } from './filesystem-sort'
import {
  _resetWatchEventStateForTesting,
  activeCallbacks,
  dispatchTypedEvent,
  globalCallbacks,
  registerTypedCallback,
  toFileWatchEventType,
  unregisterTypedCallback
} from './filesystem-watch-events'
import { invokeIpc } from './ipc/tauri'
import { cleanupTauriListener, isTauriContext } from './tauri-runtime'
import {
  _resetWebContentSearchForTesting,
  cancelWebContentSearch,
  runWebContentSearch,
  webContentBatchCallbacks,
  webContentDoneCallbacks
} from './web-content-search'
import {
  _resetWebFileNameSearchForTesting,
  cancelledWebFileNameSearches,
  runWebFileNameSearch,
  webFileNameBatchCallbacks,
  webFileNameDoneCallbacks
} from './web-filename-search'
import { _resetWebFsWatchForTesting, unwatchWebDirectory, watchWebDirectory } from './web-fs-watch'
import { webServerFilesystem, webServerSearch } from './web-server-api'

// Names that are commonly git-ignored. Entries matching these are still shown in
// the file tree but rendered dimmed (and skipped during recursive walks for perf).
const ALWAYS_IGNORE = [
  'node_modules',
  '.git',
  '.next',
  '.cache',
  '.turbo',
  'dist',
  'build',
  '.output',
  '.nuxt',
  '.svelte-kit',
  '__pycache__',
  '.pytest_cache',
  'venv',
  '.env',
  'coverage',
  '.nyc_output'
]

const _SEARCH_MAX_FILES_WITH_MATCHES = 100
const _SEARCH_MAX_MATCHES_PER_FILE = 30

// Only an explicit "does not exist" makes a path missing. Network/unreachable
// errors (Windows 53/67, whose English text also says "not found"), permission
// errors and other transient stat failures stay retryable instead of silently
// moving the caller to another directory.
const STAT_NETWORK_RE =
  /\bos error (?:53|67|1231)\b|error_bad_netpath|error_bad_net_name|error_netname_deleted|network path was not found|network name cannot be found|network path.*not available|找不到网络路径|网络名.*找不到|网络路径.*找不到/i
const STAT_MISSING_RE =
  /no such file or directory|cannot find the (?:file|path)(?: specified)?|the system cannot find the (?:file|path) specified|系统找不到指定的(?:文件|路径)|系統找不到指定的(?:檔案|路徑)|\benoent\b|\bos error (?:2|3)\b/i
const STAT_FORBIDDEN_RE =
  /permission denied|access is denied|operation not permitted|forbidden path|not allowed|not permitted|\bos error (?:5|13)\b|\beacces\b|\beperm\b|拒绝访问|访问被拒绝|存取被拒|拒絕存取|权限不足|權限不足/i

type StatErrorCode = 'NOT_FOUND' | 'FORBIDDEN' | 'STAT_ERROR'

function classifyOsErrorCode(code: number): StatErrorCode | null {
  switch (code) {
    case 53:
    case 67:
    case 1231:
      return 'STAT_ERROR'
    case 2:
    case 3:
      return 'NOT_FOUND'
    case 5:
    case 13:
      return 'FORBIDDEN'
    default:
      return null
  }
}

/** Prefer a structured OS / backend error code over localized message text. */
function structuredStatErrorCode(error: unknown): StatErrorCode | null {
  if (!error || typeof error !== 'object') return null
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : ''
  if (code === 'ENOENT' || code === 'ERROR_FILE_NOT_FOUND' || code === 'ERROR_PATH_NOT_FOUND') {
    return 'NOT_FOUND'
  }
  if (code === 'EACCES' || code === 'EPERM') return 'FORBIDDEN'
  if (
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETDOWN' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ERROR_BAD_NETPATH' ||
    code === 'ERROR_BAD_NET_NAME' ||
    code === 'ERROR_NETNAME_DELETED'
  ) {
    return 'STAT_ERROR'
  }
  if (code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'STAT_ERROR') return code
  for (const key of ['rawOsError', 'osError', 'errno']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isInteger(value)) {
      const classified = classifyOsErrorCode(value)
      if (classified) return classified
    }
  }
  if (error instanceof Error && error.cause) return structuredStatErrorCode(error.cause)
  return null
}

function statErrorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause ? ` ${statErrorText(error.cause)}` : ''
    return `${error.name}: ${error.message}${cause}`
  }
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error ?? '')
}

/** Classify a stat failure into a stable IPC code. */
export function classifyStatError(error: unknown): StatErrorCode {
  const structured = structuredStatErrorCode(error)
  if (structured) return structured
  const text = statErrorText(error)
  if (STAT_NETWORK_RE.test(text)) return 'STAT_ERROR'
  if (STAT_MISSING_RE.test(text)) return 'NOT_FOUND'
  if (STAT_FORBIDDEN_RE.test(text)) return 'FORBIDDEN'
  return 'STAT_ERROR'
}

async function searchWithRipgrep(
  scopeRoot: string,
  rootPath: string,
  query: string
): Promise<{
  results: Array<{ filePath: string; matches: Array<{ lineNumber: number; lineText: string }> }>
  truncated: boolean
  scannedFiles: number
  failedFiles: number
} | null> {
  try {
    const response = await invoke<{
      success: boolean
      data?: {
        results: Array<{
          filePath: string
          matches: Array<{ lineNumber: number; lineText: string }>
        }>
        truncated: boolean
        scannedFiles: number
        failedFiles: number
      }
    }>('search_content', {
      request: {
        scopeRoot,
        rootPath,
        query
      }
    })

    if (!response?.success || !response.data) {
      return null
    }

    return response.data
  } catch {
    return null
  }
}

interface ActiveDesktopWatch {
  token: number
  unlisten: () => void
}

interface PendingDesktopWatch {
  token: number
  cancelled: boolean
  promise: Promise<IpcResult<void>>
}

const activeWatchers = new Map<string, ActiveDesktopWatch>()
const pendingWatchers = new Map<string, PendingDesktopWatch>()
const watchOwners = new Map<string, Set<string>>()
const DEFAULT_DESKTOP_WATCH_OWNER = 'default'
let watchTokenSeq = 0

function watchOwnersFor(normalizedDirPath: string): Set<string> {
  let owners = watchOwners.get(normalizedDirPath)
  if (!owners) {
    owners = new Set<string>()
    watchOwners.set(normalizedDirPath, owners)
  }
  return owners
}

function acquireDesktopDirectoryWatch(dirPath: string, owner: string): Promise<IpcResult<void>> {
  const normalizedDirPath = dirPath.replace(/\\/g, '/')
  const existingOwners = watchOwners.get(normalizedDirPath)
  if (existingOwners?.has(owner)) {
    const pending = pendingWatchers.get(normalizedDirPath)
    if (pending) return pending.promise
    if (activeWatchers.has(normalizedDirPath)) {
      return Promise.resolve({ success: true, data: undefined })
    }
    // Defensive: an owner entry without a live or pending listener is stale.
    existingOwners.delete(owner)
    if (existingOwners.size === 0) watchOwners.delete(normalizedDirPath)
  }

  if (activeWatchers.has(normalizedDirPath)) {
    watchOwnersFor(normalizedDirPath).add(owner)
    return Promise.resolve({ success: true, data: undefined })
  }

  const existingPending = pendingWatchers.get(normalizedDirPath)
  if (existingPending) {
    // Same-path callers share the single in-flight host watch. Each keeps its
    // own owner entry so releasing one never cancels the others' shared wait.
    watchOwnersFor(normalizedDirPath).add(owner)
    return existingPending.promise
  }

  watchOwnersFor(normalizedDirPath).add(owner)
  const pending: PendingDesktopWatch = {
    token: ++watchTokenSeq,
    cancelled: false,
    promise: Promise.resolve({ success: true, data: undefined })
  }
  pendingWatchers.set(normalizedDirPath, pending)
  pending.promise = watchDesktopDirectory(normalizedDirPath, dirPath, pending)
  return pending.promise
}

function releaseDesktopDirectoryWatch(dirPath: string, owner: string): Promise<IpcResult<void>> {
  const normalizedDirPath = dirPath.replace(/\\/g, '/')
  const owners = watchOwners.get(normalizedDirPath)
  if (!owners?.has(owner)) return Promise.resolve({ success: true, data: undefined })
  // Idempotent per owner: a second release of the same owner is a no-op, and
  // other owners sharing this path keep their listener alive.
  owners.delete(owner)
  if (owners.size > 0) return Promise.resolve({ success: true, data: undefined })
  watchOwners.delete(normalizedDirPath)

  const pending = pendingWatchers.get(normalizedDirPath)
  if (pending) {
    // Last owner released before watchImmediate returned: cancel the pending
    // subscription so its late completion releases only its own handle.
    pending.cancelled = true
    pendingWatchers.delete(normalizedDirPath)
    activeCallbacks.delete(normalizedDirPath)
    return Promise.resolve({ success: true, data: undefined })
  }

  const active = activeWatchers.get(normalizedDirPath)
  if (!active) return Promise.resolve({ success: true, data: undefined })
  // Remove live state and callbacks before unlisten so an event fired during
  // teardown cannot reach subscribers, and a throwing unlisten still leaves
  // no stale registry entry.
  activeWatchers.delete(normalizedDirPath)
  activeCallbacks.delete(normalizedDirPath)
  try {
    active.unlisten()
    return Promise.resolve({ success: true, data: undefined })
  } catch (err) {
    return Promise.resolve({ success: false, error: String(err), code: 'UNWATCH_ERROR' })
  }
}

export function releaseOrphanedDesktopDirectoryWatches(
  owner: string,
  keepDirPath: string | null
): void {
  if (!isTauriContext()) return
  const keep = keepDirPath ? keepDirPath.replace(/\\/g, '/') : null
  for (const [dirPath, owners] of Array.from(watchOwners.entries())) {
    if (dirPath === keep || !owners.has(owner)) continue
    void releaseDesktopDirectoryWatch(dirPath, owner)
  }
}

function watchDesktopDirectory(
  normalizedDirPath: string,
  dirPath: string,
  pending: PendingDesktopWatch
): Promise<IpcResult<void>> {
  return (async () => {
    const token = pending.token
    let failed = false
    try {
      const unlisten = await watchImmediate(
        [dirPath], // Use original OS-native path for the watcher
        // Callback receives single WatchEvent, not array
        (event: WatchEvent) => {
          // Old/cancelled watcher handles may fire briefly before their
          // unlisten runs. Only the currently installed token may dispatch;
          // otherwise an old A→B→A handle could reach the new subscription.
          const active = activeWatchers.get(normalizedDirPath)
          if (!active || active.token !== token) return
          const callbacks = activeCallbacks.get(normalizedDirPath)
          if (!callbacks) return
          // Reading a file (our own readTextFile included) fires access
          // events; reporting them as changes makes an open editor tab
          // reload, read, and reload again forever.
          const changeType = toFileWatchEventType(event.type)
          if (!changeType) return

          // paths is an array - use first element
          const changedPath = (event.paths?.[0] ?? normalizedDirPath).replace(/\\/g, '/')
          const changeEvent: FileChangeEvent = {
            type: changeType,
            path: changedPath
          }

          // Dispatch by event type: notify fires every kind (a save's modify
          // events included) and fanning all of them to every subscriber let
          // delete-handlers run on change events (#539). Route each event
          // only to callbacks subscribed for its type.
          dispatchTypedEvent(callbacks, changeType, changeEvent)
          dispatchTypedEvent(globalCallbacks, changeType, changeEvent)
        }
      )

      if (pending.cancelled || pendingWatchers.get(normalizedDirPath) !== pending) {
        // This watch was unwatched (or reset) while watchImmediate was in
        // flight. Release only its own late handle; never install it over a
        // newer same-path watch.
        try {
          unlisten()
        } catch {
          // Best-effort release of a superseded handle.
        }
        return { success: true, data: undefined }
      }

      activeWatchers.set(normalizedDirPath, { token, unlisten })
      if (!activeCallbacks.has(normalizedDirPath)) {
        activeCallbacks.set(normalizedDirPath, new Map())
      }
      return { success: true, data: undefined }
    } catch (err) {
      failed = true
      return { success: false, error: String(err), code: 'WATCH_ERROR' }
    } finally {
      // A canceled entry was already removed from pendingWatchers; check
      // identity so an old rejection cannot clear a newer retry's entry.
      if (pendingWatchers.get(normalizedDirPath) === pending) {
        pendingWatchers.delete(normalizedDirPath)
        if (failed) {
          // Every owner waiting on this failed registration receives the same
          // failure; clear their owner entries so a later acquire can retry
          // instead of treating an owner as already watching.
          watchOwners.delete(normalizedDirPath)
        }
      }
    }
  })()
}

function shouldIgnore(name: string): boolean {
  return ALWAYS_IGNORE.includes(name)
}

function isBinaryFile(content: string): boolean {
  // Check for null bytes in first 512 chars
  const sample = content.slice(0, 512)
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char handling
  return /[\x00-\x08]/.test(sample)
}

async function readBinarySample(filePath: string, byteCount: number): Promise<string> {
  const file = await open(filePath, { read: true })

  try {
    const bytes = new Uint8Array(byteCount)
    const bytesRead = await file.read(bytes)
    if (!bytesRead) {
      return ''
    }

    return new TextDecoder().decode(bytes.subarray(0, bytesRead))
  } finally {
    await file.close()
  }
}

function getExtension(filename: string): string | null {
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx) : null
}

function _includesCaseInsensitive(haystack: string, needle: string): boolean {
  return haystack.toLocaleLowerCase().includes(needle.toLocaleLowerCase())
}

async function _collectFilesRecursively(rootPath: string): Promise<string[]> {
  const files: string[] = []
  const queue: string[] = [rootPath.replace(/\\/g, '/')]

  while (queue.length > 0) {
    const dir = queue.shift()
    if (!dir) continue

    let entries: Awaited<ReturnType<typeof readDir>>
    try {
      entries = await readDir(dir)
    } catch {
      continue
    }

    for (const entry of entries) {
      const name = entry.name
      if (shouldIgnore(name)) continue
      const fullPath = `${dir}/${name}`.replace(/\/+/g, '/')
      if (entry.isDirectory) {
        queue.push(fullPath)
      } else {
        files.push(fullPath)
      }
    }
  }

  return files
}

/**
 * Create a FilesystemApi implementation using Tauri's plugin-fs
 *
 * This adapter uses Tauri's filesystem plugin for direct file operations.
 * It maintains the same interface as the Electron preload script for easy migration.
 */
export function createTauriFilesystemApi(): FilesystemApi {
  return {
    async grantFsScope(paths: string[]): Promise<IpcResult<FsScopeGrantSummary>> {
      // Web/remote mode: the browser never talks to tauri-plugin-fs — fs
      // access is enforced by the server's own permission model — so the
      // scope grant is a desktop-only no-op.
      if (!isTauriContext()) {
        return { success: true, data: { granted: [], failed: [] } }
      }
      try {
        return await invoke<IpcResult<FsScopeGrantSummary>>('fs_scope_grant', { paths })
      } catch (err) {
        return { success: false, error: String(err), code: 'FS_SCOPE_GRANT_ERROR' }
      }
    },

    async readDirectory(dirPath: string): Promise<IpcResult<DirectoryEntry[]>> {
      // Web/remote mode: route through the same-origin server (Story: Web/
      // remote project creation). Desktop stays on @tauri-apps/plugin-fs.
      if (!isTauriContext()) {
        // The web server (fs_api.rs `ls`) returns OS-native entry paths — on
        // Windows that is backslash separators. The file-explorer store keys
        // `expandedDirs`/`directoryContents` by normalizePath (`\`→`/`) but
        // FileTreeNode reads them by raw `entry.path`, so backslash paths
        // break subdir expansion at level 2+. Normalize to forward slashes to
        // match the Tauri branch below.
        const result = await webServerFilesystem.readDirectory(dirPath)
        if (result.success) {
          return {
            success: true,
            data: result.data.map((entry) => ({
              ...entry,
              path: entry.path.replace(/\\/g, '/')
            }))
          }
        }
        return result
      }
      try {
        const normalizedDirPath = dirPath.replace(/\\/g, '/')
        const entries = await readDir(dirPath)

        // Stat all entries in parallel instead of sequentially — a directory
        // with N entries previously incurred N sequential IPC round-trips,
        // which dominated tree-expansion latency for large directories (#378).
        const filtered = await Promise.all(
          entries.map(async (entry): Promise<DirectoryEntry> => {
            const name = entry.name
            const fullPath = `${normalizedDirPath.replace(/\/+$/, '')}/${name}`
            let size = 0
            let modified = Date.now()
            try {
              const info = await stat(fullPath)
              size = info.size
              modified = info.mtime?.getTime() ?? Date.now()
            } catch {
              // Ignore stat errors, use defaults
            }

            const isDir = entry.isDirectory ?? false
            return {
              name,
              path: fullPath,
              type: isDir ? 'directory' : 'file',
              extension: isDir ? null : getExtension(name),
              size,
              modifiedAt: modified,
              ignored: shouldIgnore(name)
            }
          })
        )

        // Sort: directories first, then files, both A-Z
        const sorted = sortDirectoryEntries(filtered)
        return { success: true, data: sorted }
      } catch (err) {
        return { success: false, error: String(err), code: 'READ_DIR_ERROR' }
      }
    },

    async readFile(filePath: string): Promise<IpcResult<HashedFileContent>> {
      // Web/remote mode: route through the same-origin server. The server
      // enforces size + binary checks (FILE_TOO_LARGE / BINARY_FILE) so this
      // is a thin passthrough mirroring the desktop facade's behavior.
      if (!isTauriContext()) {
        return webServerFilesystem.readFile(filePath)
      }
      // Desktop: the host command reads raw bytes, validates size / binary /
      // UTF-8 and returns the sha256 of those bytes (`contentHash`), matching
      // GET /fs/read. The hash is the expected precondition for later saves.
      const result = await invokeIpc<HashedFileContent>('fs_read_file', { path: filePath })
      if (!result.success && result.code === 'INVOKE_ERROR') {
        return { success: false, error: result.error, code: 'READ_ERROR' }
      }
      return result
    },

    async getFileInfo(filePath: string): Promise<IpcResult<FileInfo>> {
      // Web/remote mode: route through the same-origin server (`GET /fs/info`).
      if (!isTauriContext()) {
        const result = await webServerFilesystem.getFileInfo(filePath)
        if (!result.success) {
          if (result.code === 'NOT_FOUND' || result.code === 'FORBIDDEN') return result
          if (result.code === 'ENOENT') return { ...result, code: 'NOT_FOUND' }
          if (result.code === 'EACCES' || result.code === 'EPERM') {
            return { ...result, code: 'FORBIDDEN' }
          }
          if (result.code === 'STAT_ERROR' || !result.code) {
            const code = classifyStatError(result.error)
            if (code !== 'STAT_ERROR') return { ...result, code }
          }
        }
        return result
      }
      try {
        const info = await stat(filePath)
        const modifiedAt = info.mtime?.getTime() ?? Date.now()

        if (info.isDirectory) {
          return {
            success: true,
            data: {
              path: filePath,
              size: info.size,
              modifiedAt,
              type: 'directory',
              isReadOnly: false,
              isBinary: false
            }
          }
        }

        const content = await readBinarySample(filePath, 512).catch(() => '')

        return {
          success: true,
          data: {
            path: filePath,
            size: info.size,
            modifiedAt,
            type: 'file',
            isReadOnly: false, // Tauri plugin-fs doesn't expose readonly
            isBinary: isBinaryFile(content)
          }
        }
      } catch (err) {
        return { success: false, error: String(err), code: classifyStatError(err) }
      }
    },

    async searchContent(scopeRoot: string, rootPath: string, query: string) {
      const normalizedScopeRoot = scopeRoot.replace(/\\/g, '/')
      const normalizedRootPath = rootPath.replace(/\\/g, '/')
      const trimmedQuery = query.trim()
      if (!trimmedQuery) {
        return {
          success: true,
          data: {
            results: [],
            truncated: false,
            scannedFiles: 0,
            failedFiles: 0
          }
        }
      }

      if (!isTauriContext()) {
        // Web/remote mode: reuse the server's one-shot content search
        // (`POST /search/content`) instead of invoking a Tauri-only command.
        try {
          const data = await webServerSearch.content(
            normalizedScopeRoot,
            normalizedRootPath,
            trimmedQuery
          )
          return { success: true, data }
        } catch (err) {
          return { success: false, error: String(err), code: 'SEARCH_ERROR' }
        }
      }

      const ripgrepResult = await searchWithRipgrep(
        normalizedScopeRoot,
        normalizedRootPath,
        trimmedQuery
      )
      if (ripgrepResult) {
        return {
          success: true,
          data: ripgrepResult
        }
      }

      return {
        success: false,
        error: 'Search backend unavailable (ripgrep command failed)',
        code: 'SEARCH_BACKEND_UNAVAILABLE'
      }

      /* fallback disabled intentionally to preserve VSCode-like performance guarantees
			try {
				const allFiles = await collectFilesRecursively(normalizedRootPath);
				const results: Array<{ filePath: string; matches: Array<{ lineNumber: number; lineText: string }> }> = [];
				let truncated = false;
				let scannedFiles = 0;
				let failedFiles = 0;

				for (const filePath of allFiles) {
					if (results.length >= SEARCH_MAX_FILES_WITH_MATCHES) {
						truncated = true;
						break;
					}

					let info;
					try {
						info = await stat(filePath);
					} catch {
						failedFiles += 1;
						continue;
					}

					if (info.isDirectory || info.size > MAX_FILE_SIZE) {
						continue;
					}

					scannedFiles += 1;

					let content = "";
					try {
						content = await readTextFile(filePath);
					} catch {
						failedFiles += 1;
						continue;
					}

					if (isBinaryFile(content)) {
						continue;
					}

					const lines = content.split(/\r?\n/);
					const matches: Array<{ lineNumber: number; lineText: string }> = [];

					for (let i = 0; i < lines.length; i += 1) {
						if (includesCaseInsensitive(lines[i], trimmedQuery)) {
							matches.push({ lineNumber: i + 1, lineText: lines[i] });
							if (matches.length >= SEARCH_MAX_MATCHES_PER_FILE) {
								truncated = true;
								break;
							}
						}
					}

					if (matches.length > 0) {
						results.push({ filePath, matches });
					}
				}

				return {
					success: true,
					data: {
						results,
						truncated,
						scannedFiles,
						failedFiles,
					},
				};
			} catch (err) {
				return {
					success: false,
					error: String(err),
					code: "SEARCH_ERROR",
				};
			}
			*/
    },

    async searchContentStreamStart(
      searchId: string,
      scopeRoot: string,
      rootPath: string,
      query: string
    ) {
      // Web/remote mode: there is no streaming `/search/ws` transport, so run
      // the server's one-shot content search (`POST /search/content`) and fan
      // the result out through the batch/done emitters in `web-content-search.ts`.
      // Starting is always accepted; failures surface on the done event, so a
      // content-search failure never cancels the concurrent filename search.
      if (!isTauriContext()) {
        void runWebContentSearch(
          searchId,
          scopeRoot.replace(/\\/g, '/'),
          rootPath.replace(/\\/g, '/'),
          query
        )
        return { success: true as const, data: undefined }
      }
      try {
        const response = await invoke<{ success: boolean; error?: string; code?: string }>(
          'search_content_stream',
          { request: { searchId, scopeRoot, rootPath, query } }
        )
        if (!response?.success) {
          return {
            success: false as const,
            error: response?.error ?? 'Failed to start search stream',
            code: response?.code ?? 'SEARCH_STREAM_ERROR'
          }
        }
        return { success: true as const, data: undefined }
      } catch (err) {
        return { success: false as const, error: String(err), code: 'SEARCH_STREAM_ERROR' }
      }
    },

    async searchContentStreamCancel(searchId: string) {
      // Web/remote mode: the one-shot HTTP search cannot be aborted
      // server-side; invalidating its generation makes the late response a
      // no-op, mirroring the filename search's stale-event semantics.
      if (!isTauriContext()) {
        cancelWebContentSearch(searchId)
        return { success: true as const, data: undefined }
      }
      try {
        const response = await invoke<{ success: boolean; error?: string; code?: string }>(
          'search_content_cancel',
          { request: { searchId } }
        )
        if (!response?.success) {
          return {
            success: false as const,
            error: response?.error ?? 'Failed to cancel search stream',
            code: response?.code ?? 'SEARCH_STREAM_CANCEL_ERROR'
          }
        }
        return { success: true as const, data: undefined }
      } catch (err) {
        return {
          success: false as const,
          error: String(err),
          code: 'SEARCH_STREAM_CANCEL_ERROR'
        }
      }
    },

    onSearchContentBatch(callback) {
      if (!isTauriContext()) {
        webContentBatchCallbacks.add(callback)
        return () => {
          webContentBatchCallbacks.delete(callback)
        }
      }
      let unlisten: Promise<UnlistenFn> | undefined
      try {
        unlisten = listen<{
          searchId: string
          results: Array<{
            filePath: string
            matches: Array<{ lineNumber: number; lineText: string }>
          }>
          truncated: boolean
        }>('search-content-batch', ({ payload }) => callback(payload))
      } catch {
        return () => {}
      }
      return () => cleanupTauriListener(unlisten)
    },

    async searchFileNamesStreamStart(
      searchId: string,
      scopeRoot: string,
      rootPath: string,
      query: string,
      includeIgnored?: boolean
    ) {
      // Web/remote mode (issue #848): run the one-shot HTTP filename search
      // (`GET /search/file-names`, served by the same ripgrep walk the
      // desktop command uses) and fan the result out through the batch/done
      // emitters in `web-filename-search.ts`, so `onSearchFileNamesBatch`/
      // `onSearchFileNamesDone` consumers work unchanged. Debouncing stays client-side (the composer
      // hook + explorer store already debounce + cancel per keystroke).
      if (!isTauriContext()) {
        cancelledWebFileNameSearches.delete(searchId)
        void runWebFileNameSearch(searchId, rootPath, query, includeIgnored ?? false)
        return { success: true as const, data: undefined }
      }
      try {
        const response = await invoke<{ success: boolean; error?: string; code?: string }>(
          'search_file_names_stream',
          {
            request: {
              searchId,
              scopeRoot,
              rootPath,
              query,
              ...(includeIgnored ? { includeIgnored } : {})
            }
          }
        )
        if (!response?.success) {
          return {
            success: false as const,
            error: response?.error ?? 'Failed to start file names stream',
            code: response?.code ?? 'SEARCH_FILENAMES_STREAM_ERROR'
          }
        }
        return { success: true as const, data: undefined }
      } catch (err) {
        return {
          success: false as const,
          error: String(err),
          code: 'SEARCH_FILENAMES_STREAM_ERROR'
        }
      }
    },

    async searchFileNamesStreamCancel(searchId: string) {
      // Web/remote mode: the one-shot HTTP search cannot be aborted
      // server-side (no child registry — the request completes and is
      // dropped by the id gate). Marking it cancelled makes the pending
      // response a no-op, mirroring the desktop's stale-event semantics.
      if (!isTauriContext()) {
        cancelledWebFileNameSearches.add(searchId)
        return { success: true as const, data: undefined }
      }
      try {
        const response = await invoke<{ success: boolean; error?: string; code?: string }>(
          'search_file_names_cancel',
          { request: { searchId } }
        )
        if (!response?.success) {
          return {
            success: false as const,
            error: response?.error ?? 'Failed to cancel file names stream',
            code: response?.code ?? 'SEARCH_FILENAMES_CANCEL_ERROR'
          }
        }
        return { success: true as const, data: undefined }
      } catch (err) {
        return {
          success: false as const,
          error: String(err),
          code: 'SEARCH_FILENAMES_CANCEL_ERROR'
        }
      }
    },

    onSearchFileNamesBatch(
      callback: (event: { searchId: string; files: SearchFileHit[]; truncated?: boolean }) => void
    ) {
      if (!isTauriContext()) {
        webFileNameBatchCallbacks.add(callback)
        return () => {
          webFileNameBatchCallbacks.delete(callback)
        }
      }
      let unlisten: Promise<UnlistenFn> | undefined
      try {
        unlisten = listen<{ searchId: string; files: SearchFileHit[]; truncated?: boolean }>(
          'search-file-names-batch',
          ({ payload }) => callback(payload)
        )
      } catch {
        return () => {}
      }
      return () => cleanupTauriListener(unlisten)
    },

    onSearchFileNamesDone(
      callback: (event: {
        searchId: string
        truncated: boolean
        totalFiles: number
        code?: string
        error?: string
      }) => void
    ) {
      if (!isTauriContext()) {
        webFileNameDoneCallbacks.add(callback)
        return () => {
          webFileNameDoneCallbacks.delete(callback)
        }
      }
      let unlisten: Promise<UnlistenFn> | undefined
      try {
        unlisten = listen<{
          searchId: string
          truncated: boolean
          totalFiles: number
          code?: string
          error?: string
        }>('search-file-names-done', ({ payload }) => callback(payload))
      } catch {
        return () => {}
      }
      return () => cleanupTauriListener(unlisten)
    },

    onSearchContentDone(callback) {
      if (!isTauriContext()) {
        webContentDoneCallbacks.add(callback)
        return () => {
          webContentDoneCallbacks.delete(callback)
        }
      }
      let unlisten: Promise<UnlistenFn> | undefined
      try {
        unlisten = listen<{
          searchId: string
          truncated: boolean
          scannedFiles: number
          failedFiles: number
          error?: string
        }>('search-content-done', ({ payload }) => callback(payload))
      } catch {
        return () => {}
      }
      return () => cleanupTauriListener(unlisten)
    },

    async writeFile(
      filePath: string,
      content: string,
      options?: { expected?: FsWriteExpected }
    ): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server (`POST /fs/write`).
      // Desktop: the host command performs the same checked/atomic write with
      // a shared per-path lock. `options.expected` is the sha256 of the file
      // bytes last read (or `"absent"`); a mismatch refuses with
      // PRECONDITION_FAILED and writes nothing, leaving the disk version and
      // the editor draft both intact. An absent `expected` is an explicit
      // unchecked overwrite (the user's "Overwrite" choice).
      if (!isTauriContext()) {
        return webServerFilesystem.writeFile(filePath, content, options)
      }
      const result = await invokeIpc<void>('fs_write_file', {
        path: filePath,
        content,
        ...(options?.expected ? { expected: options.expected } : {})
      })
      if (!result.success && result.code === 'INVOKE_ERROR') {
        // A thrown invoke has an unknown outcome (transport failure / lost
        // reply): surface it as OUTCOME_UNKNOWN so editor-store's read-back
        // check can confirm whether the write actually landed.
        return { success: false, error: result.error, code: 'OUTCOME_UNKNOWN' }
      }
      return result
    },

    async createFile(filePath: string, content = ''): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server.
      if (!isTauriContext()) {
        return webServerFilesystem.createFile(filePath, content)
      }
      try {
        await writeTextFile(filePath, content)
        return { success: true, data: undefined }
      } catch (err) {
        return { success: false, error: String(err), code: 'CREATE_ERROR' }
      }
    },

    async createDirectory(dirPath: string): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server.
      if (!isTauriContext()) {
        return webServerFilesystem.createDirectory(dirPath)
      }
      try {
        await mkdir(dirPath, { recursive: true })
        return { success: true, data: undefined }
      } catch (err) {
        return { success: false, error: String(err), code: 'MKDIR_ERROR' }
      }
    },

    async deletePath(path: string, options?: { recursive?: boolean }): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server.
      if (!isTauriContext()) {
        return webServerFilesystem.deletePath(path, options)
      }
      try {
        await remove(path, { recursive: options?.recursive ?? false })
        return { success: true, data: undefined }
      } catch (err) {
        return { success: false, error: String(err), code: 'DELETE_ERROR' }
      }
    },

    async renameFile(oldPath: string, newPath: string): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server.
      if (!isTauriContext()) {
        return webServerFilesystem.renameFile(oldPath, newPath)
      }
      try {
        await rename(oldPath, newPath)
        return { success: true, data: undefined }
      } catch (err) {
        return { success: false, error: String(err), code: 'RENAME_ERROR' }
      }
    },

    /**
     * Copy a file to a new path using a binary-safe native copy.
     * Returns `COPY_ERROR` on failure (e.g. when the source is a directory).
     */
    async copyFile(srcPath: string, destPath: string): Promise<IpcResult<void>> {
      // Web/remote mode: route through the same-origin server.
      if (!isTauriContext()) {
        return webServerFilesystem.copyFile(srcPath, destPath)
      }
      try {
        await copyFile(srcPath, destPath)
        return { success: true, data: undefined }
      } catch (err) {
        return { success: false, error: String(err), code: 'COPY_ERROR' }
      }
    },

    async watchDirectory(dirPath: string): Promise<IpcResult<void>> {
      const owner = currentDirectoryWatchOwner() ?? DEFAULT_DESKTOP_WATCH_OWNER
      // Web/remote mode (#856): the change events arrive over the control WS
      // as `fs` watch deltas (see `startProjectFsWatch` in `web-fs-watch.ts` — the facade
      // dispatches them through the SAME onFileChanged/onFileCreated/
      // onFileDeleted chain this desktop watcher feeds). There is nothing
      // per-directory to set up on the client beyond watching the project that
      // contains the directory (refcounted per project). A directory inside no
      // registered project has no host watch (the explorer simply gets no live
      // refresh) and still reports success.
      if (!isTauriContext()) {
        return watchWebDirectory(dirPath)
      }
      return acquireDesktopDirectoryWatch(dirPath, owner)
    },

    async unwatchDirectory(dirPath: string): Promise<IpcResult<void>> {
      const owner = currentDirectoryWatchOwner() ?? DEFAULT_DESKTOP_WATCH_OWNER
      // Web/remote mode: release the project's host watch when no watched
      // directory needs it any more.
      if (!isTauriContext()) {
        return unwatchWebDirectory(dirPath)
      }
      return releaseDesktopDirectoryWatch(dirPath, owner)
    },

    onFileChanged(callback: FileChangeCallback): () => void {
      registerTypedCallback(globalCallbacks, callback, 'change')

      // Return cleanup function — removes only the 'change' subscription so
      // callers that registered the same callback for several event types
      // (e.g. onFileChanged + onFileCreated + onFileDeleted) keep the others.
      return () => {
        unregisterTypedCallback(globalCallbacks, callback, 'change')
        for (const callbacks of activeCallbacks.values()) {
          unregisterTypedCallback(callbacks, callback, 'change')
        }
      }
    },

    onFileCreated(callback: FileChangeCallback): () => void {
      registerTypedCallback(globalCallbacks, callback, 'add')

      return () => {
        unregisterTypedCallback(globalCallbacks, callback, 'add')
        for (const callbacks of activeCallbacks.values()) {
          unregisterTypedCallback(callbacks, callback, 'add')
        }
      }
    },

    onFileDeleted(callback: FileChangeCallback): () => void {
      registerTypedCallback(globalCallbacks, callback, 'unlink')

      return () => {
        unregisterTypedCallback(globalCallbacks, callback, 'unlink')
        for (const callbacks of activeCallbacks.values()) {
          unregisterTypedCallback(callbacks, callback, 'unlink')
        }
      }
    }
  }
}

/**
 * Direct export singleton for convenience (matches api-bridge pattern)
 */
export const tauriFilesystemApi = createTauriFilesystemApi()

/**
 * @internal Testing only - reset module state
 */
export function _resetFilesystemStateForTesting() {
  activeWatchers.clear()
  pendingWatchers.clear()
  watchOwners.clear()
  _resetWatchEventStateForTesting()
  _resetWebFsWatchForTesting()
  _resetWebFileNameSearchForTesting()
  _resetWebContentSearchForTesting()
}
