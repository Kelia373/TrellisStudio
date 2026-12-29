import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage
} from '@shared/types/antigravity-accounts.types'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANTIGRAVITY_USAGE_POLL_MS } from '@/hooks/use-antigravity-accounts'
import { formatUsageChecked } from '@/lib/claude-usage-format'
import { useAcpStore } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import type { Project } from '@/types/project'
import { AntigravityProviderSettings } from './AntigravityProviderSettings'

const {
  api,
  toast,
  admits,
  applyProjectAntigravityAccount,
  applyRemovedAntigravityAccount,
  signInAntigravityAccount,
  cancelAntigravitySignIn,
  opener
} = vi.hoisted(() => ({
  admits: { value: true },
  applyProjectAntigravityAccount: vi.fn(),
  applyRemovedAntigravityAccount: vi.fn(),
  signInAntigravityAccount: vi.fn(),
  cancelAntigravitySignIn: vi.fn(),
  opener: { openUrlWithSystemBrowser: vi.fn() },
  api: {
    list: vi.fn(),
    add: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    setDefault: vi.fn(),
    setProjectAccount: vi.fn(),
    setAutoSwitch: vi.fn(),
    startLogin: vi.fn(),
    usage: vi.fn(),
    checkUsage: vi.fn()
  },
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
}))

vi.mock('@/lib/antigravity-accounts-api', () => ({ antigravityAccountsApi: api }))
vi.mock('@/lib/api', () => ({ openerApi: opener }))
vi.mock('@/lib/antigravity-account-sign-in', () => ({
  ANTIGRAVITY_SIGN_IN_METHODS: [
    { id: 'oauth-personal', label: 'Log in with Google' },
    { id: 'oauth-business', label: 'Log in with Gemini Enterprise' }
  ],
  isAntigravitySignInMethod: (id: string) => id === 'oauth-personal' || id === 'oauth-business',
  antigravityLaunchConfig: () => LAUNCH_CONFIG,
  signInAntigravityAccount,
  cancelAntigravitySignIn,
  isAntigravitySignInCancelled: (error: unknown) =>
    error instanceof Error && error.message === 'Sign-in was cancelled'
}))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/stores/antigravity-account-switch', () => ({
  applyProjectAntigravityAccount,
  applyRemovedAntigravityAccount
}))
vi.mock('@/hooks/use-server-admits-remote-writes', () => ({
  useServerAdmitsRemoteWrites: () => admits.value
}))

const LAUNCH_CONFIG = {
  configId: 'acp-registry:antigravity-acp',
  name: 'Antigravity',
  command: 'agy',
  args: [],
  env: {}
}

const SNAPSHOT: AntigravityAccountsSnapshot = {
  accounts: [
    { id: 'default', name: 'Personal', builtin: true, signedIn: true },
    { id: 'ab12', name: 'Work', builtin: false, signedIn: false }
  ],
  defaultAccountId: 'default',
  projectAccounts: { office: 'ab12' },
  chatAccounts: {},
  autoSwitch: true
}

