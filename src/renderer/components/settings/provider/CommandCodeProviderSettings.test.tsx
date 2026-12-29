import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandCodeProviderSettings } from './CommandCodeProviderSettings'

const { api, toastApi, admits, localHost } = vi.hoisted(() => ({
  api: {
    list: vi.fn(),
    add: vi.fn(),
    startLogin: vi.fn(),
    rename: vi.fn(),
    setDefault: vi.fn(),
    remove: vi.fn(),
    logout: vi.fn(),
    usage: vi.fn()
  },
  toastApi: { success: vi.fn(), error: vi.fn() },
  admits: { value: true },
  localHost: { value: true }
}))

vi.mock('sonner', () => ({ toast: toastApi }))
vi.mock('@/lib/commandcode-accounts-api', () => ({ commandCodeAccountsApi: api }))
vi.mock('@/lib/agents/provider-agent-sync', () => ({
  syncProviderAgentConfig: vi.fn(async () => undefined)
}))
vi.mock('@/lib/local-desktop-host', () => ({
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE:
    'API-key sign-in is available only in the local Windows desktop app.',
  isLocalWindowsTauriHost: () => localHost.value,
  useLocalWindowsTauriHost: () => localHost.value
}))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => admits.value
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

const openMenu = (name: string): void => {
  fireEvent.pointerDown(screen.getByRole('button', { name: `Actions for ${name}` }), {
    button: 0,
    ctrlKey: false
  })
}

beforeEach(() => {
  admits.value = true
  localHost.value = true
  api.list.mockReset()
  api.add.mockReset()
  api.startLogin.mockReset()
  api.setDefault.mockReset()
  api.remove.mockReset()
  api.logout.mockReset()
  api.usage.mockReset()
  api.usage.mockResolvedValue([])
  toastApi.success.mockReset()
  toastApi.error.mockReset()
})

