import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandCodeProviderSettings } from './CommandCodeProviderSettings'

const { api } = vi.hoisted(() => ({
  api: {
    list: vi.fn(),
    add: vi.fn(),
    startLogin: vi.fn(),
    rename: vi.fn(),
    setDefault: vi.fn(),
    remove: vi.fn(),
    logout: vi.fn()
  }
}))

vi.mock('@/lib/commandcode-accounts-api', () => ({ commandCodeAccountsApi: api }))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => true
}))
vi.mock('@/lib/agents/agent-icon-catalog', () => ({
  useAgentIconCatalog: () => ({ byKey: () => undefined })
}))

const snapshot = (
  signedIn: boolean | null,
  extra: CommandCodeAccountsSnapshot['accounts'] = []
): CommandCodeAccountsSnapshot => ({
  accounts: [{ id: 'default', name: 'Command Code', builtin: true, signedIn }, ...extra],
  defaultAccountId: 'default',
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

beforeEach(() => {
  api.list.mockReset()
  api.add.mockReset()
  api.startLogin.mockReset()
})

describe('CommandCodeProviderSettings', () => {
  it('lists the accounts and says which are signed in', async () => {
    api.list.mockResolvedValue(
      snapshot(true, [{ id: 'ab12', name: 'Work', builtin: false, signedIn: false }])
    )
    render(<CommandCodeProviderSettings />)

    expect(await screen.findByText('2 accounts')).toBeTruthy()
    expect(screen.getByTestId('commandcode-account-default')).toBeTruthy()
    expect(screen.getByTestId('commandcode-account-ab12')).toBeTruthy()
    expect(screen.getByText('Signed in')).toBeTruthy()
    expect(screen.getByText('Signed out')).toBeTruthy()
  })

  it('says so when the host could not read an auth file', async () => {
    api.list.mockResolvedValue(snapshot(null))
    render(<CommandCodeProviderSettings />)

    expect(await screen.findByText('Could not check sign-in')).toBeTruthy()
  })

  it('shows a retry when the account list cannot be read', async () => {
    api.list.mockRejectedValue(new Error('offline'))
    render(<CommandCodeProviderSettings />)

    expect(
      await screen.findByText('Command Code accounts are not available right now')
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('adds an account by name, then opens its CLI login', async () => {
    api.list.mockResolvedValue(snapshot(true))
    api.add.mockResolvedValue({ id: 'ab12', name: 'Work', builtin: false, signedIn: false })
    api.startLogin.mockResolvedValue(undefined)
    render(<CommandCodeProviderSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Work' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.add).toHaveBeenCalledWith('Work'))
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledWith('ab12'))
  })

  it('offers a row menu for each account', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Command Code' })).toBeTruthy()
    )
  })
})
