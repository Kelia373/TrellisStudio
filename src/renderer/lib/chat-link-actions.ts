import type { IpcResult } from '@shared/types/ipc.types'
import { filesystemApi, openerApi } from '@/lib/api'
import {
  buildResolutionCandidates,
  canonicalizeAbsolutePath,
  type FilePathResolutionContext,
  getAllowedRoots,
  isAbsolutePath,
  type OpenFilePathResult,
  openResolvedFilePath,
  trimWrappedPath
} from '@/lib/file-path-links'
import { linePositionFromPath, localLinkPath } from '@/lib/local-link-path'

export type ChatLocalLinkKind = 'file' | 'directory'

export interface ResolvedChatLocalLink {
  ok: true
  kind: ChatLocalLinkKind
  /** Normalized absolute OS path, without a line suffix. */
  path: string
  line?: number
  column?: number
}

export type ChatLocalLinkResolution =
  | ResolvedChatLocalLink
  | { ok: false; reason: 'missing-context' | 'not-found' | 'unreadable'; message: string }

const MISSING_PATH_RE =
  /no such file|cannot find the (?:file|path)|the system cannot find|not found|os error 2|enoent/i
const SCOPE_FORBIDDEN_RE = /forbidden path|not allowed|not permitted|permission denied/i
const DIRECTORY_READ_RE = /cannot read a directory|is a directory|eisdir/i

/** The full local path (without line suffix) shown in the link action popover. */
export function chatLinkDisplayPath(rawPath: string): string {
  const trimmed = trimWrappedPath(rawPath)
  const target = localLinkPath(trimmed) ?? trimmed
  const path = linePositionFromPath(target).path
  return isAbsolutePath(path) ? (canonicalizeAbsolutePath(path) ?? path) : path
}

function parentDirectoryOf(path: string): string | null {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}/`
  const slash = normalized.lastIndexOf('/')
  if (slash < 0) return null
  if (slash === 2 && /^[A-Za-z]:/.test(normalized)) return `${normalized.slice(0, 2)}/`
  return slash === 0 ? '/' : normalized.slice(0, slash)
}

async function grantParentScope(path: string): Promise<boolean> {
  const parent = parentDirectoryOf(path)
  if (!parent) return false
  // Unit-test doubles sometimes omit desktop-only grantFsScope; treat it as a
  // no-op there instead of throwing out of the probe.
  if (typeof filesystemApi.grantFsScope !== 'function') return false
  try {
    const result = await filesystemApi.grantFsScope([parent])
    return result.success
  } catch {
    return false
  }
}

type LocalPathProbe =
  | { status: 'found'; kind: ChatLocalLinkKind; path: string }
  | { status: 'missing' }
  | { status: 'unreadable'; message: string }

function infoToProbe(
  path: string,
  info: Awaited<ReturnType<typeof filesystemApi.getFileInfo>>
): LocalPathProbe {
  if (!info.success) return { status: 'missing' }
  return {
    status: 'found',
    kind: info.data.type === 'directory' ? 'directory' : 'file',
    path
  }
}

async function probeViaRead(path: string): Promise<LocalPathProbe> {
  const read = await filesystemApi.readFile(path)
  if (read.success) return { status: 'found', kind: 'file', path }
  if (DIRECTORY_READ_RE.test(read.error)) return { status: 'found', kind: 'directory', path }
  if (MISSING_PATH_RE.test(read.error)) return { status: 'missing' }
  return { status: 'unreadable', message: read.error || 'Could not read path' }
}

/**
 * Probe a candidate path on the host: normal getFileInfo, web remote's
 * FORBIDDEN/read fallback, and desktop plugin-fs scope denial (grant the
 * clicked file's folder once, then retry). Returns the resolved kind so a
 * directory is never handed to openFile.
 */
async function probeLocalPath(path: string): Promise<LocalPathProbe> {
  let info = await filesystemApi.getFileInfo(path)
  if (info.success) return infoToProbe(path, info)
  // `/fs/info` is loopback-guarded on the web host while `/fs/read` is open to
  // remote peers; verify via read so only real readable files/dirs resolve.
  if (info.code === 'FORBIDDEN') return probeViaRead(path)
  if (SCOPE_FORBIDDEN_RE.test(info.error ?? '')) {
    if (await grantParentScope(path)) {
      info = await filesystemApi.getFileInfo(path)
      if (info.success) return infoToProbe(path, info)
      if (info.code === 'FORBIDDEN') return probeViaRead(path)
    }
  }
  if (MISSING_PATH_RE.test(info.error ?? '')) return { status: 'missing' }
  return { status: 'unreadable', message: info.error || 'Could not inspect path' }
}

/**
 * Resolve a chat local file/directory link. Relative paths resolve against
 * the session cwd / project root inside those roots; real absolute paths
 * (Windows drive or POSIX, `file://` converted by `localLinkPath`, with
 * optional `:line` / `#Lline` suffix) are allowed even outside the workspace
 * because the user explicitly clicked the link.
 */
