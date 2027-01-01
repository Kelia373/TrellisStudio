/**
 * Unit tests for tauri-filesystem-api.ts
 * Tests the tauriFilesystemApi implementation using Tauri plugin-fs
 */

import type { FileInfo } from '@tauri-apps/plugin-fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type WatchCallback = (event: unknown) => void

// These tests exercise the DESKTOP path (`@tauri-apps/plugin-fs`). The renderer
// facade branches to the web-server client when `!isTauriContext()`, and jsdom
// has no `__TAURI_INTERNALS__` so that branch would fire by default. Pin the
// context to true here so the desktop path is under test; the web branch is
// covered by `web-server-api.test.ts` + `tauri-filesystem-api.web.test.ts`.
const { mockIsTauriContext } = vi.hoisted(() => ({
  mockIsTauriContext: vi.fn(() => true)
}))

vi.mock('../tauri-runtime', () => ({
  isTauriContext: mockIsTauriContext
}))

const { mockInvoke } = vi.hoisted(() => ({ mockInvoke: vi.fn(async () => undefined) }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke
}))

const defaultStat: FileInfo = {
  isFile: true,
  isDirectory: false,
  isSymlink: false,
  size: 1024,
  mtime: new Date(),
  atime: null,
  birthtime: null,
  readonly: false,
  fileAttributes: null,
  dev: null,
  ino: null,
  mode: null,
  nlink: null,
  uid: null,
  gid: null,
  rdev: null,
  blksize: null,
  blocks: null
}

// Mock @tauri-apps/plugin-fs BEFORE importing
vi.mock('@tauri-apps/plugin-fs', () => ({
  open: vi.fn(async () => ({
    read: vi.fn(async () => 0),
    close: vi.fn(async () => {})
  })),
  readDir: vi.fn(async () => []),
  readFile: vi.fn(async () => new Uint8Array()),
  readTextFile: vi.fn(async () => ''),
  writeTextFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  copyFile: vi.fn(async () => {}),
  stat: vi.fn(async () => defaultStat),
  watchImmediate: vi.fn(async (_paths: string[], _callback: WatchCallback) => vi.fn())
}))

import type { DirEntry } from '@tauri-apps/plugin-fs'
import {
  copyFile,
  mkdir,
  open,
  readDir,
  readFile,
  readTextFile,
  remove,
  rename,
  stat,
  watchImmediate,
  writeTextFile
} from '@tauri-apps/plugin-fs'
import {
  EXPLORER_DIRECTORY_WATCH_OWNER,
  editorDirectoryWatchOwner,
  ROOT_DIRECTORY_WATCH_OWNER,
  withDirectoryWatchOwner
} from '../desktop-watch-owner'
import {
  _resetFilesystemStateForTesting,
  classifyStatError,
  releaseOrphanedDesktopDirectoryWatches,
  tauriFilesystemApi
} from '../tauri-filesystem-api'
import notifyWatchEvents from './fixtures/notify-watch-events.json'

function makeFileInfo(overrides: Partial<FileInfo>): FileInfo {
  return {
    ...defaultStat,
    ...overrides
  }
}

