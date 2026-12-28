/**
 * createBackup against a real temp directory. The plugin-fs stand-ins mirror
 * tauri-plugin-fs 2.5.1: `mkdir` is `DirBuilder` (recursive only when asked,
 * so an existing path succeeds only with `recursive`), `remove` with
 * `recursive` unlinks a symlink instead of following it, and `readDir` reports
 * a link as `isSymlink`. The failure-path delete must only ever remove the
 * folder the failing attempt created.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { copyFile, mkdir, readDir, remove, writeTextFile } from '@tauri-apps/plugin-fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({
  appData: '',
  failCopyOf: '',
  mkdirErrors: [] as Array<{ path: string; recursive: boolean; error: string }>
}))

vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: vi.fn(async () => harness.appData)
}))

vi.mock('@tauri-apps/plugin-store', () => ({
  Store: {
    load: vi.fn(async () => ({
      get: vi.fn(async () => undefined),
      set: vi.fn(async () => {}),
      save: vi.fn(async () => {})
    }))
  }
}))

vi.mock('@tauri-apps/plugin-fs', async () => {
  const nodeFs = await import('node:fs')
  const nodePath = await import('node:path')
  return {
    readDir: vi.fn(async (dir: string) =>
      nodeFs.readdirSync(dir, { withFileTypes: true }).map((d) => ({
        name: d.name,
        isDirectory: d.isDirectory(),
        isFile: d.isFile(),
        isSymlink: d.isSymbolicLink()
      }))
    ),
    copyFile: vi.fn(async (src: string, dest: string) => {
      if (nodePath.basename(src) === harness.failCopyOf) {
        throw `failed to open file at path: ${src} with error: Permission denied (os error 13)`
      }
      nodeFs.copyFileSync(src, dest)
    }),
    mkdir: vi.fn(async (dir: string, options?: { recursive?: boolean }) => {
      const recursive = options?.recursive ?? false
      try {
        nodeFs.mkdirSync(dir, { recursive })
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        harness.mkdirErrors.push({ path: dir, recursive, error: detail })
        throw `failed to create directory at path: ${dir} with error: ${detail}`
      }
    }),
    remove: vi.fn(async (target: string, options?: { recursive?: boolean }) => {
      const meta = nodeFs.lstatSync(target)
      if (meta.isFile() || meta.isSymbolicLink()) nodeFs.unlinkSync(target)
      else if (options?.recursive) nodeFs.rmSync(target, { recursive: true })
      else nodeFs.rmdirSync(target)
    }),
    writeTextFile: vi.fn(async (file: string, text: string) => nodeFs.writeFileSync(file, text)),
    readTextFile: vi.fn(async (file: string) => nodeFs.readFileSync(file, 'utf8')),
    stat: vi.fn(async (file: string) => ({ size: nodeFs.statSync(file).size })),
    rename: vi.fn(async (from: string, to: string) => nodeFs.renameSync(from, to))
  }
})

vi.mock('../log-api', () => ({
  logFrontendError: vi.fn(async () => {})
}))

import { _resetBackupStateForTesting, BackupErrorCodes, createBackup } from '../tauri-backup-api'

const BACKUP_ID = 1_800_000_000_000

function tree(root: string): string[] {
  if (!fs.existsSync(root)) return []
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .map((d) => path.relative(root, path.join(d.parentPath, d.name)).replaceAll(path.sep, '/'))
    .sort()
}

function normalizedPathKey(target: string): string {
  return path.resolve(target).replaceAll('\\', '/').toLowerCase()
}

/**
 * Windows directory junctions are reported as links by the parent directory's
 * Dirent (`isSymbolicLink()`), while Bun's `lstatSync` treats the junction as a
 * directory. Resolve the real target as well so before/after checks verify both
 * link identity and the exact destination.
 */
function readWindowsLinkState(parentDir: string, name: string, linkPath: string) {
  const entry = fs
    .readdirSync(parentDir, { withFileTypes: true })
    .find((candidate) => candidate.name === name)
  if (!entry) throw new Error(`missing fixture link entry: ${linkPath}`)
  return {
    isSymbolicLink: entry.isSymbolicLink(),
    target: normalizedPathKey(fs.realpathSync.native(linkPath))
  }
}

