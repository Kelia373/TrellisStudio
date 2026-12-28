import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chatLinkDisplayPath,
  openChatLocalTargetInFileManager,
  openResolvedChatLocalFile,
  resolveChatLocalLink
} from './chat-link-actions'

const mocks = vi.hoisted(() => ({
  getFileInfo: vi.fn(),
  readFile: vi.fn(),
  grantFsScope: vi.fn(),
  revealInFileManager: vi.fn(),
  openWithExternalApp: vi.fn(),
  openFile: vi.fn(),
  updateCursorPosition: vi.fn(),
  addEditorTab: vi.fn(),
  openFiles: new Map<string, unknown>()
}))

vi.mock('@/lib/api', () => ({
  filesystemApi: {
    getFileInfo: mocks.getFileInfo,
    readFile: mocks.readFile,
    grantFsScope: mocks.grantFsScope
  },
  openerApi: {
    revealInFileManager: mocks.revealInFileManager,
    openWithExternalApp: mocks.openWithExternalApp
  }
}))

vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => ({
      openFiles: mocks.openFiles,
      openFile: mocks.openFile,
      updateCursorPosition: mocks.updateCursorPosition
    })
  }
}))

vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => ({ addEditorTab: mocks.addEditorTab }) }
}))

const WORKSPACE = 'F:/workspace/worktrees/TrellisStudio/trellis-98-integration'
const BOT_CWD =
  'C:/Users/Administrator/AppData/Roaming/com.trellis-studio.app.dev/bots/minimaxbot-2'

function fileInfo(path: string, type: 'file' | 'directory' = 'file') {
  return {
    success: true,
    data: { path, size: 10, modifiedAt: 1, type, isReadOnly: false, isBinary: false }
  }
}

beforeEach(() => {
  for (const mock of [
    mocks.getFileInfo,
    mocks.readFile,
    mocks.grantFsScope,
    mocks.revealInFileManager,
    mocks.openWithExternalApp,
    mocks.openFile,
    mocks.updateCursorPosition,
    mocks.addEditorTab
  ]) {
    mock.mockReset()
  }
  mocks.grantFsScope.mockResolvedValue({ success: true, data: { granted: [], failed: [] } })
  mocks.openFile.mockImplementation(async (path: string) => {
    mocks.openFiles.set(path, { kind: 'text' })
  })
  mocks.openFiles.clear()
})