const openMenu = (name: string): void => {
  fireEvent.pointerDown(screen.getByRole('button', { name: `Actions for ${name}` }), {
    button: 0,
    ctrlKey: false
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  admits.value = true
  useProjectStore.setState({
    projects: [{ id: 'office', name: 'm-pos', color: 'blue', path: '/code/m-pos' } as Project]
  })
  api.list.mockResolvedValue(SNAPSHOT)
  api.add.mockResolvedValue({ id: 'cd34', name: 'Side', createdAt: 1 })
  api.rename.mockResolvedValue(undefined)
  api.remove.mockResolvedValue({ movedProjectIds: ['office'], movedChatIds: [] })
  api.setDefault.mockResolvedValue(undefined)
  api.setAutoSwitch.mockResolvedValue(undefined)
  api.usage.mockResolvedValue([])
  api.checkUsage.mockResolvedValue({
    accountId: 'default',
    status: 'not_checked',
    planType: null,
    windows: [],
    checkedAt: 0,
    message: null
  })
  signInAntigravityAccount.mockResolvedValue(undefined)
  cancelAntigravitySignIn.mockResolvedValue(undefined)
  opener.openUrlWithSystemBrowser.mockResolvedValue({ success: true, data: undefined })
  useAcpStore.setState({ pendingSignIn: {} })
  applyProjectAntigravityAccount.mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AntigravityProviderSettings', () => {
  it('renders a decluttered left header and places usage refresh inside the right card footer', async () => {
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-default')
    const section = screen.getByTestId('antigravity-provider-settings')
    const row1 = section.querySelector<HTMLElement>('[data-slot="provider-group-row-1"]')
    const actionRow = section.querySelector<HTMLElement>('[data-slot="provider-group-row-action"]')
    const cardFooter = section.querySelector<HTMLElement>('[data-slot="provider-card-footer"]')
    expect(row1).not.toBeNull()
    expect(actionRow).not.toBeNull()
    expect(cardFooter).not.toBeNull()
    expect(row1).toHaveTextContent('Antigravity')
    expect(row1).toHaveTextContent('2 accounts')
    expect(row1).toHaveClass('flex-nowrap')
    expect(row1).not.toHaveClass('flex-wrap')
    expect(section).not.toHaveTextContent('Agent: Antigravity')
    expect(section.querySelector('[data-slot="provider-group-row-3"]')).toBeNull()
    expect(
      within(cardFooter as HTMLElement).getByRole('button', { name: 'Refresh Antigravity usage' })
    ).toBeInTheDocument()
    expect(
      within(actionRow as HTMLElement)
        .getByRole('button', { name: 'Add account' })
        .querySelector('svg')
    ).not.toBeNull()
  })

  it('lists each Antigravity account and automatic switching', async () => {
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    expect(personal).toHaveTextContent('Personal')
    expect(personal).toHaveTextContent('Default')
    expect(personal).toHaveTextContent('Signed in')
    const work = screen.getByTestId('antigravity-account-ab12')
    expect(work).toHaveTextContent('Work')
    expect(work).toHaveTextContent('Signed out')
    expect(work).toHaveTextContent('m-pos')
    expect(screen.getByLabelText('Switch accounts automatically')).toBeChecked()
    expect(screen.getByLabelText('Switch accounts automatically')).toHaveAccessibleDescription(
      "When a chat reaches its account's limit, move it to another signed-in account. Off by default, because Google's terms may not allow it."
    )
  })

  it('shows one usage bar per model and the plan', async () => {
    api.usage.mockResolvedValue([
      {
        accountId: 'default',
        status: 'ok',
        planType: 'Google AI Pro',
        windows: [
          {
            kind: 'model',
            label: 'Gemini 3 Pro',
            modelId: 'gemini-3-pro',
            percent: 82,
            resetsAt: new Date(Date.now() + 3_600_000).toISOString()
          },
          {
            kind: 'model',
            label: 'Gemini 3 Flash',
            modelId: 'gemini-3-flash',
            percent: 10,
            resetsAt: new Date(Date.now() + 86_400_000).toISOString()
          }
        ],
        checkedAt: Date.now(),
        message: null
      }
    ])
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    await waitFor(() => expect(personal).toHaveTextContent('82%'))
    expect(personal).toHaveTextContent('Google AI Pro')
    expect(personal).toHaveTextContent('Gemini 3 Pro')
    expect(personal).toHaveTextContent('Gemini 3 Flash')
    expect(
      within(personal).getByRole('progressbar', { name: 'Gemini 3 Pro usage' })
    ).toHaveAttribute('aria-valuenow', '82')
  })

  it('shows one status dot line per row and no Default pill on an account named Default', async () => {
    api.list.mockResolvedValue({
      ...SNAPSHOT,
      accounts: [{ id: 'default', name: 'Default', builtin: true, signedIn: undefined }],
      projectAccounts: {},
      chatAccounts: {}
    })
    render(<AntigravityProviderSettings />)
    const row = await screen.findByTestId('antigravity-account-default')
    expect(row).toHaveTextContent('Could not check sign-in')
    expect(row.textContent?.match(/Default/g)).toHaveLength(1)
    expect(screen.queryByTestId('antigravity-second-account-hint')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('switch', { name: 'Switch accounts automatically' })
    ).not.toBeInTheDocument()
  })

  it('shows Sign in left of the menu on a signed-out row and keeps the custom default name after sign-in', async () => {
    let signedIn = false
    api.list.mockImplementation(async () => ({
      ...SNAPSHOT,
      accounts: [{ id: 'default', name: 'Work', builtin: true, signedIn }],
      defaultAccountId: 'default',
      projectAccounts: {}
    }))
    render(<AntigravityProviderSettings />)

    const row = await screen.findByTestId('antigravity-account-default')
    expect(row).toHaveTextContent('Work')
    expect(row).toHaveTextContent('Default')
    expect(row).toHaveTextContent('Signed out')
    const signIn = within(row).getByRole('button', { name: 'Sign in' })
    const menu = within(row).getByRole('button', { name: 'Actions for Work' })
    expect(signIn.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(signIn)
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to Work' })
    expect(within(dialog).getByRole('button', { name: 'Log in with Google' })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log in with Google' }))
    signedIn = true
    await waitFor(() => expect(row).toHaveTextContent('Signed in'))
    expect(row).toHaveTextContent('Work')
    expect(within(row).getByText('Default')).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Work is signed in')
  })

  it('hides Sign in on a signed-in row and on a read-only connection', async () => {
    const { rerender } = render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    expect(within(personal).queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()

    admits.value = false
    rerender(<AntigravityProviderSettings />)
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
  })

  it('stores the automatic-switching flag without switching chats', async () => {
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByLabelText('Switch accounts automatically'))
    await waitFor(() => expect(api.setAutoSwitch).toHaveBeenCalledWith(false))
    expect(applyProjectAntigravityAccount).not.toHaveBeenCalled()
  })

  it('adds an account in the same steps as Claude: name, sign in, ready', async () => {
    signInAntigravityAccount.mockResolvedValue(undefined)
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Add an Antigravity account')).toBeInTheDocument()
    expect(within(dialog).getByTestId('second-account-notice')).toHaveTextContent(
      "Trellis does not recommend using many Antigravity accounts. A separate work account is fine. Using several accounts to get past usage limits can break Google's terms and get your accounts suspended. More info"
    )
    expect(within(dialog).getByLabelText('Steps')).toHaveTextContent('1Name2Sign in3Done')
    // "Work" and "Personal" are in use, so only "Team" is suggested.
    expect(within(dialog).queryByRole('button', { name: 'Work' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Team' })).toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(api.add).toHaveBeenCalledWith('Side'))
    expect(await screen.findByText('Sign in to Side')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Log in with Google' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Log in with Gemini Enterprise' }))
    await waitFor(() =>
      expect(signInAntigravityAccount).toHaveBeenCalledWith(
        'cd34',
        'oauth-business',
        expect.any(Function)
      )
    )
    expect(await screen.findByText('Side is ready')).toBeInTheDocument()
    expect(screen.getByText('No — Personal stays default')).toBeInTheDocument()
    // Only the shared left-column refresh control reads usage freshly.
    expect(screen.getByText('not checked yet')).toBeInTheDocument()
    expect(api.checkUsage).not.toHaveBeenCalled()
  })

  it('stops a running new-account sign-in from Cancel and closes the dialog', async () => {
    let started: (agentId?: string) => void = () => undefined
    signInAntigravityAccount.mockImplementation(
      (_id: string, _method: string, onStarted?: (agentId?: string) => void) =>
        new Promise<void>(() => {
          started = (agentId) => onStarted?.(agentId)
        })
    )
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Log in with Google' }))
    expect(
      await screen.findByText('Starting Antigravity… this can take up to a minute on Windows.')
    ).toBeInTheDocument()
    act(() => started('agent-side'))
    expect(await screen.findByText('Waiting for the sign-in in your browser…')).toBeInTheDocument()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toBeEnabled()
    fireEvent.click(cancel)
    await waitFor(() => expect(cancelAntigravitySignIn).toHaveBeenCalledWith('cd34'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('stops a running new-account sign-in from X and Escape', async () => {
    let started: (agentId?: string) => void = () => undefined
    signInAntigravityAccount.mockImplementation(
      (_id: string, _method: string, onStarted?: (agentId?: string) => void) =>
        new Promise<void>(() => {
          started = (agentId) => onStarted?.(agentId)
        })
    )
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Log in with Google' }))
    act(() => started('agent-side'))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(cancelAntigravitySignIn).toHaveBeenCalledWith('cd34'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    cancelAntigravitySignIn.mockClear()
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Log in with Gemini Enterprise' }))
    act(() => started('agent-side-2'))
    dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(cancelAntigravitySignIn).toHaveBeenCalledWith('cd34'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('stops an existing-account sign-in from Cancel, X, and Escape', async () => {
    let started: (agentId?: string) => void = () => undefined
    signInAntigravityAccount.mockImplementation(
      (_id: string, _method: string, onStarted?: (agentId?: string) => void) =>
        new Promise<void>(() => {
          started = (agentId) => onStarted?.(agentId)
        })
    )
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-default')
    for (const close of ['Cancel', 'Close', 'Escape'] as const) {
      cancelAntigravitySignIn.mockClear()
      openMenu('Personal')
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign in again' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Log in with Google' }))
      act(() => started(`agent-default-${close}`))
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled()
      if (close === 'Cancel') {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      } else if (close === 'Close') {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      } else {
        fireEvent.keyDown(dialog, { key: 'Escape' })
      }
      await waitFor(() => expect(cancelAntigravitySignIn).toHaveBeenCalledWith('default'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    }
  })

  it('offers a safe sign-in page reopen without rendering its URL', async () => {
    const authUrl = 'https://accounts.example.test/o/oauth2/auth?state=secret-state'
    let started: (agentId?: string) => void = () => undefined
    signInAntigravityAccount.mockImplementation(
      (_id: string, _method: string, onStarted?: (agentId?: string) => void) =>
        new Promise<void>(() => {
          started = (agentId) => onStarted?.(agentId)
        })
    )
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Log in with Google' }))
    act(() => started('agent-side'))
    act(() =>
      useAcpStore.setState({
        pendingSignIn: {
          'agent-side': { kind: 'browser', url: authUrl }
        }
      })
    )
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByText(authUrl)).not.toBeInTheDocument()
    // Dismissing the browser prompt must not lose the safe reopen entry.
    act(() => useAcpStore.setState({ pendingSignIn: {} }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open sign-in page' }))
    await waitFor(() => expect(opener.openUrlWithSystemBrowser).toHaveBeenCalledWith(authUrl))
    expect(within(dialog).queryByText(authUrl)).not.toBeInTheDocument()
  })

  it('shows the failed step with Try again when the sign-in does not finish', async () => {
    signInAntigravityAccount.mockRejectedValue(new Error('The sign-in timed out.'))
    render(<AntigravityProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Side' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Log in with Google' }))
    expect(await screen.findByText('Sign-in did not finish')).toBeInTheDocument()
    expect(
      screen.getByText(/The sign-in timed out\. Side stays in your list, signed out\./)
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(
      await screen.findByRole('button', { name: 'Log in with Gemini Enterprise' })
    ).toBeInTheDocument()
  })

  it('renames, sets the default, and removes with a project move', async () => {
    api.list.mockResolvedValue({
      ...SNAPSHOT,
      accounts: [SNAPSHOT.accounts[0], { ...SNAPSHOT.accounts[1], signedIn: true }]
    })
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-ab12')
    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Office' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.rename).toHaveBeenCalledWith('ab12', 'Office'))

    openMenu('Personal')
    expect(screen.queryByRole('menuitem', { name: 'Remove account' })).not.toBeInTheDocument()
    expect(await screen.findByRole('menuitem', { name: 'Clear' })).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })

    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Make default' }))
    await waitFor(() => expect(api.setDefault).toHaveBeenCalledWith('ab12'))

    openMenu('Work')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove account' }))
    expect(await screen.findByRole('alertdialog', { name: 'Remove Work?' })).toBeInTheDocument()
    api.list.mockResolvedValue({
      ...SNAPSHOT,
      accounts: [SNAPSHOT.accounts[0]],
      projectAccounts: {}
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('ab12'))
    await waitFor(() =>
      expect(screen.queryByTestId('antigravity-account-ab12')).not.toBeInTheDocument()
    )
    expect(applyRemovedAntigravityAccount).toHaveBeenCalledWith({
      movedProjectIds: ['office'],
      movedChatIds: []
    })
    expect(applyProjectAntigravityAccount).not.toHaveBeenCalled()
  })

  it('clears the default account instead of removing it', async () => {
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-default')
    openMenu('Personal')
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clear' }))
    expect(await screen.findByText(/resets the built-in account to Default/)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('default'))
    expect(applyRemovedAntigravityAccount).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('The built-in Antigravity account was reset')
  })

  it('puts the default account first', async () => {
    api.list.mockResolvedValue({
      ...SNAPSHOT,
      accounts: [SNAPSHOT.accounts[1], SNAPSHOT.accounts[0]]
    })
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-default')
    const rows = screen.getAllByTestId(/^antigravity-account-/)
    expect(rows[0]).toHaveAttribute('data-testid', 'antigravity-account-default')
  })

  it('does not make a signed-out account the default', async () => {
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-ab12')
    openMenu('Work')
    const item = await screen.findByRole('menuitem', { name: /Make default/ })
    expect(item).toHaveAttribute('data-disabled')
    fireEvent.click(item)
    expect(api.setDefault).not.toHaveBeenCalled()
  })

  it('checks usage only from the left refresh button and shows the meters and updated time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    api.usage.mockResolvedValue([
      {
        accountId: 'default',
        status: 'not_checked',
        planType: 'Google AI Pro',
        windows: [],
        checkedAt: 0,
        message: null
      }
    ])
    let answer: (read: AntigravityAccountUsage) => void = () => undefined
    api.checkUsage.mockReturnValue(
      new Promise<AntigravityAccountUsage>((resolve) => {
        answer = resolve
      })
    )
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    await waitFor(() => expect(personal).toHaveTextContent('Google AI Pro'))
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_USAGE_POLL_MS * 2)
    expect(api.checkUsage).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Check usage/ })).not.toBeInTheDocument()
    expect(
      within(screen.getByTestId('antigravity-account-ab12')).queryByRole('button', {
        name: /Check usage/
      })
    ).not.toBeInTheDocument()

    const section = screen.getByTestId('antigravity-provider-settings')
    const statusRow = section.querySelector<HTMLElement>(
      '[data-slot="provider-card-footer"]'
    ) as HTMLElement
    const refresh = within(statusRow).getByRole('button', {
      name: 'Refresh Antigravity usage'
    })
    fireEvent.click(refresh)

    await waitFor(() => expect(api.checkUsage).toHaveBeenCalledWith('default', LAUNCH_CONFIG))
    expect(api.checkUsage).toHaveBeenCalledTimes(1)
    expect(statusRow).toHaveTextContent('Updating…')
    expect(refresh).toBeDisabled()
    const checkedAt = new Date(2026, 10, 24, 14, 5).getTime()
    vi.setSystemTime(checkedAt + 30_000)
    answer({
      accountId: 'default',
      status: 'ok',
      planType: 'Google AI Pro',
      windows: [
        {
          kind: 'model',
          label: 'Gemini Models · Weekly Limit Remaining',
          modelId: 'Gemini Models · Weekly Limit Remaining',
          percent: 9,
          resetsAt: null
        }
      ],
      checkedAt,
      message: 'Overage: Disabled'
    })
    await waitFor(() => expect(personal).toHaveTextContent('Gemini · Weekly'))
    expect(personal).not.toHaveTextContent('Gemini Models · Weekly Limit Remaining')
    expect(personal).toHaveTextContent('Google AI Pro')
    expect(personal).toHaveTextContent('Overage: Disabled')
    expect(statusRow).toHaveTextContent(formatUsageChecked(checkedAt))
    expect(refresh).toBeEnabled()
    expect(api.checkUsage).toHaveBeenCalledTimes(1)
  })

  it('shows compact window labels without long host names', async () => {
    api.usage.mockResolvedValue([
      {
        accountId: 'default',
        status: 'ok',
        planType: 'Google AI Pro',
        windows: [
          {
            kind: 'model',
            label: 'Claude and GPT models · Weekly Limit Remaining',
            modelId: '3p-weekly',
            percent: 40,
            resetsAt: null
          },
          {
            kind: 'model',
            label: 'Claude and GPT models · 5-hour limit',
            modelId: '3p-5h',
            percent: 12,
            resetsAt: null
          },
          {
            kind: 'model',
            label: 'Gemini Models · Five Hour Limit Remaining',
            modelId: 'gemini-5h',
            percent: 5,
            resetsAt: null
          }
        ],
        checkedAt: Date.now(),
        message: null
      }
    ])
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    await waitFor(() => expect(personal).toHaveTextContent('Claude / GPT · Weekly'))
    expect(personal).toHaveTextContent('Claude / GPT · 5-hour')
    expect(personal).toHaveTextContent('Gemini · 5-hour')
    expect(personal).not.toHaveTextContent('Claude and GPT models')
    expect(personal).not.toHaveTextContent('Limit Remaining')
  })

  it('shows the agent line when a check reads no meter', async () => {
    api.checkUsage.mockResolvedValue({
      accountId: 'default',
      status: 'unavailable',
      planType: null,
      windows: [],
      checkedAt: Date.now(),
      message: 'Not applicable for current authentication method.'
    })
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Antigravity usage' }))
    expect(
      await within(personal).findByText('Not applicable for current authentication method.')
    ).toBeInTheDocument()
    expect(within(personal).queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('keeps a signed-in account ready whatever its last check said', async () => {
    api.usage.mockResolvedValue([
      {
        accountId: 'default',
        status: 'signed_out',
        planType: null,
        windows: [],
        checkedAt: Date.now(),
        message: 'This account is not signed in. Sign in to it, then check again.'
      }
    ])
    render(<AntigravityProviderSettings />)
    const personal = await screen.findByTestId('antigravity-account-default')
    await waitFor(() =>
      expect(personal).toHaveTextContent(
        'This account is not signed in. Sign in to it, then check again.'
      )
    )
    expect(personal).toHaveTextContent('Signed in')
    expect(personal).not.toHaveTextContent('Signed out')
    expect(within(personal).queryByRole('button', { name: /Check usage/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh Antigravity usage' })).toBeEnabled()
  })

  it('hides writes on a view-only connection', async () => {
    admits.value = false
    render(<AntigravityProviderSettings />)
    await screen.findByTestId('antigravity-account-default')
    expect(screen.queryByRole('button', { name: 'Add account' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Actions for/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Check usage/ })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Switch accounts automatically')).toBeDisabled()
    expect(screen.getByText(/troupe-server antigravity account/)).toBeInTheDocument()
  })
})
