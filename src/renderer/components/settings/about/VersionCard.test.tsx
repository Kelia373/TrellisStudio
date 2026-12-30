import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeState {
  updateAvailable: boolean
  version: string | null
  downloaded: boolean
  downloadProgress: number
  skippedVersion: string | null
  isChecking: boolean
  isDownloading: boolean
  isPreparingDownload: boolean
  error: string | null
  errorSource: 'check' | 'backup' | 'download' | 'install' | null
  lastChecked: Date | null
  releaseNotes: string | null
  releaseNotesI18n: Record<string, string> | null
  isManualUpdateMode: boolean
  isPortableInstall: boolean
  failedUpdateVersion: string | null
  updateChannel: 'stable' | 'nightly'
}

const BASE: FakeState = {
  updateAvailable: false,
  version: null,
  downloaded: false,
  downloadProgress: 0,
  skippedVersion: null,
  isChecking: false,
  isDownloading: false,
  isPreparingDownload: false,
  error: null,
  errorSource: null,
  lastChecked: null,
  releaseNotes: null,
  releaseNotesI18n: null,
  isManualUpdateMode: false,
  isPortableInstall: false,
  failedUpdateVersion: null,
  updateChannel: 'stable'
}

const stateRef = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const actions = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(async () => {}),
  installAndRestart: vi.fn(async () => {}),
  skipVersion: vi.fn(async () => {})
}))
const confirmInstall = vi.hoisted(() => vi.fn(async () => {}))
const openManualDownloadPage = vi.hoisted(() => vi.fn(async () => {}))

vi.mock('@/stores/updater-store', () => ({
  useUpdaterState: () => stateRef.current,
  useUpdaterActions: () => actions
}))
vi.mock('@/lib/confirm-install-update', () => ({ confirmInstallAndRestart: confirmInstall }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/tauri-updater-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tauri-updater-api')>()
  return { ...actual, openManualDownloadPage }
})
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

import { useAppSettingsStore } from '@/stores/app-settings-store'
import { VersionCard } from './VersionCard'

function renderCard(state: Partial<FakeState> = {}, isAurUpdater = false): void {
  stateRef.current = { ...BASE, ...state }
  render(<VersionCard isAurUpdater={isAurUpdater} />)
}