describe('tauriFilesystemApi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(undefined)
    _resetFilesystemStateForTesting()

    // Restore default mocks after clearing
    vi.mocked(open).mockResolvedValue({
      read: vi.fn(async () => 0),
      close: vi.fn(async () => {})
    } as never)
    vi.mocked(readDir).mockResolvedValue([])
    vi.mocked(readFile).mockResolvedValue(new Uint8Array())
    vi.mocked(readTextFile).mockResolvedValue('')
    vi.mocked(writeTextFile).mockResolvedValue(undefined)
    vi.mocked(mkdir).mockResolvedValue(undefined)
    vi.mocked(remove).mockResolvedValue(undefined)
    vi.mocked(rename).mockResolvedValue(undefined)
    vi.mocked(copyFile).mockResolvedValue(undefined)
    vi.mocked(stat).mockResolvedValue(defaultStat)
    vi.mocked(watchImmediate).mockResolvedValue(vi.fn())
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('grantFsScope', () => {
    it('invokes fs_scope_grant with the given paths on desktop', async () => {
      mockInvoke.mockResolvedValue({
        success: true,
        data: { granted: ['F:/simrs2/simrs'], failed: [] }
      })

      const result = await tauriFilesystemApi.grantFsScope(['F:/simrs2/simrs'])

      expect(mockInvoke).toHaveBeenCalledWith('fs_scope_grant', {
        paths: ['F:/simrs2/simrs']
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data?.granted).toEqual(['F:/simrs2/simrs'])
      }
    })

    it('maps transport errors to FS_SCOPE_GRANT_ERROR', async () => {
      mockInvoke.mockRejectedValue(new Error('forbidden path: F:/simrs2/simrs'))

      const result = await tauriFilesystemApi.grantFsScope(['F:/simrs2/simrs'])

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('FS_SCOPE_GRANT_ERROR')
        expect(result.error).toContain('forbidden path')
      }
    })

    it('is a desktop-only no-op outside Tauri context', async () => {
      mockIsTauriContext.mockReturnValue(false)
      try {
        const result = await tauriFilesystemApi.grantFsScope(['/srv/project'])

        expect(mockInvoke).not.toHaveBeenCalled()
        expect(result.success).toBe(true)
      } finally {
        mockIsTauriContext.mockReturnValue(true)
      }
    })
  })

  describe('readDirectory', () => {
    it('should successfully read directory entries with folders-first sorting', async () => {
      const mockEntries: DirEntry[] = [
        {
          name: 'file1.txt',
          isDirectory: false,
          isFile: true,
          isSymlink: false
        },
        { name: 'dir1', isDirectory: true, isFile: false, isSymlink: false }
      ]
      vi.mocked(readDir).mockResolvedValue(mockEntries)

      const result = await tauriFilesystemApi.readDirectory('/test')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toHaveLength(2)
        // Directories come first with folders-first sorting
        expect(result.data![0].name).toBe('dir1')
        expect(result.data![0].type).toBe('directory')
        expect(result.data![1].name).toBe('file1.txt')
        expect(result.data![1].type).toBe('file')
      }
      // Patch H (byte-identical desktop guarantee): the desktop branch must
      // actually call the @tauri-apps/plugin-fs `readDir` mock — not silently
      // fall through to a web/server client. The mock fires once with the
      // raw directory path.
      expect(vi.mocked(readDir)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(readDir)).toHaveBeenCalledWith('/test')
    })

    it('should flag ALWAYS_IGNORE patterns as ignored but still include them', async () => {
      const mockEntries: DirEntry[] = [
        {
          name: 'file1.txt',
          isDirectory: false,
          isFile: true,
          isSymlink: false
        },
        { name: 'src', isDirectory: true, isFile: false, isSymlink: false },
        {
          name: 'node_modules',
          isDirectory: true,
          isFile: false,
          isSymlink: false
        },
        { name: '.git', isDirectory: true, isFile: false, isSymlink: false },
        { name: 'dist', isDirectory: true, isFile: false, isSymlink: false }
      ]
      vi.mocked(readDir).mockResolvedValue(mockEntries)

      const result = await tauriFilesystemApi.readDirectory('/test')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toHaveLength(5)
        const byName = Object.fromEntries(result.data!.map((e) => [e.name, e]))
        // Ignored entries are flagged, not removed
        expect(byName.node_modules.ignored).toBe(true)
        expect(byName['.git'].ignored).toBe(true)
        expect(byName.dist.ignored).toBe(true)
        // Non-ignored entries are not flagged
        expect(byName.src.ignored).toBe(false)
        expect(byName['file1.txt'].ignored).toBe(false)
        // Non-ignored directory sorts before ignored directories
        expect(result.data![0].name).toBe('src')
        // Ignored directories still precede files
        expect(result.data!.map((e) => e.name)).toEqual([
          'src',
          '.git',
          'dist',
          'node_modules',
          'file1.txt'
        ])
      }
    })

    describe('entry paths under a Windows verbatim or UNC root', () => {
      const entries: DirEntry[] = [
        { name: 'src', isDirectory: true, isFile: false, isSymlink: false },
        { name: 'a.txt', isDirectory: false, isFile: true, isSymlink: false }
      ]

      it.each([
        ['a backslash verbatim root', String.raw`\\?\D:\proj`, '//?/D:/proj'],
        ['a forward-slash verbatim root', '//?/D:/proj', '//?/D:/proj'],
        ['a verbatim root with a trailing separator', '//?/D:/proj/', '//?/D:/proj'],
        ['a UNC root', '//srv/share', '//srv/share'],
        ['a drive root', 'D:/', 'D:'],
        ['a plain root', 'D:/proj', 'D:/proj']
      ])('keeps entries joinable under %s', async (_label, root, parent) => {
        vi.mocked(readDir).mockResolvedValue(entries)

        const result = await tauriFilesystemApi.readDirectory(root)

        expect(result.success).toBe(true)
        if (!result.success) return
        const expected = [`${parent}/src`, `${parent}/a.txt`]
        expect(result.data.map((e) => e.path)).toEqual(expected)
        expect(vi.mocked(stat).mock.calls.map(([p]) => p)).toEqual(expect.arrayContaining(expected))
      })
    })

    it('should handle errors', async () => {
      vi.mocked(readDir).mockRejectedValue(new Error('Permission denied'))

      const result = await tauriFilesystemApi.readDirectory('/test')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('READ_DIR_ERROR')
      }
    })
  })

  describe('readFile', () => {
    const hostFile = {
      content: 'Hello, World!',
      encoding: 'utf-8',
      size: 13,
      modifiedAt: 1704067200000,
      contentHash: 'a'.repeat(64)
    }

    it('invokes host fs_read_file and returns content plus contentHash', async () => {
      mockInvoke.mockResolvedValueOnce({ success: true, data: hostFile })

      const result = await tauriFilesystemApi.readFile('/test/file.txt')

      expect(mockInvoke).toHaveBeenCalledWith('fs_read_file', { path: '/test/file.txt' })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toEqual(hostFile)
        expect(result.data.contentHash).toBe('a'.repeat(64))
      }
      expect(readTextFile).not.toHaveBeenCalled()
      expect(stat).not.toHaveBeenCalled()
    })

    it('passes through the host FILE_TOO_LARGE refusal', async () => {
      mockInvoke.mockResolvedValueOnce({
        success: false,
        error: 'File too large (2097152 bytes, max 1048576)',
        code: 'FILE_TOO_LARGE'
      })

      const result = await tauriFilesystemApi.readFile('/test/large.bin')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('FILE_TOO_LARGE')
      }
      expect(readTextFile).not.toHaveBeenCalled()
    })

    it('passes through the host BINARY_FILE refusal', async () => {
      mockInvoke.mockResolvedValueOnce({
        success: false,
        error: 'Binary file cannot be displayed',
        code: 'BINARY_FILE'
      })

      const result = await tauriFilesystemApi.readFile('/test/binary.bin')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('BINARY_FILE')
      }
      // Host checks raw bytes; the renderer does not open a second sample handle.
      expect(open).not.toHaveBeenCalled()
      expect(readTextFile).not.toHaveBeenCalled()
    })

    it('passes through the host READ_ERROR refusal', async () => {
      mockInvoke.mockResolvedValueOnce({
        success: false,
        error: 'File not found',
        code: 'READ_ERROR'
      })

      const result = await tauriFilesystemApi.readFile('/test/nonexistent.txt')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('READ_ERROR')
      }
    })

    it('maps a thrown invoke failure to READ_ERROR', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('ipc transport closed'))

      const result = await tauriFilesystemApi.readFile('/test/file.txt')

      expect(result).toEqual({ success: false, error: 'ipc transport closed', code: 'READ_ERROR' })
    })
  })
  describe('getFileInfo', () => {
    it('should return file metadata', async () => {
      const testDate = new Date('2024-01-01T00:00:00Z')
      const close = vi.fn(async () => {})
      vi.mocked(stat).mockResolvedValue(makeFileInfo({ size: 2048, mtime: testDate }))
      vi.mocked(open).mockResolvedValue({
        read: vi.fn(async (buffer: Uint8Array) => {
          buffer.set(new TextEncoder().encode('some content'))
          return 12
        }),
        close
      } as never)

      const result = await tauriFilesystemApi.getFileInfo('/test/file.txt')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.size).toBe(2048)
        expect(result.data.path).toBe('/test/file.txt')
        expect(result.data.type).toBe('file')
        expect(result.data.isReadOnly).toBe(false)
        expect(result.data.isBinary).toBe(false)
      }
      expect(open).toHaveBeenCalledWith('/test/file.txt', { read: true })
      expect(close).toHaveBeenCalled()
      expect(readTextFile).not.toHaveBeenCalled()
    })

    it('should not read directory contents when returning directory metadata', async () => {
      const testDate = new Date('2024-01-01T00:00:00Z')
      vi.mocked(stat).mockResolvedValue(
        makeFileInfo({ isFile: false, isDirectory: true, size: 0, mtime: testDate })
      )

      const result = await tauriFilesystemApi.getFileInfo('/test/folder')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.type).toBe('directory')
        expect(result.data.isBinary).toBe(false)
      }
      expect(open).not.toHaveBeenCalled()
      expect(readTextFile).not.toHaveBeenCalled()
    })

    it('should detect binary files from a bounded byte sample', async () => {
      const testDate = new Date('2024-01-01T00:00:00Z')
      const close = vi.fn(async () => {})
      vi.mocked(stat).mockResolvedValue(makeFileInfo({ size: 10, mtime: testDate }))
      vi.mocked(open).mockResolvedValue({
        read: vi.fn(async (buffer: Uint8Array) => {
          buffer.set(new Uint8Array([72, 101, 108, 108, 111, 0, 87, 111, 114, 108, 100]))
          return 11
        }),
        close
      } as never)

      const result = await tauriFilesystemApi.getFileInfo('/test/binary.bin')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.isBinary).toBe(true)
      }
      expect(open).toHaveBeenCalledWith('/test/binary.bin', { read: true })
      expect(close).toHaveBeenCalled()
      expect(readTextFile).not.toHaveBeenCalled()
    })

    it('should handle errors', async () => {
      vi.mocked(stat).mockRejectedValue(new Error('Stat failed'))

      const result = await tauriFilesystemApi.getFileInfo('/test/file.txt')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('STAT_ERROR')
      }
    })

    it.each([
      'ENOENT: no such file or directory, stat /test/gone',
      'No such file or directory (os error 2)',
      'The system cannot find the file specified. (os error 2)',
      'The system cannot find the path specified. (os error 3)',
      '系统找不到指定的路径。 (os error 3)',
      '系统找不到指定的文件。 (os error 2)'
    ])('classifies an explicit missing-path stat error as NOT_FOUND: %s', async (message) => {
      vi.mocked(stat).mockRejectedValue(new Error(message))

      const result = await tauriFilesystemApi.getFileInfo('/test/gone')

      expect(result).toMatchObject({ success: false, code: 'NOT_FOUND' })
    })

    it.each([
      'The network path was not found. (os error 53)',
      'The network name cannot be found. (os error 67)',
      '找不到网络路径。 (os error 53)'
    ])('keeps a Windows network-path stat error retryable instead of NOT_FOUND: %s', async (message) => {
      vi.mocked(stat).mockRejectedValue(new Error(message))

      const result = await tauriFilesystemApi.getFileInfo('/test/network')

      expect(result).toMatchObject({ success: false, code: 'STAT_ERROR' })
    })

    it('classifies a permission stat error as FORBIDDEN instead of missing', async () => {
      vi.mocked(stat).mockRejectedValue(new Error('Permission denied (os error 13)'))

      const result = await tauriFilesystemApi.getFileInfo('/test/locked')

      expect(result).toMatchObject({ success: false, code: 'FORBIDDEN' })
    })

    it('prefers structured OS error codes over localized message text', () => {
      expect(classifyStatError({ code: 'ENOENT' })).toBe('NOT_FOUND')
      expect(classifyStatError({ code: 'EACCES' })).toBe('FORBIDDEN')
      expect(classifyStatError({ rawOsError: 3, message: '本地化文本' })).toBe('NOT_FOUND')
      expect(classifyStatError({ rawOsError: 53, message: 'not found' })).toBe('STAT_ERROR')
    })
  })

  describe('writeFile', () => {
    it('sends content and expected sha256 precondition to host fs_write_file', async () => {
      mockInvoke.mockResolvedValueOnce({ success: true, data: undefined })
      const expected = { sha256: 'b'.repeat(64) }

      const result = await tauriFilesystemApi.writeFile('/test/file.txt', 'content', { expected })

      expect(result).toEqual({ success: true, data: undefined })
      expect(mockInvoke).toHaveBeenCalledWith('fs_write_file', {
        path: '/test/file.txt',
        content: 'content',
        expected
      })
      expect(writeTextFile).not.toHaveBeenCalled()
    })

    it('sends an explicit unchecked overwrite without expected', async () => {
      mockInvoke.mockResolvedValueOnce({ success: true, data: undefined })

      const result = await tauriFilesystemApi.writeFile('/test/file.txt', 'content')

      expect(result).toEqual({ success: true, data: undefined })
      expect(mockInvoke).toHaveBeenCalledWith('fs_write_file', {
        path: '/test/file.txt',
        content: 'content'
      })
    })

    it('passes through a stale PRECONDITION refusal unchanged', async () => {
      const stale = {
        success: false as const,
        error: 'the file changed since it was read; nothing was written',
        code: 'PRECONDITION_FAILED'
      }
      mockInvoke.mockResolvedValueOnce(stale)

      const result = await tauriFilesystemApi.writeFile('/test/file.txt', 'content', {
        expected: { sha256: 'c'.repeat(64) }
      })

      expect(result).toEqual(stale)
    })

    it('passes through a host WRITE_ERROR unchanged', async () => {
      const writeError = { success: false as const, error: 'access denied', code: 'WRITE_ERROR' }
      mockInvoke.mockResolvedValueOnce(writeError)

      const result = await tauriFilesystemApi.writeFile('/test/file.txt', 'content')

      expect(result).toEqual(writeError)
    })

    it('maps a thrown invoke failure to OUTCOME_UNKNOWN so the editor can read back the disk', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('reply lost'))

      const result = await tauriFilesystemApi.writeFile('/test/file.txt', 'content', {
        expected: { sha256: 'd'.repeat(64) }
      })

      expect(result).toEqual({ success: false, error: 'reply lost', code: 'OUTCOME_UNKNOWN' })
    })
  })
  describe('createFile', () => {
    it('should successfully create new file', async () => {
      const result = await tauriFilesystemApi.createFile('/test/new.txt', 'content')

      expect(result.success).toBe(true)
      expect(vi.mocked(writeTextFile)).toHaveBeenCalledWith('/test/new.txt', 'content')
    })

    it('should handle errors', async () => {
      vi.mocked(writeTextFile).mockRejectedValue(new Error('Create failed'))

      const result = await tauriFilesystemApi.createFile('/test/new.txt', 'content')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('CREATE_ERROR')
      }
    })

    // Patch H (byte-identical desktop guarantee): when isTauriContext() is
    // true, createFile MUST call the @tauri-apps/plugin-fs `writeTextFile`
    // mock (not the web/server client).
    it('calls the @tauri-apps/plugin-fs writeTextFile mock on the desktop branch (Patch H)', async () => {
      vi.mocked(writeTextFile).mockClear()
      vi.mocked(writeTextFile).mockResolvedValue(undefined)

      await tauriFilesystemApi.createFile('/test/desktop-create.txt', 'body')

      expect(vi.mocked(writeTextFile)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(writeTextFile)).toHaveBeenCalledWith('/test/desktop-create.txt', 'body')
    })
  })

  describe('createDirectory', () => {
    it('should successfully create directory', async () => {
      const result = await tauriFilesystemApi.createDirectory('/test/new-dir')

      expect(result.success).toBe(true)
      expect(vi.mocked(mkdir)).toHaveBeenCalledWith('/test/new-dir', {
        recursive: true
      })
    })

    it('should handle errors', async () => {
      vi.mocked(mkdir).mockRejectedValue(new Error('Mkdir failed'))

      const result = await tauriFilesystemApi.createDirectory('/test/new-dir')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('MKDIR_ERROR')
      }
    })

    // Patch H (byte-identical desktop guarantee): when isTauriContext() is
    // true, createDirectory MUST call the @tauri-apps/plugin-fs `mkdir` mock
    // (not the web/server client). The three methods moved to the web branch
    // (createDirectory, createFile, readDirectory) must keep their desktop
    // path byte-identical — this pins it.
    it('calls the @tauri-apps/plugin-fs mkdir mock on the desktop branch (Patch H)', async () => {
      vi.mocked(mkdir).mockClear()
      vi.mocked(mkdir).mockResolvedValue(undefined)

      await tauriFilesystemApi.createDirectory('/test/desktop-mkdir')

      expect(vi.mocked(mkdir)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(mkdir)).toHaveBeenCalledWith('/test/desktop-mkdir', {
        recursive: true
      })
    })
  })

  describe('deletePath', () => {
    it('should successfully delete file', async () => {
      const result = await tauriFilesystemApi.deletePath('/test/file.txt')

      expect(result.success).toBe(true)
      expect(vi.mocked(remove)).toHaveBeenCalledWith('/test/file.txt', {
        recursive: false
      })
    })

    it('should recursively delete directory', async () => {
      const result = await tauriFilesystemApi.deletePath('/test/folder', {
        recursive: true
      })

      expect(result.success).toBe(true)
      expect(vi.mocked(remove)).toHaveBeenCalledWith('/test/folder', {
        recursive: true
      })
    })

    it('should handle errors', async () => {
      vi.mocked(remove).mockRejectedValue(new Error('Delete failed'))

      const result = await tauriFilesystemApi.deletePath('/test/file.txt')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('DELETE_ERROR')
      }
    })
  })

  describe('renameFile', () => {
    it('should successfully rename file', async () => {
      const result = await tauriFilesystemApi.renameFile('/test/old.txt', '/test/new.txt')

      expect(result.success).toBe(true)
      expect(vi.mocked(rename)).toHaveBeenCalledWith('/test/old.txt', '/test/new.txt')
    })

    it('should handle errors', async () => {
      vi.mocked(rename).mockRejectedValue(new Error('Rename failed'))

      const result = await tauriFilesystemApi.renameFile('/test/old.txt', '/test/new.txt')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('RENAME_ERROR')
      }
    })
  })

  describe('copyFile', () => {
    it('should successfully copy file', async () => {
      const result = await tauriFilesystemApi.copyFile('/test/src.bin', '/test/dest.bin')

      expect(result.success).toBe(true)
      expect(vi.mocked(copyFile)).toHaveBeenCalledWith('/test/src.bin', '/test/dest.bin')
    })

    it('should handle errors', async () => {
      vi.mocked(copyFile).mockRejectedValue(new Error('Copy failed'))

      const result = await tauriFilesystemApi.copyFile('/test/src.bin', '/test/dest.bin')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('COPY_ERROR')
      }
    })
  })

  describe('watchDirectory', () => {
    it('should successfully watch directory', async () => {
      const mockUnlisten = vi.fn()
      vi.mocked(watchImmediate).mockResolvedValue(mockUnlisten)

      const result = await tauriFilesystemApi.watchDirectory('/test')

      expect(result.success).toBe(true)
      expect(vi.mocked(watchImmediate)).toHaveBeenCalled()
    })

    it('should handle errors', async () => {
      vi.mocked(watchImmediate).mockRejectedValue(new Error('Watch failed'))

      const result = await tauriFilesystemApi.watchDirectory('/test')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('WATCH_ERROR')
      }
    })

    it('should return success if already watching', async () => {
      const mockUnlisten = vi.fn()
      vi.mocked(watchImmediate).mockResolvedValue(mockUnlisten)

      await tauriFilesystemApi.watchDirectory('/test')
      const result = await tauriFilesystemApi.watchDirectory('/test')

      expect(result.success).toBe(true)
      expect(vi.mocked(watchImmediate)).toHaveBeenCalledTimes(1)
    })
  })

  describe('unwatchDirectory', () => {
    it('should successfully unwatch directory', async () => {
      const mockUnlisten = vi.fn()
      vi.mocked(watchImmediate).mockResolvedValue(mockUnlisten)

      await tauriFilesystemApi.watchDirectory('/test')
      const result = await tauriFilesystemApi.unwatchDirectory('/test')

      expect(result.success).toBe(true)
      expect(mockUnlisten).toHaveBeenCalled()
    })

    it('should handle unwatching non-watched directory gracefully', async () => {
      const result = await tauriFilesystemApi.unwatchDirectory('/non-existent')

      expect(result.success).toBe(true)
    })

    it('should handle errors', async () => {
      const badUnlisten = () => {
        throw new Error('Unlisten failed')
      }
      vi.mocked(watchImmediate).mockResolvedValue(badUnlisten)

      await tauriFilesystemApi.watchDirectory('/test')
      const result = await tauriFilesystemApi.unwatchDirectory('/test')

      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.code).toBe('UNWATCH_ERROR')
      }
    })
  })

  describe('onFileChanged', () => {
    it('should return cleanup function', () => {
      const cleanup = tauriFilesystemApi.onFileChanged(vi.fn())

      expect(typeof cleanup).toBe('function')
    })

    it('should register callback for watched directories', async () => {
      const mockUnlisten = vi.fn()
      vi.mocked(watchImmediate).mockResolvedValue(mockUnlisten)

      const callback = vi.fn()
      await tauriFilesystemApi.watchDirectory('/test')
      const cleanupFirst = tauriFilesystemApi.onFileChanged(callback)

      const cleanup = tauriFilesystemApi.onFileChanged(callback)
      cleanupFirst()
      cleanup()
    })
  })

  describe('watch event dispatch (typed subscriptions, GH-539)', () => {
    // Captures the single callback handed to watchImmediate so tests can emit
    // raw notify-style events exactly as the Tauri plugin would.
    async function watchAndCapture(): Promise<(event: unknown) => void> {
      let captured: WatchCallback | null = null
      vi.mocked(watchImmediate).mockImplementation(async (_paths, callback) => {
        captured = callback as WatchCallback
        return vi.fn()
      })

      const result = await tauriFilesystemApi.watchDirectory('/test')
      expect(result.success).toBe(true)
      expect(captured).not.toBeNull()

      return (event: unknown) => {
        captured?.(event)
      }
    }

    it('routes create events only to onFileCreated subscribers', async () => {
      const emit = await watchAndCapture()
      const onChanged = vi.fn()
      const onCreated = vi.fn()
      const onDeleted = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(onChanged)
      const cleanupCreated = tauriFilesystemApi.onFileCreated(onCreated)
      const cleanupDeleted = tauriFilesystemApi.onFileDeleted(onDeleted)

      emit(notifyWatchEvents.createFile)

      expect(onCreated).toHaveBeenCalledTimes(1)
      expect(onCreated).toHaveBeenCalledWith({ type: 'add', path: '/test/new.txt' })
      expect(onChanged).not.toHaveBeenCalled()
      expect(onDeleted).not.toHaveBeenCalled()

      cleanupChanged()
      cleanupCreated()
      cleanupDeleted()
    })

    it('routes modify events only to onFileChanged subscribers', async () => {
      const emit = await watchAndCapture()
      const onChanged = vi.fn()
      const onCreated = vi.fn()
      const onDeleted = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(onChanged)
      const cleanupCreated = tauriFilesystemApi.onFileCreated(onCreated)
      const cleanupDeleted = tauriFilesystemApi.onFileDeleted(onDeleted)

      emit(notifyWatchEvents.modifyData)

      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledWith({ type: 'change', path: '/test/saved.txt' })
      expect(onCreated).not.toHaveBeenCalled()
      expect(onDeleted).not.toHaveBeenCalled()

      cleanupChanged()
      cleanupCreated()
      cleanupDeleted()
    })

    it('routes remove events only to onFileDeleted subscribers', async () => {
      const emit = await watchAndCapture()
      const onChanged = vi.fn()
      const onCreated = vi.fn()
      const onDeleted = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(onChanged)
      const cleanupCreated = tauriFilesystemApi.onFileCreated(onCreated)
      const cleanupDeleted = tauriFilesystemApi.onFileDeleted(onDeleted)

      emit(notifyWatchEvents.removeFile)

      expect(onDeleted).toHaveBeenCalledTimes(1)
      expect(onDeleted).toHaveBeenCalledWith({ type: 'unlink', path: '/test/gone.txt' })
      expect(onChanged).not.toHaveBeenCalled()
      expect(onCreated).not.toHaveBeenCalled()

      cleanupChanged()
      cleanupCreated()
      cleanupDeleted()
    })

    function subscribeToAllTypes(callback: (event: unknown) => void): () => void {
      const cleanups = [
        tauriFilesystemApi.onFileChanged(callback),
        tauriFilesystemApi.onFileCreated(callback),
        tauriFilesystemApi.onFileDeleted(callback)
      ]
      return () => {
        for (const cleanup of cleanups) cleanup()
      }
    }

    it.each([
      ['createFile', { type: 'add', path: '/test/new.txt' }],
      ['createAny', { type: 'add', path: '/test/new.txt' }],
      ['modifyData', { type: 'change', path: '/test/saved.txt' }],
      ['modifyMetadata', { type: 'change', path: '/test/saved.txt' }],
      ['removeFile', { type: 'unlink', path: '/test/gone.txt' }],
      ['removeAny', { type: 'unlink', path: '/test/gone.txt' }],
      ['renameFrom', { type: 'unlink', path: '/test/old.txt' }],
      ['renameTo', { type: 'add', path: '/test/renamed.txt' }],
      ['renameAny', { type: 'change', path: '/test/renamed.txt' }],
      ['any', { type: 'change', path: '/test/open.md' }],
      ['other', { type: 'change', path: '/test/open.md' }]
    ] as const)('dispatches a real %s event as %o', async (name, expected) => {
      const emit = await watchAndCapture()
      const received = vi.fn()
      const cleanup = subscribeToAllTypes(received)

      emit(notifyWatchEvents[name])

      expect(received.mock.calls).toEqual([[expected]])
      cleanup()
    })

    it('reports an inotify rename as one unlink of the old path and one add of the new path', async () => {
      const emit = await watchAndCapture()
      const received = vi.fn()
      const cleanup = subscribeToAllTypes(received)

      emit(notifyWatchEvents.renameFrom)
      emit(notifyWatchEvents.renameTo)
      emit(notifyWatchEvents.renameBoth)

      expect(received.mock.calls).toEqual([
        [{ type: 'unlink', path: '/test/old.txt' }],
        [{ type: 'add', path: '/test/renamed.txt' }]
      ])
      cleanup()
    })

    it('drops access events so a file read never reports a change', async () => {
      // An open editor tab reloads by reading the file; if that read came back
      // as a change the tab would reload again and spin forever.
      const emit = await watchAndCapture()
      const onChanged = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(onChanged)

      emit(notifyWatchEvents.accessOpenAny)
      emit(notifyWatchEvents.accessCloseRead)
      emit(notifyWatchEvents.accessCloseWrite)
      emit(notifyWatchEvents.accessAny)
      expect(onChanged).not.toHaveBeenCalled()

      emit(notifyWatchEvents.any)
      expect(onChanged).toHaveBeenCalledTimes(1)
      expect(onChanged).toHaveBeenCalledWith({ type: 'change', path: '/test/open.md' })

      cleanupChanged()
    })

    it('fires a callback subscribed for all types exactly once per event', async () => {
      // Mirrors callers that pass one function to all three subscriptions
      // (e.g. use-composer-mentions cache invalidation).
      const emit = await watchAndCapture()
      const invalidate = vi.fn()
      const cleanups = [
        tauriFilesystemApi.onFileChanged(invalidate),
        tauriFilesystemApi.onFileCreated(invalidate),
        tauriFilesystemApi.onFileDeleted(invalidate)
      ]

      emit(notifyWatchEvents.createFile)
      emit(notifyWatchEvents.modifyData)
      emit(notifyWatchEvents.removeFile)

      expect(invalidate).toHaveBeenCalledTimes(3)
      expect(invalidate.mock.calls.map((call) => call[0].type)).toEqual(['add', 'change', 'unlink'])

      for (const cleanup of cleanups) cleanup()
    })

    it('stops dispatching to a callback after its subscription cleanup runs', async () => {
      const emit = await watchAndCapture()
      const onChanged = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(onChanged)

      emit(notifyWatchEvents.modifyData)
      expect(onChanged).toHaveBeenCalledTimes(1)

      cleanupChanged()
      emit(notifyWatchEvents.modifyData)
      emit(notifyWatchEvents.createFile)
      emit(notifyWatchEvents.removeFile)

      expect(onChanged).toHaveBeenCalledTimes(1)
    })

    it('keeps other event types when only one subscription is cleaned up', async () => {
      const emit = await watchAndCapture()
      const shared = vi.fn()
      const cleanupChanged = tauriFilesystemApi.onFileChanged(shared)
      const cleanupCreated = tauriFilesystemApi.onFileCreated(shared)

      cleanupChanged()

      emit(notifyWatchEvents.modifyData)
      emit(notifyWatchEvents.createFile)

      expect(shared).toHaveBeenCalledTimes(1)
      expect(shared).toHaveBeenCalledWith({ type: 'add', path: '/test/new.txt' })

      cleanupCreated()
    })
  })

  describe('watch lifecycle races (#134)', () => {
    it('shares one in-flight host watch for concurrent same-path calls', async () => {
      const pending = Promise.withResolvers<() => void>()
      const unlisten = vi.fn()
      vi.mocked(watchImmediate).mockImplementation(() => pending.promise)

      const first = tauriFilesystemApi.watchDirectory('/test')
      const second = tauriFilesystemApi.watchDirectory('/test')
      expect(vi.mocked(watchImmediate)).toHaveBeenCalledTimes(1)

      pending.resolve(unlisten)
      const results = await Promise.all([first, second])
      expect(results.map((result) => result.success)).toEqual([true, true])

      await tauriFilesystemApi.unwatchDirectory('/test')
      expect(unlisten).toHaveBeenCalledTimes(1)
    })

    it('cancels a pending watch, releases only its late handle, and leaves a newer watch intact', async () => {
      const first = Promise.withResolvers<() => void>()
      const second = Promise.withResolvers<() => void>()
      let calls = 0
      vi.mocked(watchImmediate).mockImplementation(() => {
        calls += 1
        return calls === 1 ? first.promise : second.promise
      })

      const oldWatch = tauriFilesystemApi.watchDirectory('/test')
      const cancel = await tauriFilesystemApi.unwatchDirectory('/test')
      expect(cancel.success).toBe(true)

      const newWatch = tauriFilesystemApi.watchDirectory('/test')
      expect(vi.mocked(watchImmediate)).toHaveBeenCalledTimes(2)
      const newUnlisten = vi.fn()
      second.resolve(newUnlisten)
      expect((await newWatch).success).toBe(true)

      const oldUnlisten = vi.fn()
      first.resolve(oldUnlisten)
      expect((await oldWatch).success).toBe(true)
      expect(oldUnlisten).toHaveBeenCalledTimes(1)

      await tauriFilesystemApi.unwatchDirectory('/test')
      expect(newUnlisten).toHaveBeenCalledTimes(1)
      expect(oldUnlisten).toHaveBeenCalledTimes(1)
    })

    it('a canceled pending watch that later rejects does not disturb a newer same-path watch', async () => {
      const first = Promise.withResolvers<() => void>()
      const second = Promise.withResolvers<() => void>()
      let calls = 0
      vi.mocked(watchImmediate).mockImplementation(() => {
        calls += 1
        return calls === 1 ? first.promise : second.promise
      })

      const oldWatch = tauriFilesystemApi.watchDirectory('/test')
      await tauriFilesystemApi.unwatchDirectory('/test')
      const newWatch = tauriFilesystemApi.watchDirectory('/test')
      first.reject(new Error('old watch refused'))
      const oldResult = await oldWatch
      expect(oldResult.success).toBe(false)

      const newUnlisten = vi.fn()
      second.resolve(newUnlisten)
      expect((await newWatch).success).toBe(true)
      await tauriFilesystemApi.unwatchDirectory('/test')
      expect(newUnlisten).toHaveBeenCalledTimes(1)
    })

    it('drops old watcher events across A→B→A and preserves callback cleanup on unmount/rewatch', async () => {
      const callbacks: WatchCallback[] = []
      const handles = [vi.fn(), vi.fn(), vi.fn()]
      let calls = 0
      vi.mocked(watchImmediate).mockImplementation(async (_paths, callback) => {
        callbacks.push(callback as WatchCallback)
        return handles[calls++]
      })
      const received = vi.fn()
      const cleanup = tauriFilesystemApi.onFileChanged(received)

      await tauriFilesystemApi.watchDirectory('/a')
      await tauriFilesystemApi.unwatchDirectory('/a') // unmount A
      await tauriFilesystemApi.watchDirectory('/b')
      await tauriFilesystemApi.unwatchDirectory('/b')
      await tauriFilesystemApi.watchDirectory('/a') // rewatch A

      // Old A and B handles can still fire before their unlisten completes;
      // neither may reach the new A subscription/global listeners.
      callbacks[0](notifyWatchEvents.modifyData)
      callbacks[1](notifyWatchEvents.modifyData)
      expect(received).not.toHaveBeenCalled()

      callbacks[2](notifyWatchEvents.modifyData)
      expect(received).toHaveBeenCalledTimes(1)
      cleanup()
      callbacks[2](notifyWatchEvents.modifyData)
      expect(received).toHaveBeenCalledTimes(1)

      const later = vi.fn()
      const cleanupLater = tauriFilesystemApi.onFileChanged(later)
      callbacks[2](notifyWatchEvents.modifyData)
      expect(later).toHaveBeenCalledTimes(1)
      cleanupLater()
      await tauriFilesystemApi.unwatchDirectory('/a')
      callbacks[2](notifyWatchEvents.modifyData)
      expect(later).toHaveBeenCalledTimes(1)
      expect(handles[0]).toHaveBeenCalledTimes(1)
      expect(handles[1]).toHaveBeenCalledTimes(1)
      expect(handles[2]).toHaveBeenCalledTimes(1)
    })

    it('shares a refused in-flight watch among concurrent callers and allows a retry', async () => {
      const retryUnlisten = vi.fn()
      vi.mocked(watchImmediate)
        .mockRejectedValueOnce(new Error('Watch failed'))
        .mockResolvedValueOnce(retryUnlisten)

      const [first, second] = await Promise.all([
        tauriFilesystemApi.watchDirectory('/test'),
        tauriFilesystemApi.watchDirectory('/test')
      ])
      expect(first.success).toBe(false)
      expect(second.success).toBe(false)
      expect(vi.mocked(watchImmediate)).toHaveBeenCalledTimes(1)

      const retried = await tauriFilesystemApi.watchDirectory('/test')
      expect(retried.success).toBe(true)
      expect(vi.mocked(watchImmediate)).toHaveBeenCalledTimes(2)
      await tauriFilesystemApi.unwatchDirectory('/test')
      expect(retryUnlisten).toHaveBeenCalledTimes(1)
    })
  })

  describe('desktop directory-watch ownership', () => {
    const shared = '/repo'
    const owners = [
      ROOT_DIRECTORY_WATCH_OWNER,
      EXPLORER_DIRECTORY_WATCH_OWNER,
      editorDirectoryWatchOwner('/repo/notes.md')
    ]
    const watchAs = (owner: string, dirPath: string) =>
      withDirectoryWatchOwner(owner, () => tauriFilesystemApi.watchDirectory(dirPath))
    const unwatchAs = (owner: string, dirPath: string) =>
      withDirectoryWatchOwner(owner, () => tauriFilesystemApi.unwatchDirectory(dirPath))

    it('shares one host watcher across root/explorer/editor owners and stops only at the last release', async () => {
      let callback: WatchCallback | null = null
      const unlisten = vi.fn()
      vi.mocked(watchImmediate).mockImplementation(async (_paths, cb) => {
        callback = cb as WatchCallback
        return unlisten
      })
      const received = vi.fn()
      const cleanup = tauriFilesystemApi.onFileChanged(received)

      for (const owner of owners) {
        expect((await watchAs(owner, shared)).success).toBe(true)
      }
      expect(watchImmediate).toHaveBeenCalledTimes(1)
      // Same owner re-acquiring is idempotent.
      expect((await watchAs(owners[0], shared)).success).toBe(true)
      expect(watchImmediate).toHaveBeenCalledTimes(1)

      callback?.(notifyWatchEvents.modifyData)
      expect(received).toHaveBeenCalledTimes(1)

      // Repeated release of one owner is a no-op and never stops the others.
      await unwatchAs(owners[0], shared)
      await unwatchAs(owners[0], shared)
      expect(unlisten).not.toHaveBeenCalled()
      await unwatchAs(owners[1], shared)
      expect(unlisten).not.toHaveBeenCalled()
      callback?.(notifyWatchEvents.modifyData)
      expect(received).toHaveBeenCalledTimes(2)

      await unwatchAs(owners[2], shared)
      expect(unlisten).toHaveBeenCalledTimes(1)
      // A stale handle firing after the final release cannot dispatch.
      callback?.(notifyWatchEvents.modifyData)
      expect(received).toHaveBeenCalledTimes(2)
      cleanup()
    })

    it('keeps a shared pending registration alive until the last owner cancels, releasing only its late handle', async () => {
      const first = Promise.withResolvers<() => void>()
      const second = Promise.withResolvers<() => void>()
      let calls = 0
      vi.mocked(watchImmediate).mockImplementation(() => {
        calls += 1
        return calls === 1 ? first.promise : second.promise
      })

      const rootWatch = watchAs(owners[0], shared)
      const treeWatch = watchAs(owners[1], shared)
      expect(watchImmediate).toHaveBeenCalledTimes(1)
      await unwatchAs(owners[0], shared)
      expect(watchImmediate).toHaveBeenCalledTimes(1)
      const editorWatch = watchAs(owners[2], shared)
      expect(watchImmediate).toHaveBeenCalledTimes(1)
      await unwatchAs(owners[1], shared)
      // The editor owner still waits on the same pending registration.
      expect(watchImmediate).toHaveBeenCalledTimes(1)
      await unwatchAs(owners[2], shared) // last owner cancels

      const replacement = watchAs(owners[0], shared)
      expect(watchImmediate).toHaveBeenCalledTimes(2)
      const oldUnlisten = vi.fn()
      first.resolve(oldUnlisten)
      const oldResults = await Promise.all([rootWatch, treeWatch, editorWatch])
      expect(oldResults.map((result) => result.success)).toEqual([true, true, true])
      expect(oldUnlisten).toHaveBeenCalledTimes(1)

      const newUnlisten = vi.fn()
      second.resolve(newUnlisten)
      expect((await replacement).success).toBe(true)
      await unwatchAs(owners[0], shared)
      expect(newUnlisten).toHaveBeenCalledTimes(1)
    })

    it('clears owner claims after a refused shared registration so the same owner can retry', async () => {
      const retryUnlisten = vi.fn()
      vi.mocked(watchImmediate)
        .mockRejectedValueOnce(new Error('Watch failed'))
        .mockResolvedValueOnce(retryUnlisten)

      const [first, second] = await Promise.all([
        watchAs(owners[0], shared),
        watchAs(owners[1], shared)
      ])
      expect(first.success).toBe(false)
      expect(second.success).toBe(false)
      expect(watchImmediate).toHaveBeenCalledTimes(1)

      const retried = await watchAs(owners[0], shared)
      expect(retried.success).toBe(true)
      expect(watchImmediate).toHaveBeenCalledTimes(2)
      await unwatchAs(owners[0], shared)
      expect(retryUnlisten).toHaveBeenCalledTimes(1)
      // The failed second owner does not own the retried watcher.
      await unwatchAs(owners[1], shared)
      expect(retryUnlisten).toHaveBeenCalledTimes(1)
    })

    it('releases only orphaned explorer owners and keeps root/editor holders on the same path', async () => {
      const oldHandles = [vi.fn(), vi.fn()]
      let calls = 0
      vi.mocked(watchImmediate).mockImplementation(async () => oldHandles[calls++])
      const old = '/old-root'
      const keep = '/keep-root'
      await watchAs(EXPLORER_DIRECTORY_WATCH_OWNER, old)
      await watchAs(ROOT_DIRECTORY_WATCH_OWNER, old)
      await watchAs(editorDirectoryWatchOwner('/old-root/notes.md'), old)
      await watchAs(EXPLORER_DIRECTORY_WATCH_OWNER, keep)
      expect(watchImmediate).toHaveBeenCalledTimes(2)

      releaseOrphanedDesktopDirectoryWatches(EXPLORER_DIRECTORY_WATCH_OWNER, keep)
      // Explorer released old, but root + editor owners keep old alive.
      expect(oldHandles[0]).not.toHaveBeenCalled()
      await unwatchAs(ROOT_DIRECTORY_WATCH_OWNER, old)
      expect(oldHandles[0]).not.toHaveBeenCalled()
      await unwatchAs(editorDirectoryWatchOwner('/old-root/notes.md'), old)
      expect(oldHandles[0]).toHaveBeenCalledTimes(1)
      // The incoming keep path's explorer owner was preserved.
      expect(oldHandles[1]).not.toHaveBeenCalled()
      await unwatchAs(EXPLORER_DIRECTORY_WATCH_OWNER, keep)
      expect(oldHandles[1]).toHaveBeenCalledTimes(1)
    })
  })
})
