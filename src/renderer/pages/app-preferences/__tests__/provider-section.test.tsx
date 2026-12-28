import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetDomTranslatorForTest, syncDocumentLanguage } from '@/lib/i18n'

const { admits } = vi.hoisted(() => ({
  admits: { value: true }
}))

vi.mock('@/components/settings/provider/ProviderSettings', () => ({
  ProviderSettings: () => <div data-testid="claude-accounts-group" />
}))
vi.mock('@/components/settings/provider/CodexProviderSettings', () => ({
  CodexProviderSettings: () => <div data-testid="codex-accounts-group" />
}))
vi.mock('@/components/settings/provider/AntigravityProviderSettings', () => ({
  AntigravityProviderSettings: () => <div data-testid="antigravity-accounts-group" />
}))
vi.mock('@/components/settings/provider/CommandCodeProviderSettings', () => ({
  CommandCodeProviderSettings: () => <div data-testid="commandcode-accounts-group" />
}))
vi.mock('@/components/settings/provider/OpenCodeProviderSettings', () => ({
  OpenCodeProviderSettings: () => <div data-testid="opencode-accounts-group" />
}))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => admits.value
}))

import { ProviderSection } from '@/pages/app-preferences/provider-section'

beforeEach(() => {
  admits.value = true
})

afterEach(() => {
  resetDomTranslatorForTest()
})

describe('ProviderSection footer note', () => {
  it('omits the retired legacy account rebind hint', () => {
    render(<ProviderSection />)

    expect(screen.queryByTestId('legacy-account-rebind-hint')).toBeNull()
    expect(screen.queryByText(/Old data is not read or migrated automatically\./)).toBeNull()
  })

  it('keeps the project-account note when accounts are writable', () => {
    render(<ProviderSection />)

    for (const id of [
      'claude-accounts-group',
      'codex-accounts-group',
      'antigravity-accounts-group',
      'commandcode-accounts-group',
      'opencode-accounts-group'
    ]) {
      expect(screen.getByTestId(id)).toBeInTheDocument()
    }
    expect(
      screen.getByText('Choose an account per project in Project settings → Accounts.')
    ).toBeInTheDocument()
  })

  it('hides the note on a read-only connection', () => {
    admits.value = false
    render(<ProviderSection />)

    expect(screen.queryByTestId('legacy-account-rebind-hint')).toBeNull()
    expect(
      screen.queryByText('Choose an account per project in Project settings → Accounts.')
    ).toBeNull()
    expect(screen.getByTestId('claude-accounts-group')).toBeInTheDocument()
    expect(screen.getByTestId('codex-accounts-group')).toBeInTheDocument()
    expect(screen.getByTestId('antigravity-accounts-group')).toBeInTheDocument()
  })

  it('renders the project-account note in Chinese through the DOM translator', async () => {
    syncDocumentLanguage('zh-CN')
    render(<ProviderSection />)

    expect(
      await screen.findByText('可在“项目设置 → 账号”中为单个项目单独选择账号。')
    ).toBeInTheDocument()
  })
})