beforeEach(() => {
  for (const action of Object.values(actions)) action.mockClear()
  confirmInstall.mockClear()
  openManualDownloadPage.mockClear()
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

describe('VersionCard', () => {
  it('offers Check for updates before the first check', () => {
    renderCard()
    expect(screen.getByText('Not checked yet')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    expect(actions.checkForUpdates).toHaveBeenCalledWith({ manual: true })
  })

  it('says up to date after a check that found nothing', () => {
    renderCard({ lastChecked: new Date('2026-11-25T10:00:00') })
    expect(screen.getByText(/^Up to date · last checked/)).toBeInTheDocument()
  })

  it('disables the action with a spinner while checking', () => {
    renderCard({ isChecking: true })
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled()
  })

  it('offers Download and expandable What’s new plus Skip this version for a signed update', () => {
    renderCard({
      updateAvailable: true,
      version: '0.5.1',
      releaseNotes: '- Faster chats\n- Safer updates'
    })
    expect(screen.getByText('Version 0.5.1 is available.')).toBeInTheDocument()
    expect(screen.queryByText('Faster chats')).not.toBeInTheDocument()
    const expand = screen.getByRole('button', { name: "What's new" })
    expect(expand).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(expand)
    expect(screen.getByText('Faster chats')).toBeInTheDocument()
    expect(screen.getByText('Safer updates')).toBeInTheDocument()
    const collapse = screen.getByRole('button', { name: 'Hide details' })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(collapse)
    expect(screen.queryByText('Faster chats')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(actions.downloadUpdate).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Skip this version' }))
    expect(actions.skipVersion).toHaveBeenCalledWith('0.5.1')
  })

  it('switches the expanded release notes live between zh-CN and en', () => {
    renderCard({
      updateAvailable: true,
      version: '1.0.1',
      releaseNotes: 'legacy fallback',
      releaseNotesI18n: {
        'zh-CN': '- 多智能体协作更稳\n- 国内更新更顺畅',
        en: '- Steadier collaboration\n- Faster updates'
      }
    })
    act(() => {
      useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    })
    expect(screen.getByText('版本 1.0.1 可用。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看更新内容' }))
    expect(screen.getByText('多智能体协作更稳')).toBeInTheDocument()
    expect(screen.queryByText('Steadier collaboration')).not.toBeInTheDocument()

    act(() => {
      useAppSettingsStore.getState().updateSetting('language', 'en')
    })
    expect(screen.getByRole('button', { name: 'Hide details' })).toBeInTheDocument()
    expect(screen.getByText('Steadier collaboration')).toBeInTheDocument()
    expect(screen.queryByText('多智能体协作更稳')).not.toBeInTheDocument()
  })

  it('shows release notes for a downloaded update too', () => {
    renderCard({
      updateAvailable: true,
      version: '1.0.1',
      downloaded: true,
      releaseNotesI18n: { 'zh-CN': '- 中文要点', en: '- English point' }
    })
    fireEvent.click(screen.getByRole('button', { name: "What's new" }))
    expect(screen.getByText('English point')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Install and restart' }))
    expect(confirmInstall).toHaveBeenCalledWith('1.0.1')
  })

  it('guides portable builds to download the new zip instead of installing in-app', () => {
    renderCard({ updateAvailable: true, version: '1.0.1', isPortableInstall: true })
    expect(
      screen.getByText(
        "You're using the portable version. Download the new zip and extract it over the current folder to update."
      )
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install and restart' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Download portable zip' }))
    expect(actions.downloadUpdate).toHaveBeenCalled()
  })

  it('shows the backup step, then the download progress', () => {
    renderCard({ updateAvailable: true, version: '0.5.1', isPreparingDownload: true })
    expect(
      screen.getByText('Backing up your Trellis data before the download starts.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled()
  })

  it('shows a progress bar while downloading', () => {
    renderCard({
      updateAvailable: true,
      version: '0.5.1',
      isDownloading: true,
      downloadProgress: 42
    })
    expect(screen.getByText('Version 0.5.1 · 42% complete')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Download progress' })).toHaveAttribute(
      'aria-valuenow',
      '42'
    )
  })

  it('installs through the confirm once downloaded', () => {
    renderCard({ updateAvailable: true, version: '0.5.1', downloaded: true })
    fireEvent.click(screen.getByRole('button', { name: 'Install and restart' }))
    expect(confirmInstall).toHaveBeenCalledWith('0.5.1')
  })

  it('opens the download page in manual mode', () => {
    renderCard({ updateAvailable: true, version: '0.5.1', isManualUpdateMode: true })
    fireEvent.click(screen.getByRole('button', { name: 'Open download page' }))
    expect(actions.installAndRestart).toHaveBeenCalled()
  })

  it('shows the AUR command and no button for an AUR install', () => {
    renderCard({ updateAvailable: true, version: '0.5.1' }, true)
    expect(screen.getByText('yay -S termul-manager')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Download' })).not.toBeInTheDocument()
  })

  it.each([
    ['check', 'Could not check', 'checkForUpdates'],
    ['download', 'Download failed', 'downloadUpdate']
  ] as const)('retries only the step that failed (%s)', (source, status, action) => {
    renderCard({ version: '0.5.1', updateAvailable: true, error: 'boom', errorSource: source })
    expect(screen.getByText(status)).toBeInTheDocument()
    expect(screen.getByText('boom')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(actions[action]).toHaveBeenCalled()
  })

  it('offers a manual download fallback button in the error state with Chinese copy', () => {
    act(() => {
      useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    })
    renderCard({
      version: '0.5.1',
      updateAvailable: true,
      error: 'network timeout',
      errorSource: 'download',
      updateChannel: 'nightly'
    })
    expect(screen.getByText('下载失败')).toBeInTheDocument()
    expect(screen.getByText(/无法下载更新/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '前往手动下载' }))
    expect(openManualDownloadPage).toHaveBeenCalledWith('nightly')
  })

  it('shows backup failure copy instead of the network copy and retries the download', () => {
    renderCard({
      version: '0.5.1',
      updateAvailable: true,
      error: 'Failed to create backup: os error 33',
      errorSource: 'backup'
    })
    expect(screen.getByText('Backup failed')).toBeInTheDocument()
    expect(screen.getByText(/could not back up your data before the update/)).toBeInTheDocument()
    expect(screen.queryByText(/Check your connection/)).not.toBeInTheDocument()
    expect(screen.queryByText('Download failed')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(actions.downloadUpdate).toHaveBeenCalled()
  })

  it('keeps the connection copy for a network download failure', () => {
    renderCard({
      version: '0.5.1',
      updateAvailable: true,
      error: 'network timeout',
      errorSource: 'download'
    })
    expect(screen.getByText('Download failed')).toBeInTheDocument()
    expect(screen.getByText(/Check your connection/)).toBeInTheDocument()
    expect(screen.queryByText('Backup failed')).not.toBeInTheDocument()
    expect(screen.queryByText(/could not back up your data/)).not.toBeInTheDocument()
  })

  it('shows Chinese backup failure copy without network wording', () => {
    act(() => {
      useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    })
    renderCard({
      version: '0.5.1',
      updateAvailable: true,
      error: 'Failed to create backup: os error 33',
      errorSource: 'backup'
    })
    expect(screen.getByText('备份失败')).toBeInTheDocument()
    expect(screen.getByText(/无法在更新前备份你的数据/)).toBeInTheDocument()
    expect(screen.queryByText(/网络/)).not.toBeInTheDocument()
  })

  it('retries a failed install through the confirm', () => {
    renderCard({
      version: '0.5.1',
      updateAvailable: true,
      downloaded: true,
      error: 'gone',
      errorSource: 'install'
    })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(confirmInstall).toHaveBeenCalledWith('0.5.1')
  })

  it('notes a skipped version quietly', () => {
    renderCard({ skippedVersion: '0.5.1', lastChecked: new Date() })
    expect(screen.getByText(/You skipped version/)).toBeInTheDocument()
  })

  it('offers retry and manual download after an install that did not finish', () => {
    renderCard({ failedUpdateVersion: '1.0.1' })
    expect(screen.getByText('The update to 1.0.1 did not finish.')).toBeInTheDocument()
    expect(screen.getByText(/The installer may have been cancelled or blocked/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(actions.checkForUpdates).toHaveBeenCalledWith({ manual: true })
    fireEvent.click(screen.getByRole('button', { name: 'Go to manual download' }))
    expect(openManualDownloadPage).toHaveBeenCalledWith('stable')
  })
})
