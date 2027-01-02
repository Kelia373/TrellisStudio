import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AgentProse } from './chat-agent-prose'

const { openUrlWithSystemBrowser, openUrlInTroupeBrowser, copyText } = vi.hoisted(() => ({
  openUrlWithSystemBrowser: vi.fn(),
  openUrlInTroupeBrowser: vi.fn(() => true),
  copyText: vi.fn(async () => true)
}))

const mocks = vi.hoisted(() => ({
  getFileInfo: vi.fn(),
  readFile: vi.fn(),
  grantFsScope: vi.fn(),
  revealInFileManager: vi.fn(),
  openWithExternalApp: vi.fn(),
  openFile: vi.fn(),
  updateCursorPosition: vi.fn(),
  addEditorTab: vi.fn(),
  openFiles: new Map<string, unknown>(),
  logFrontendError: vi.fn(() => Promise.resolve()),
  loadLinkPreview: vi.fn(async () => null),
  peekLinkPreview: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  openerApi: {
    openUrlWithSystemBrowser: (...args: unknown[]) => openUrlWithSystemBrowser(...args),
    revealInFileManager: (...args: unknown[]) => mocks.revealInFileManager(...args),
    openWithExternalApp: (...args: unknown[]) => mocks.openWithExternalApp(...args)
  },
  filesystemApi: {
    getFileInfo: (...args: unknown[]) => mocks.getFileInfo(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    grantFsScope: (...args: unknown[]) => mocks.grantFsScope(...args)
  }
}))

vi.mock('@/lib/browser/open-in-troupe-browser', () => ({
  openUrlInTroupeBrowser: (...args: unknown[]) => openUrlInTroupeBrowser(...args),
  canOpenInTroupeBrowser: () => true
}))

vi.mock('@/lib/copy-text', () => ({
  copyText: (...args: unknown[]) => copyText(...args)
}))

vi.mock('@/lib/log-api', () => ({
  logFrontendError: (...args: unknown[]) => mocks.logFrontendError(...args)
}))

vi.mock('@/lib/link-preview-api', () => ({
  loadLinkPreview: (...args: unknown[]) => mocks.loadLinkPreview(...args),
  peekLinkPreview: (...args: unknown[]) => mocks.peekLinkPreview(...args)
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

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

const WORKSPACE = 'F:/workspace/worktrees/TrellisStudio/trellis-98-integration'
const README = `${WORKSPACE}/README.md`
const BOT_CWD =
  'C:/Users/Administrator/AppData/Roaming/com.trellis-studio.app.dev/bots/minimaxbot-2'

function pathInfo(path: string) {
  const isDirectory = path === WORKSPACE || path.endsWith('/trellis-98-integration')
  return {
    success: true,
    data: {
      path,
      size: 10,
      modifiedAt: 1,
      type: isDirectory ? 'directory' : 'file',
      isReadOnly: false,
      isBinary: false
    }
  }
}

function renderProse(text: string): void {
  render(
    <TooltipProvider>
      <AgentProse text={text} streaming={false} reduced filePathContext={{ cwd: BOT_CWD }} />
    </TooltipProvider>
  )
}

beforeEach(() => {
  ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  openUrlWithSystemBrowser.mockReset().mockResolvedValue({ success: true, data: undefined })
  openUrlInTroupeBrowser.mockReset().mockReturnValue(true)
  copyText.mockReset().mockResolvedValue(true)
  mocks.getFileInfo.mockReset().mockImplementation(async (path: string) => pathInfo(path))
  mocks.grantFsScope
    .mockReset()
    .mockResolvedValue({ success: true, data: { granted: [], failed: [] } })
  mocks.revealInFileManager.mockReset().mockResolvedValue({ success: true, data: undefined })
  mocks.openWithExternalApp.mockReset().mockResolvedValue({ success: true, data: undefined })
  mocks.openFile.mockReset().mockImplementation(async (path: string) => {
    mocks.openFiles.set(path, { kind: 'text' })
  })
  mocks.updateCursorPosition.mockReset()
  mocks.addEditorTab.mockReset()
  mocks.openFiles.clear()
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  vi.clearAllMocks()
})

describe('chat local link action popover', () => {
  it('opens a file link in a compact popover with file actions and line positioning', async () => {
    renderProse(`[README.md 第 7 行](${README}#L7)`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(within(popover).getByTestId('chat-link-popover-target')).toHaveTextContent(README)

    const openFile = within(popover).getByRole('button', { name: 'Open file' })
    const explorer = within(popover).getByRole('button', { name: 'Open in File Explorer' })
    expect(explorer).toBeInTheDocument()
    fireEvent.click(openFile)

    await waitFor(() => expect(mocks.addEditorTab).toHaveBeenCalledWith(README))
    expect(mocks.openFile).toHaveBeenCalledWith(README)
    expect(mocks.updateCursorPosition).toHaveBeenCalledWith(README, 7, 1)
    await waitFor(() => expect(screen.queryByTestId('file-link-popover')).not.toBeInTheDocument())
  })

  it('copies the full path from the popover header', async () => {
    renderProse(`[README.md](${README})`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    fireEvent.click(within(popover).getByTestId('chat-link-popover-copy'))

    await waitFor(() => expect(copyText).toHaveBeenCalledWith(README))
    expect(within(popover).getByTestId('chat-link-popover-copy')).toHaveAttribute(
      'aria-label',
      'Copied'
    )
  })

  it.each([
    [
      `[package.json 第 3 行](F:\\workspace\\worktrees\\TrellisStudio\\trellis-98-integration\\package.json:3)`,
      `${WORKSPACE}/package.json`
    ],
    [
      `[README.md](file:///F:/workspace/worktrees/TrellisStudio/trellis-98-integration/README.md)`,
      README
    ],
    [`F:\\workspace\\worktrees\\TrellisStudio\\trellis-98-integration\\README.md:7`, README]
  ])('resolves %s as %s', async (markdown, expectedPath) => {
    renderProse(markdown)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    await waitFor(() =>
      expect(within(popover).getByTestId('chat-link-popover-target')).toHaveTextContent(
        expectedPath
      )
    )
    expect(within(popover).getByRole('button', { name: 'Open file' })).toBeInTheDocument()
  })

  it('reveals a file in the file manager from the second action', async () => {
    renderProse(`[README.md](${README})`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    fireEvent.click(within(popover).getByRole('button', { name: 'Open in File Explorer' }))

    await waitFor(() => expect(mocks.revealInFileManager).toHaveBeenCalledWith(README))
    expect(mocks.openWithExternalApp).not.toHaveBeenCalled()
    expect(mocks.openFile).not.toHaveBeenCalled()
  })

  it('classifies a directory link as a directory and offers only the explorer action', async () => {
    renderProse(`[trellis-98-integration 目录](${WORKSPACE})`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    expect(within(popover).getByTestId('chat-link-popover-target')).toHaveTextContent(WORKSPACE)
    await waitFor(() =>
      expect(
        within(popover).getByRole('button', { name: 'Open in File Explorer' })
      ).toBeInTheDocument()
    )
    expect(within(popover).queryByRole('button', { name: 'Open file' })).not.toBeInTheDocument()

    fireEvent.click(within(popover).getByRole('button', { name: 'Open in File Explorer' }))
    await waitFor(() => expect(mocks.revealInFileManager).toHaveBeenCalledWith(WORKSPACE))
    expect(mocks.openWithExternalApp).not.toHaveBeenCalled()
    expect(mocks.openFile).not.toHaveBeenCalled()
  })

  it('grants desktop fs scope for an absolute F: file before opening it', async () => {
    mocks.getFileInfo.mockImplementation(async (path: string) => {
      if (mocks.grantFsScope.mock.calls.length === 0) {
        return {
          success: false,
          error: `forbidden path: ${path}, maybe it is not allowed on the scope`,
          code: 'STAT_ERROR'
        }
      }
      return pathInfo(path)
    })
    renderProse(`[README.md](${README})`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    const openFile = await within(popover).findByRole('button', { name: 'Open file' })
    expect(mocks.grantFsScope).toHaveBeenCalledWith([WORKSPACE])
    fireEvent.click(openFile)

    await waitFor(() => expect(mocks.openFile).toHaveBeenCalledWith(README))
  })

  it('shows the missing-path state instead of file actions for a nonexistent path', async () => {
    const missing = `${WORKSPACE}/missing.md`
    mocks.getFileInfo.mockResolvedValue({
      success: false,
      error: 'No such file or directory (os error 2)',
      code: 'STAT_ERROR'
    })
    renderProse(`[missing.md](${missing})`)

    fireEvent.click(screen.getByTestId('termul-file-path'))
    const popover = await screen.findByTestId('file-link-popover')
    await waitFor(() =>
      expect(within(popover).getByRole('status')).toHaveTextContent('Path not found')
    )
    expect(within(popover).queryByRole('button', { name: 'Open file' })).not.toBeInTheDocument()
    expect(
      within(popover).queryByRole('button', { name: 'Open in File Explorer' })
    ).not.toBeInTheDocument()
  })
})

describe('chat HTTP(S) link action popover', () => {
  it('offers system browser + Trellis browser + copy instead of the old modal', async () => {
    renderProse('Visit [docs](https://example.com/docs).')

    fireEvent.click(screen.getByText('docs'))
    const popover = await screen.findByTestId('chat-link-popover')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.queryByText('Open external link?')).not.toBeInTheDocument()
    expect(within(popover).getByTestId('chat-link-popover-target')).toHaveTextContent(
      'https://example.com/docs'
    )
    expect(
      within(popover).getByRole('button', { name: 'Open in system browser' })
    ).toBeInTheDocument()
    expect(
      within(popover).getByRole('button', { name: 'Open in Trellis browser' })
    ).toBeInTheDocument()
    expect(openUrlWithSystemBrowser).not.toHaveBeenCalled()
    expect(openUrlInTroupeBrowser).not.toHaveBeenCalled()

    fireEvent.click(within(popover).getByTestId('chat-link-popover-copy'))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('https://example.com/docs'))

    fireEvent.click(within(popover).getByRole('button', { name: 'Open in system browser' }))
    await waitFor(() =>
      expect(openUrlWithSystemBrowser).toHaveBeenCalledWith('https://example.com/docs')
    )
    await waitFor(() => expect(screen.queryByTestId('chat-link-popover')).not.toBeInTheDocument())
  })

  it('opens the URL in the Trellis browser from the second action', async () => {
    renderProse('Visit [docs](https://example.com/docs).')

    fireEvent.click(screen.getByText('docs'))
    const popover = await screen.findByTestId('chat-link-popover')
    fireEvent.click(within(popover).getByRole('button', { name: 'Open in Trellis browser' }))

    expect(openUrlInTroupeBrowser).toHaveBeenCalledWith('https://example.com/docs')
    expect(openUrlWithSystemBrowser).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByTestId('chat-link-popover')).not.toBeInTheDocument())
  })

  it('uses the same popover for a bare URL link chip', async () => {
    mocks.peekLinkPreview.mockReturnValue(undefined)
    mocks.loadLinkPreview.mockResolvedValue(null)
    renderProse('See https://example.com/bare now.')

    fireEvent.click(await screen.findByTestId('link-chip'))
    const popover = await screen.findByTestId('chat-link-popover')
    expect(within(popover).getByTestId('chat-link-popover-target')).toHaveTextContent(
      'https://example.com/bare'
    )
    expect(
      within(popover).getByRole('button', { name: 'Open in system browser' })
    ).toBeInTheDocument()
    expect(
      within(popover).getByRole('button', { name: 'Open in Trellis browser' })
    ).toBeInTheDocument()
  })
})
