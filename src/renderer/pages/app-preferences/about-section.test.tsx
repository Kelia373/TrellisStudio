import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stateRef = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const actions = vi.hoisted(() => ({
  setAutoUpdateEnabled: vi.fn(),
  setUpdateChannel: vi.fn()
}))

vi.mock('@/components/settings/about/VersionCard', () => ({
  APP_VERSION: 'v1.0.0',
  VersionCard: () => <div data-testid="version-card" />
}))
vi.mock('./server-section', () => ({ ServerSection: () => null }))
vi.mock('@/lib/i18n', () => ({ useT: () => (text: string) => text }))
vi.mock('@/lib/platform', () => ({ isMac: false, isWindows: true }))
vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => true }))
vi.mock('@/lib/tauri-updater-api', () => ({ isAurUpdateMode: () => false }))
vi.mock('@/lib/api', () => ({ logApi: { copyLogContents: vi.fn(), exportLogFile: vi.fn() } }))
vi.mock('@/stores/report-bug-store', () => ({
  useReportBugStore: { getState: () => ({ openReport: vi.fn() }) }
}))
vi.mock('@/stores/updater-store', () => ({
  useUpdaterState: () => stateRef.current,
  useUpdaterActions: () => actions
}))

import { AboutSection } from './about-section'

function renderAbout(state: Record<string, unknown> = {}): void {
  stateRef.current = {
    isChecking: false,
    isDownloading: false,
    isPreparingDownload: false,
    autoUpdateEnabled: true,
    updateChannel: 'stable',
    ...state
  }
  render(<AboutSection onResetAll={() => {}} />)
}

describe('AboutSection release channel', () => {
  beforeEach(() => {
    actions.setUpdateChannel.mockClear()
    actions.setAutoUpdateEnabled.mockClear()
  })

  it('keeps the Early Access option visible but disabled with a gentle notice', () => {
    renderAbout()
    const nightly = screen.getByRole('radio', { name: 'Nightly' })
    expect(nightly).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Stable' })).not.toBeDisabled()
    expect(
      screen.getByText('Early Access builds are coming soon. Please stay on Stable for now.')
    ).toBeInTheDocument()
  })

  it('disables the channel control while a download is running', () => {
    renderAbout({ isDownloading: true })
    expect(screen.getByRole('radiogroup', { name: 'Release channel' })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    expect(screen.getByRole('radio', { name: 'Stable' })).toBeDisabled()
  })
})