describe('createBackup failure cleanup on a real filesystem', () => {
  let sandbox: string
  let backups: string

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'termul-backup-'))
    harness.appData = path.join(sandbox, 'appdata')
    harness.failCopyOf = 'unreadable.txt'
    harness.mkdirErrors.length = 0
    backups = path.join(harness.appData, 'backups')
    fs.mkdirSync(path.join(harness.appData, 'projects'), { recursive: true })
    fs.writeFileSync(path.join(harness.appData, 'settings.json'), '{}')
    fs.writeFileSync(path.join(harness.appData, 'projects', 'a.json'), '{"a":1}')
    fs.writeFileSync(path.join(harness.appData, 'unreadable.txt'), 'secret')
    vi.spyOn(Date, 'now').mockReturnValue(BACKUP_ID)
    _resetBackupStateForTesting()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(sandbox, { recursive: true, force: true })
  })

  it('removes only the folder the failed attempt created', async () => {
    fs.mkdirSync(path.join(backups, '1700000000000'), { recursive: true })
    fs.writeFileSync(path.join(backups, '1700000000000', 'backup-info.json'), '{}')
    const appDataBefore = tree(harness.appData)

    const result = await createBackup()

    expect(result.success).toBe(false)
    expect(tree(backups)).toEqual(['1700000000000', '1700000000000/backup-info.json'])
    expect(tree(harness.appData)).toEqual(appDataBefore)
  })

  it('leaves an existing backup with the same id untouched', async () => {
    const existing = path.join(backups, String(BACKUP_ID))
    fs.mkdirSync(existing, { recursive: true })
    fs.writeFileSync(path.join(existing, 'backup-info.json'), '{"id":"existing"}')
    fs.writeFileSync(path.join(existing, 'settings.json'), '{"old":true}')

    const result = await createBackup()

    expect(result.success).toBe(false)
    expect(tree(existing)).toEqual(['backup-info.json', 'settings.json'])
    expect(fs.readFileSync(path.join(existing, 'backup-info.json'), 'utf8')).toBe(
      '{"id":"existing"}'
    )
  })

  it('does not write through or delete a link sitting at the backup path', async () => {
    const outside = path.join(sandbox, 'elsewhere')
    const keepFile = path.join(outside, 'keep.txt')
    const backupLink = path.join(backups, String(BACKUP_ID))
    fs.mkdirSync(outside)
    fs.writeFileSync(keepFile, 'keep')
    fs.mkdirSync(backups, { recursive: true })
    // Windows needs the directory-junction form for an unprivileged link; it
    // is a real junction (PowerShell LinkType=Junction) even though Bun's
    // lstatSync reports it as a directory. Verify it through the parent
    // directory's Dirent and resolved target instead.
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    fs.symlinkSync(outside, backupLink, linkType)

    const windowsLinkBefore =
      process.platform === 'win32'
        ? readWindowsLinkState(backups, String(BACKUP_ID), backupLink)
        : null
    if (windowsLinkBefore) {
      expect(windowsLinkBefore.isSymbolicLink).toBe(true)
      expect(windowsLinkBefore.target).toBe(normalizedPathKey(outside))
    }
    const outsideBefore = tree(outside)
    const keepBefore = fs.readFileSync(keepFile, 'utf8')

    // Disable the simulated copy failure so success:false can only come from
    // the non-recursive mkdir rejecting the existing junction before copying.
    harness.failCopyOf = ''
    harness.mkdirErrors.length = 0
    vi.mocked(mkdir).mockClear()
    vi.mocked(copyFile).mockClear()
    vi.mocked(readDir).mockClear()
    vi.mocked(remove).mockClear()
    vi.mocked(writeTextFile).mockClear()

    const result = await createBackup()

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.code).toBe(BackupErrorCodes.BACKUP_FAILED)
      expect(result.error).toContain('failed to create directory')
      expect(result.error).toMatch(/EEXIST|already exists/i)
    }
    expect(tree(outside)).toEqual(outsideBefore)
    expect(fs.readFileSync(keepFile, 'utf8')).toBe(keepBefore)
    expect(fs.readdirSync(backups)).toEqual([String(BACKUP_ID)])
    expect(vi.mocked(copyFile)).not.toHaveBeenCalled()
    expect(vi.mocked(remove)).not.toHaveBeenCalled()
    expect(vi.mocked(readDir)).not.toHaveBeenCalled()
    expect(vi.mocked(writeTextFile)).not.toHaveBeenCalled()
    expect(harness.mkdirErrors).toEqual([
      expect.objectContaining({
        recursive: false,
        error: expect.stringMatching(/EEXIST|already exists/i)
      })
    ])
    expect(normalizedPathKey(harness.mkdirErrors[0]?.path ?? '')).toBe(
      normalizedPathKey(backupLink)
    )
    const mkdirCalls = vi.mocked(mkdir).mock.calls
    expect(
      mkdirCalls.some(
        ([dir, options]) =>
          normalizedPathKey(String(dir)) === normalizedPathKey(backups) &&
          options?.recursive === true
      )
    ).toBe(true)
    expect(
      mkdirCalls.some(
        ([dir, options]) =>
          normalizedPathKey(String(dir)) === normalizedPathKey(backupLink) && options === undefined
      )
    ).toBe(true)

    if (process.platform === 'win32') {
      const linkAfter = readWindowsLinkState(backups, String(BACKUP_ID), backupLink)
      expect(linkAfter.isSymbolicLink).toBe(true)
      expect(linkAfter.target).toBe(normalizedPathKey(outside))
      expect(linkAfter).toEqual(windowsLinkBefore)
      expect(fs.readFileSync(path.join(backupLink, 'keep.txt'), 'utf8')).toBe(keepBefore)
    } else {
      expect(fs.lstatSync(path.join(backups, String(BACKUP_ID))).isSymbolicLink()).toBe(true)
    }
  })

  it('keeps a successful backup and its contents', async () => {
    harness.failCopyOf = ''

    const result = await createBackup()

    expect(result.success).toBe(true)
    expect(tree(path.join(backups, String(BACKUP_ID)))).toEqual([
      'backup-info.json',
      'projects',
      'projects/a.json',
      'settings.json',
      'unreadable.txt'
    ])
  })
})