export async function resolveChatLocalLink(
  rawPath: string,
  context: FilePathResolutionContext | undefined
): Promise<ChatLocalLinkResolution> {
  const trimmedInput = trimWrappedPath(rawPath)
  const target = localLinkPath(trimmedInput) ?? trimmedInput
  const wrapped = trimWrappedPath(target)
  const parsed = linePositionFromPath(wrapped)
  const candidate = parsed.path.trim()
  const position = parsed.line
    ? {
        ...(parsed.line ? { line: parsed.line } : {}),
        ...(parsed.column ? { column: parsed.column } : {})
      }
    : parsed.column
      ? { column: parsed.column }
      : {}

  if (!candidate) {
    return { ok: false, reason: 'not-found', message: `File not found: ${rawPath}` }
  }

  let candidates: string[]
  if (isAbsolutePath(candidate)) {
    const absolute = canonicalizeAbsolutePath(candidate)
    candidates = absolute ? [absolute] : []
  } else {
    const roots = getAllowedRoots(context ?? {})
    if (roots.length === 0) {
      return {
        ok: false,
        reason: 'missing-context',
        message: `No project or working directory found; set a project/cwd to open paths: ${candidate}`
      }
    }
    candidates = buildResolutionCandidates(candidate, roots)
  }

  if (candidates.length === 0) {
    return { ok: false, reason: 'not-found', message: `File not found: ${candidate}` }
  }

  let unreadable: string | null = null
  for (const absolutePath of candidates) {
    const probe = await probeLocalPath(absolutePath)
    if (probe.status === 'found') {
      return {
        ok: true,
        kind: probe.kind,
        path: probe.path,
        ...position
      }
    }
    if (probe.status === 'unreadable') unreadable = probe.message
  }

  return unreadable !== null
    ? { ok: false, reason: 'unreadable', message: unreadable }
    : { ok: false, reason: 'not-found', message: `File not found: ${candidate}` }
}

/** Open a resolved local file link in the editor, revealing its line when known. */
export async function openResolvedChatLocalFile(
  target: ResolvedChatLocalLink
): Promise<OpenFilePathResult> {
  if (target.kind !== 'file') {
    return {
      ok: false,
      reason: 'not-file',
      message: `Path is a directory, not a file: ${target.path}`
    }
  }
  return openResolvedFilePath(
    target.path,
    {
      ...(target.line ? { line: target.line } : {}),
      ...(target.column ? { column: target.column } : {})
    },
    target.path
  )
}

/**
 * Reveal the target in the system file manager.
 * File -> highlight and select it in its folder.
 * Directory -> open the directory itself.
 * Both are handled by the same native desktop command, so no path is filtered
 * by plugin-opener's capability scope.
 */
export async function openChatLocalTargetInFileManager(
  target: ResolvedChatLocalLink
): Promise<IpcResult<void>> {
  if (typeof openerApi.revealInFileManager !== 'function') {
    return { success: false, error: 'File manager is not available', code: 'REVEAL_ERROR' }
  }
  return openerApi.revealInFileManager(target.path)
}
