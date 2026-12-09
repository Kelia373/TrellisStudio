import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandCodeProviderSettings } from './CommandCodeProviderSettings'

const { api } = vi.hoisted(() => ({
  api: { list: vi.fn(), startLogin: vi.fn(), rename: vi.fn(), logout: vi.fn() }
}))

vi.mock('@/lib/commandcode-accounts-api', () => ({ commandCodeAccountsApi: api }))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => true
}))
vi.mock('@/lib/agents/agent-icon-catalog', () => ({
  useAgentIconCatalog: () => ({ byKey: () => undefined })
}))

const snapshot = (signedIn: boolean | null): CommandCodeAccountsSnapshot => ({
  accounts: [{ id: 'default', name: 'Command Code', builtin: true, signedIn }],
  defaultAccountId: 'default',
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

beforeEach(() => {
  api.list.mockReset()
})

describe('CommandCodeProviderSettings', () => {
  it('lists the one login the CLI keeps and says it is signed in', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    expect(await screen.findByText('Signed in')).toBeTruthy()
    expect(screen.getByTestId('commandcode-account')).toBeTruthy()
    expect(screen.getByText('1 account')).toBeTruthy()
  })

  it('says so when the login is signed out', async () => {
    api.list.mockResolvedValue(snapshot(false))
    render(<CommandCodeProviderSettings />)

    expect(await screen.findByText('Signed out')).toBeTruthy()
  })

  it('says so when the host could not read the auth file', async () => {
    api.list.mockResolvedValue(snapshot(null))
    render(<CommandCodeProviderSettings />)

    expect(await screen.findByText('Could not check sign-in')).toBeTruthy()
  })

  it('shows a retry when the account list cannot be read', async () => {
    api.list.mockRejectedValue(new Error('offline'))
    render(<CommandCodeProviderSettings />)

    expect(
      await screen.findByText('The Command Code account is not available right now')
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('starts the CLI login and waits for the browser', async () => {
    api.list.mockResolvedValue(snapshot(false))
    api.startLogin.mockResolvedValue(undefined)
    render(<CommandCodeProviderSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(api.startLogin).toHaveBeenCalled())
    expect(await screen.findByText('Waiting for the browser…')).toBeTruthy()
  })

  it('offers rename and sign out on the row, but no add or remove', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    await waitFor(() => expect(screen.getByTestId('commandcode-account')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Add account' })).toBeNull()
    expect(screen.getByRole('button', { name: /Actions for/ })).toBeTruthy()
  })
})
