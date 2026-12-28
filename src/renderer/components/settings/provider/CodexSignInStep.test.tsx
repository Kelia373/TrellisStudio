import type { CodexAccountView } from '@shared/types/codex-accounts.types'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/dialog'
import { CodexSignInRun } from './CodexSignInStep'

const { signInCodexAccount } = vi.hoisted(() => ({
  signInCodexAccount: vi.fn()
}))

vi.mock('@/lib/codex-account-sign-in', () => ({
  CODEX_SIGN_IN_METHODS: [
    { id: 'chat-gpt', label: 'Sign in with ChatGPT' },
    { id: 'chat-gpt-device-code', label: 'Use a device code' }
  ],
  signInCodexAccount
}))

const ACCOUNT: CodexAccountView = { id: 'ab12', name: 'Work', builtin: false, signedIn: false }

function renderRun(props: {
  onRunningChange?: (running: boolean) => void
  onSignedIn?: () => void
  onCancel?: () => void
}) {
  return render(
    <Dialog open>
      <CodexSignInRun
        account={ACCOUNT}
        onRunningChange={props.onRunningChange ?? vi.fn()}
        onSignedIn={props.onSignedIn ?? vi.fn()}
        onCancel={props.onCancel ?? vi.fn()}
      />
    </Dialog>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('CodexSignInRun adapter install stage', () => {
  it('shows the adapter install message while installing, then the sign-in wait', async () => {
    let reportStage: ((stage: 'installing-adapter' | 'signing-in') => void) | undefined
    let finish: () => void = () => undefined
    signInCodexAccount.mockImplementation(
      (
        _accountId: string,
        _methodId: string,
        options: { onStage?: (stage: 'installing-adapter' | 'signing-in') => void }
      ) => {
        reportStage = options.onStage
        return new Promise<void>((resolve) => {
          finish = resolve
        })
      }
    )
    const onSignedIn = vi.fn()
    renderRun({ onSignedIn })

    fireEvent.click(screen.getByRole('button', { name: 'Sign in with ChatGPT' }))
    expect(screen.getByText('Waiting for the sign-in…')).toBeInTheDocument()

    act(() => reportStage?.('installing-adapter'))
    expect(screen.getByText('Installing the Codex ACP adapter…')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Codex CLI is ready\. Installing the Codex ACP adapter, then the ChatGPT sign-in opens\./
      )
    ).toBeInTheDocument()

    act(() => reportStage?.('signing-in'))
    expect(screen.getByText('Waiting for the sign-in…')).toBeInTheDocument()

    await act(async () => {
      finish()
    })
    expect(onSignedIn).toHaveBeenCalledTimes(1)
  })

  it('shows the adapter install failure reason and brings the method pick back', async () => {
    signInCodexAccount.mockImplementation(
      async (
        _accountId: string,
        _methodId: string,
        options: { onStage?: (stage: 'installing-adapter' | 'signing-in') => void }
      ) => {
        options.onStage?.('installing-adapter')
        throw new Error('Could not install the Codex ACP adapter: DOWNLOAD_FAILED')
      }
    )
    renderRun({})

    fireEvent.click(screen.getByRole('button', { name: 'Use a device code' }))
    expect(
      await screen.findByText('Could not install the Codex ACP adapter: DOWNLOAD_FAILED')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in with ChatGPT' })).toBeInTheDocument()
  })
})