describe('CommandCodeProviderSettings', () => {
  it('renders a decluttered left header and places usage refresh inside the right card footer', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-default')
    const section = screen.getByTestId('commandcode-provider-settings')
    const row1 = section.querySelector<HTMLElement>('[data-slot="provider-group-row-1"]')
    const actionRow = section.querySelector<HTMLElement>('[data-slot="provider-group-row-action"]')
    const cardFooter = section.querySelector<HTMLElement>('[data-slot="provider-card-footer"]')
    expect(row1).not.toBeNull()
    expect(actionRow).not.toBeNull()
    expect(cardFooter).not.toBeNull()
    expect(row1).toHaveTextContent('Command Code')
    expect(row1).toHaveTextContent('1 account')
    expect(row1).toHaveClass('flex-nowrap')
    expect(row1).not.toHaveClass('flex-wrap')
    expect(section).not.toHaveTextContent('Agent: Command Code')
    expect(section.querySelector('[data-slot="provider-group-row-3"]')).toBeNull()
    expect(
      within(cardFooter as HTMLElement).getByRole('button', { name: 'Refresh Command Code usage' })
    ).toBeInTheDocument()
    expect(
      within(actionRow as HTMLElement).getByRole('button', { name: 'Add account' })
    ).toBeInTheDocument()
    expect(screen.queryByTestId('commandcode-second-account-hint')).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Sign in opens the Command Code CLI's login window/)
    ).not.toBeInTheDocument()
  })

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

  it('shows the plus icon on Add account like the other account groups', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    const button = await screen.findByRole('button', { name: 'Add account' })
    expect(button.querySelector('svg')).not.toBeNull()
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

  it('keeps an added account when its sign-in window fails, then adds a second account', async () => {
    const accounts: CommandCodeAccountsSnapshot['accounts'] = [
      { id: 'default', name: 'Command Code', builtin: true, signedIn: true }
    ]
    api.list.mockImplementation(async () => snapshot(true, accounts.slice(1)))
    api.add.mockImplementation(async (name: string) => {
      const account = {
        id: name === 'Work' ? 'work1' : 'personal1',
        name,
        builtin: false,
        signedIn: false
      }
      accounts.push(account)
      return account
    })
    api.startLogin.mockRejectedValueOnce(new Error('login window failed'))
    render(<CommandCodeProviderSettings />)

    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Work' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.add).toHaveBeenCalledWith('Work'))
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledWith('work1'))
    await waitFor(() =>
      expect(toastApi.error).toHaveBeenCalledWith(
        'Could not open the sign-in for Work: login window failed'
      )
    )
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Add Command Code account' })).toBeNull()
    )
    expect(await screen.findByTestId('commandcode-account-work1')).toBeTruthy()

    api.startLogin.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Personal' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.add).toHaveBeenCalledWith('Personal'))
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledWith('personal1'))
    expect(await screen.findByTestId('commandcode-account-personal1')).toBeTruthy()
  })

  it('offers a row menu for each account', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Command Code' })).toBeTruthy()
    )
  })

  it('moves the Default pill after making a signed-in account the default', async () => {
    let defaultAccountId = 'default'
    const list = async (): Promise<CommandCodeAccountsSnapshot> => ({
      accounts: [
        { id: 'default', name: 'Command Code', builtin: true, signedIn: true },
        { id: 'ab12', name: 'Work', builtin: false, signedIn: true }
      ],
      defaultAccountId,
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    })
    api.list.mockImplementation(list)
    api.setDefault.mockImplementation(async (accountId: string) => {
      defaultAccountId = accountId
    })
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-ab12')
    expect(
      within(screen.getByTestId('commandcode-account-default')).getByText('Default')
    ).toBeTruthy()
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Make default' }))

    await waitFor(() => expect(api.setDefault).toHaveBeenCalledWith('ab12'))
    await waitFor(() =>
      expect(
        within(screen.getByTestId('commandcode-account-ab12')).getByText('Default')
      ).toBeTruthy()
    )
    expect(
      within(screen.getByTestId('commandcode-account-default')).queryByText('Default')
    ).toBeNull()
    expect(toastApi.success).toHaveBeenCalledWith('Work is now the default account')
  })

  it('shows Sign in left of the menu on a signed-out row and keeps the custom default name', async () => {
    let signedIn = false
    api.list.mockImplementation(async () =>
      snapshot(signedIn, [])
        ? {
            ...snapshot(signedIn, []),
            accounts: [{ id: 'default', name: 'Work', builtin: true, signedIn }]
          }
        : snapshot(signedIn)
    )
    api.startLogin.mockResolvedValue(undefined)
    render(<CommandCodeProviderSettings />)

    const row = await screen.findByTestId('commandcode-account-default')
    expect(row).toHaveTextContent('Work')
    expect(row).toHaveTextContent('Default')
    expect(row).toHaveTextContent('Signed out')

    const signIn = within(row).getByRole('button', { name: 'Sign in' })
    const menu = within(row).getByRole('button', { name: 'Actions for Work' })
    expect(signIn.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(signIn)
    await waitFor(() => expect(api.startLogin).toHaveBeenCalledWith('default'))
    expect(api.startLogin).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(row).toHaveTextContent('Waiting for the browser…')

    signedIn = true
    // Let the sign-in poll pick up the completed callback snapshot.
    await waitFor(() => expect(row).toHaveTextContent('Signed in'), { timeout: 4000 })
    expect(row).toHaveTextContent('Work')
    expect(within(row).getByText('Default')).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
  })

  it('hides and refuses the API-key fallback unless this is the local Windows desktop host', async () => {
    const accounts: CommandCodeAccountsSnapshot['accounts'] = [
      { id: 'default', name: 'Work', builtin: true, signedIn: false }
    ]
    api.list.mockImplementation(async () => ({
      ...snapshot(false),
      accounts: accounts.map((account) => ({ ...account }))
    }))
    localHost.value = false
    const { rerender } = render(<CommandCodeProviderSettings />)
    await screen.findByTestId('commandcode-account-default')
    openMenu('Work')
    // The row's own Sign in button is the single sign-in entry; the menu does not repeat it.
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Sign in with API key' })).not.toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    // The plain OAuth row action stays available in this simulated view.
    expect(
      within(screen.getByTestId('commandcode-account-default')).getByRole('button', {
        name: 'Sign in'
      })
    ).toBeInTheDocument()

    // If the connection changes while an API-key dialog is open, it closes.
    localHost.value = true
    rerender(<CommandCodeProviderSettings />)
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign in with API key' }))
    expect(
      await screen.findByRole('dialog', { name: 'Sign in to Work with API key' })
    ).toBeInTheDocument()
    localHost.value = false
    rerender(<CommandCodeProviderSettings />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    openMenu('Work')
    expect(screen.queryByRole('menuitem', { name: 'Sign in with API key' })).not.toBeInTheDocument()
    expect(api.startLogin).not.toHaveBeenCalled()
  })

  it('offers the API key fallback only from the account menu, clears it, and redacts failures', async () => {
    const accounts: CommandCodeAccountsSnapshot['accounts'] = [
      { id: 'default', name: 'Work', builtin: true, signedIn: false }
    ]
    api.list.mockImplementation(async () => ({
      ...snapshot(false),
      accounts: accounts.map((account) => ({ ...account }))
    }))
    api.startLogin.mockImplementation(async (accountId: string, apiKey?: string) => {
      if (apiKey !== undefined) {
        const account = accounts.find((item) => item.id === accountId)
        if (account) account.signedIn = true
      }
    })
    render(<CommandCodeProviderSettings />)

    const row = await screen.findByTestId('commandcode-account-default')
    expect(within(row).getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign in with API key' }))
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to Work with API key' })
    const input = within(dialog).getByLabelText('API key')
    const submit = within(dialog).getByRole('button', { name: 'Sign in with API key' })

    // Empty values are refused locally, never calling the host.
    fireEvent.click(submit)
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Enter a Command Code API key.'
    )
    expect(api.startLogin).not.toHaveBeenCalled()

    // Cancel clears the typed key; reopening starts empty.
    fireEvent.change(input, { target: { value: 'sekret-key' } })
    expect(input).toHaveValue('sekret-key')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign in with API key' }))
    let reopened = await screen.findByRole('dialog', { name: 'Sign in to Work with API key' })
    expect(within(reopened).getByLabelText('API key')).toHaveValue('')

    // A host error is shown redacted, the key is cleared, and the dialog stays.
    api.startLogin.mockRejectedValueOnce(new Error('host rejected sekret-key'))
    fireEvent.change(within(reopened).getByLabelText('API key'), {
      target: { value: 'sekret-key' }
    })
    fireEvent.click(within(reopened).getByRole('button', { name: 'Sign in with API key' }))
    expect(await within(reopened).findByRole('alert')).toHaveTextContent('host rejected [redacted]')
    expect(reopened).not.toHaveTextContent('sekret-key')
    expect(within(reopened).getByLabelText('API key')).toHaveValue('')
    expect(api.startLogin).toHaveBeenLastCalledWith('default', 'sekret-key')

    // Successful completion closes the dialog, clears the key, refreshes the row.
    fireEvent.change(within(reopened).getByLabelText('API key'), {
      target: { value: 'good-key' }
    })
    const successSubmit = within(reopened).getByRole('button', { name: 'Sign in with API key' })
    fireEvent.click(successSubmit)
    fireEvent.click(successSubmit)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(api.startLogin).toHaveBeenLastCalledWith('default', 'good-key'))
    expect(api.startLogin.mock.calls.filter((call) => call[1] === 'good-key')).toHaveLength(1)
    await waitFor(() => expect(row).toHaveTextContent('Signed in'))
    expect(toastApi.success).toHaveBeenCalledWith('Work is signed in')
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign in with API key' }))
    reopened = await screen.findByRole('dialog', { name: 'Sign in to Work with API key' })
    expect(within(reopened).getByLabelText('API key')).toHaveValue('')
  })

  it('hides Sign in on a signed-in row and on a read-only connection', async () => {
    api.list.mockResolvedValue(
      snapshot(true, [{ id: 'ab12', name: 'Side', builtin: false, signedIn: true }])
    )
    const { rerender } = render(<CommandCodeProviderSettings />)
    const signedInRow = await screen.findByTestId('commandcode-account-default')
    expect(within(signedInRow).queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()

    admits.value = false
    rerender(<CommandCodeProviderSettings />)
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Actions for/ })).not.toBeInTheDocument()
  })

  it('shows Command Code usage bars, plan, updated time and the shared top refresh', async () => {
    api.list.mockResolvedValue(snapshot(true, []))
    api.usage.mockResolvedValue([
      {
        accountId: 'default',
        status: 'ok',
        planType: 'goat',
        windows: [
          {
            kind: 'credits',
            percent: 77,
            resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
            windowDurationMins: 300
          }
        ],
        checkedAt: Date.now(),
        message: null
      }
    ])
    render(<CommandCodeProviderSettings />)
    const row = await screen.findByTestId('commandcode-account-default')
    await waitFor(() => expect(row).toHaveTextContent('77%'))
    expect(row).toHaveTextContent('Goat')
    expect(row).toHaveTextContent('Credits')
    expect(within(row).getByRole('progressbar', { name: 'Credits usage' })).toHaveAttribute(
      'aria-valuenow',
      '77'
    )
    const refresh = screen.getByRole('button', { name: 'Refresh Command Code usage' })
    expect(refresh).toBeInTheDocument()
    api.usage.mockClear()
    fireEvent.click(refresh)
    await waitFor(() => expect(api.usage).toHaveBeenCalledWith(true))
  })

  it('keeps API-key sign-in in the menu without repeating the row Sign in button', async () => {
    api.list.mockResolvedValue(snapshot(false, []))
    render(<CommandCodeProviderSettings />)
    const row = await screen.findByTestId('commandcode-account-default')
    expect(within(row).getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    openMenu('Command Code')
    expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Sign in with API key' })).toBeInTheDocument()
  })

  it('removes an added account from the menu after a danger confirm and drops it from the list', async () => {
    let accounts: CommandCodeAccountsSnapshot['accounts'] = [
      { id: 'default', name: 'Command Code', builtin: true, signedIn: true },
      { id: 'ab12', name: 'Work', builtin: false, signedIn: true }
    ]
    api.list.mockImplementation(async () => ({
      ...snapshot(true),
      accounts: accounts.map((account) => ({ ...account }))
    }))
    api.remove.mockImplementation(async (accountId: string) => {
      accounts = accounts.filter((account) => account.id !== accountId)
    })
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-ab12')
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove account' }))
    expect(await screen.findByRole('alertdialog', { name: 'Remove Work?' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('ab12'))
    await waitFor(() =>
      expect(screen.queryByTestId('commandcode-account-ab12')).not.toBeInTheDocument()
    )
    expect(toastApi.success).toHaveBeenCalledWith('Work was removed')
  })

  it('shows only one exit/clear action for a signed-in built-in account', async () => {
    api.list.mockResolvedValue(snapshot(true))
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-default')
    openMenu('Command Code')
    expect(await screen.findByRole('menuitem', { name: 'Remove account' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Sign out' })).not.toBeInTheDocument()
  })

  it('clears the built-in account login through the real logout command', async () => {
    let signedIn = true
    api.list.mockImplementation(async () => snapshot(signedIn))
    api.logout.mockImplementation(async () => {
      signedIn = false
    })
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-default')
    openMenu('Command Code')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove account' }))
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Remove and sign out of Command Code?'
    })
    expect(dialog).toHaveTextContent('clears the built-in Command Code login')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(api.logout).toHaveBeenCalledWith('default'))
    expect(api.remove).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('commandcode-account-default')).toHaveTextContent('Signed out')
    )
    expect(toastApi.success).toHaveBeenCalledWith('Command Code was signed out')
  })

  it('reports a refused default change and reloads the account list', async () => {
    api.list.mockResolvedValue(
      snapshot(true, [{ id: 'ab12', name: 'Work', builtin: false, signedIn: true }])
    )
    api.setDefault.mockRejectedValueOnce(new Error('offline'))
    render(<CommandCodeProviderSettings />)

    await screen.findByTestId('commandcode-account-ab12')
    const listCalls = api.list.mock.calls.length
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Make default' }))

    await waitFor(() => expect(toastApi.error).toHaveBeenCalled())
    expect(toastApi.error.mock.calls[0]?.[0]).toContain('Could not change the default account')
    expect(toastApi.success).not.toHaveBeenCalled()
    await waitFor(() => expect(api.list.mock.calls.length).toBeGreaterThan(listCalls))
  })
})