describe('resolveChatLocalLink', () => {
  it('resolves a backslash Windows absolute file with a :line suffix outside the bot cwd', async () => {
    mocks.getFileInfo.mockResolvedValue(fileInfo(`${WORKSPACE}/README.md`))

    const result = await resolveChatLocalLink(
      `F:\\workspace\\worktrees\\TrellisStudio\\trellis-98-integration\\README.md:7`,
      { cwd: BOT_CWD }
    )

    expect(result).toEqual({
      ok: true,
      kind: 'file',
      path: `${WORKSPACE}/README.md`,
      line: 7
    })
    expect(mocks.getFileInfo).toHaveBeenCalledWith(`${WORKSPACE}/README.md`)
    expect(mocks.grantFsScope).not.toHaveBeenCalled()
  })

  it.each([
    [`F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md#L7`, 7],
    [`F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md#L5-L7`, 5],
    [`F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md:7`, 7]
  ])('resolves forward-slash Windows path %s at line %s', async (raw, line) => {
    mocks.getFileInfo.mockResolvedValue(fileInfo(`${WORKSPACE}/README.md`))

    const result = await resolveChatLocalLink(raw, { cwd: BOT_CWD })

    expect(result).toEqual({
      ok: true,
      kind: 'file',
      path: `${WORKSPACE}/README.md`,
      line
    })
  })

  it.each([
    [`file:///F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md`, 0],
    [`file:///F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md#L7`, 7],
    [`file://localhost/F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md`, 0]
  ])('resolves file URL %s', async (raw, line) => {
    mocks.getFileInfo.mockResolvedValue(fileInfo(`${WORKSPACE}/README.md`))

    const result = await resolveChatLocalLink(raw, { cwd: BOT_CWD })

    expect(result).toEqual({
      ok: true,
      kind: 'file',
      path: `${WORKSPACE}/README.md`,
      ...(line ? { line } : {})
    })
  })

  it('classifies a real directory outside the workspace as a directory, not a file', async () => {
    mocks.getFileInfo.mockResolvedValue(fileInfo(WORKSPACE, 'directory'))

    const result = await resolveChatLocalLink(WORKSPACE, { cwd: BOT_CWD })

    expect(result).toEqual({ ok: true, kind: 'directory', path: WORKSPACE })
  })

  it('grants the clicked file folder scope once when desktop plugin-fs denies F:', async () => {
    mocks.getFileInfo
      .mockResolvedValueOnce({
        success: false,
        error: `forbidden path: ${WORKSPACE}/README.md, maybe it is not allowed on the scope`,
        code: 'STAT_ERROR'
      })
      .mockResolvedValueOnce(fileInfo(`${WORKSPACE}/README.md`))

    const result = await resolveChatLocalLink(`${WORKSPACE}/README.md`, { cwd: BOT_CWD })

    expect(result).toEqual({ ok: true, kind: 'file', path: `${WORKSPACE}/README.md` })
    expect(mocks.grantFsScope).toHaveBeenCalledTimes(1)
    expect(mocks.grantFsScope).toHaveBeenCalledWith([WORKSPACE])
    expect(mocks.getFileInfo).toHaveBeenCalledTimes(2)
  })

  it('verifies a FORBIDDEN /fs/info candidate via /fs/read (web remote)', async () => {
    mocks.getFileInfo.mockResolvedValue({
      success: false,
      error: 'loopback only',
      code: 'FORBIDDEN'
    })
    mocks.readFile.mockResolvedValueOnce({ success: true, data: { content: 'x' } })

    const result = await resolveChatLocalLink('/etc/hosts', { cwd: BOT_CWD })

    expect(result).toEqual({ ok: true, kind: 'file', path: '/etc/hosts' })
    expect(mocks.readFile).toHaveBeenCalledWith('/etc/hosts')
  })

  it('classifies a directory reached through the FORBIDDEN read fallback', async () => {
    mocks.getFileInfo.mockResolvedValue({
      success: false,
      error: 'loopback only',
      code: 'FORBIDDEN'
    })
    mocks.readFile.mockResolvedValueOnce({
      success: false,
      error: 'cannot read a directory as a file',
      code: 'READ_ERROR'
    })

    const result = await resolveChatLocalLink('/workspace', { cwd: BOT_CWD })

    expect(result).toEqual({ ok: true, kind: 'directory', path: '/workspace' })
  })

  it('still resolves relative paths inside the session workspace', async () => {
    mocks.getFileInfo.mockResolvedValue(fileInfo(`${BOT_CWD}/SOUL.md`))

    const result = await resolveChatLocalLink('SOUL.md:3', { cwd: BOT_CWD })

    expect(result).toEqual({ ok: true, kind: 'file', path: `${BOT_CWD}/SOUL.md`, line: 3 })
    expect(mocks.getFileInfo).toHaveBeenCalledWith(`${BOT_CWD}/SOUL.md`)
  })

  it('keeps rejecting relative paths that escape the allowed roots', async () => {
    const result = await resolveChatLocalLink('../../outside.ts', {
      cwd: '/repo/apps/termul',
      projectRoot: '/repo/apps/termul'
    })

    expect(result).toMatchObject({ ok: false, reason: 'not-found' })
    expect(mocks.getFileInfo).not.toHaveBeenCalled()
  })

  it('reports a missing path without crashing', async () => {
    mocks.getFileInfo.mockResolvedValue({
      success: false,
      error: 'No such file or directory (os error 2)',
      code: 'STAT_ERROR'
    })

    const result = await resolveChatLocalLink(`${WORKSPACE}/missing.md`, { cwd: BOT_CWD })

    expect(result).toMatchObject({ ok: false, reason: 'not-found' })
  })
})

describe('chat local link opening and explorer actions', () => {
  it('opens a resolved file in the editor at its line and adds a workspace tab', async () => {
    const target = {
      ok: true as const,
      kind: 'file' as const,
      path: `${WORKSPACE}/README.md`,
      line: 7,
      column: 2
    }

    const result = await openResolvedChatLocalFile(target)

    expect(result).toEqual({ ok: true })
    expect(mocks.openFile).toHaveBeenCalledWith(`${WORKSPACE}/README.md`)
    expect(mocks.updateCursorPosition).toHaveBeenCalledWith(`${WORKSPACE}/README.md`, 7, 2)
    expect(mocks.addEditorTab).toHaveBeenCalledWith(`${WORKSPACE}/README.md`)
  })

  it('never passes a directory to openFile', async () => {
    const result = await openResolvedChatLocalFile({
      ok: true,
      kind: 'directory',
      path: WORKSPACE
    })

    expect(result).toMatchObject({ ok: false, reason: 'not-file' })
    expect(mocks.openFile).not.toHaveBeenCalled()
    expect(mocks.addEditorTab).not.toHaveBeenCalled()
  })

  it('reveals files and opens directories through the native file-manager reveal', async () => {
    mocks.revealInFileManager.mockResolvedValue({ success: true, data: undefined })

    await openChatLocalTargetInFileManager({
      ok: true,
      kind: 'file',
      path: `${WORKSPACE}/README.md`
    })
    await openChatLocalTargetInFileManager({
      ok: true,
      kind: 'directory',
      path: WORKSPACE
    })

    expect(mocks.revealInFileManager).toHaveBeenNthCalledWith(1, `${WORKSPACE}/README.md`)
    expect(mocks.revealInFileManager).toHaveBeenNthCalledWith(2, WORKSPACE)
    expect(mocks.openWithExternalApp).not.toHaveBeenCalled()
  })
})

describe('chatLinkDisplayPath', () => {
  it('shows the full normalized local path without line suffix', () => {
    expect(chatLinkDisplayPath(`F:\\workspace\\README.md:7`)).toBe('F:/workspace/README.md')
    expect(chatLinkDisplayPath(`file:///F:/workspace/README.md#L7`)).toBe('F:/workspace/README.md')
    expect(chatLinkDisplayPath('src/App.tsx:42')).toBe('src/App.tsx')
  })
})
