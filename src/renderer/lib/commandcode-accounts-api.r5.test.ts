import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { transport, logFrontendError, localHost } = vi.hoisted(() => ({
  transport: {
    startCommandCodeLogin: vi.fn(),
    listCommandCodeAccounts: vi.fn()
  },
  logFrontendError: vi.fn(async () => undefined),
  localHost: { value: true }
}))

vi.mock('@/lib/acp-transport', () => ({ getAcpTransport: () => transport }))
vi.mock('@/lib/log-api', () => ({ logFrontendError }))
vi.mock('@/lib/local-desktop-host', () => ({
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE:
    'API-key sign-in is available only in the local Windows desktop app.',
  isLocalWindowsTauriHost: () => localHost.value
}))

import { subscribeCommandCodeAccountList } from './commandcode-account-list'
import { commandCodeAccountsApi } from './commandcode-accounts-api'

const snapshot = (): CommandCodeAccountsSnapshot => ({
  accounts: [{ id: 'default', name: 'Work', builtin: true, signedIn: false }],
  defaultAccountId: 'default',
  projectAccounts: {},
  chatAccounts: {},
  autoSwitch: false
})

beforeEach(() => {
  vi.clearAllMocks()
  localHost.value = true
  transport.startCommandCodeLogin.mockResolvedValue(undefined)
  transport.listCommandCodeAccounts.mockResolvedValue(snapshot())
})

describe('commandCodeAccountsApi r5 login contract', () => {
  it('keeps the default OAuth call keyless', async () => {
    const events: Array<{ reason?: string; accountId?: string }> = []
    const unsubscribe = subscribeCommandCodeAccountList((change) => {
      events.push(change as { reason?: string; accountId?: string })
    })
    try {
      await commandCodeAccountsApi.startLogin('default')
      expect(transport.startCommandCodeLogin.mock.calls[0]).toEqual(['default'])
      expect(events).toContainEqual({})
    } finally {
      unsubscribe()
    }
  })

  it('uses only the explicit API-key branch, trims the key, and refreshes the account', async () => {
    const events: Array<{ reason?: string; accountId?: string }> = []
    const unsubscribe = subscribeCommandCodeAccountList((change) => {
      events.push(change as { reason?: string; accountId?: string })
    })
    try {
      await commandCodeAccountsApi.startLogin('default', '  sekret-key  ')
      expect(transport.startCommandCodeLogin.mock.calls[0]).toEqual(['default', 'sekret-key'])
      expect(events).toContainEqual({ reason: 'sign-in', accountId: 'default' })
    } finally {
      unsubscribe()
    }
  })

  it('refuses an empty API key without calling the transport', async () => {
    await expect(commandCodeAccountsApi.startLogin('default', '   ')).rejects.toThrow(
      'Enter a Command Code API key.'
    )
    expect(transport.startCommandCodeLogin).not.toHaveBeenCalled()
  })

  it('refuses an API key on any non-local or unknown connection before transport', async () => {
    localHost.value = false
    await expect(commandCodeAccountsApi.startLogin('default', 'sekret-key')).rejects.toThrow(
      'API-key sign-in is available only in the local Windows desktop app.'
    )
    expect(transport.startCommandCodeLogin).not.toHaveBeenCalled()
    expect(JSON.stringify(logFrontendError.mock.calls)).not.toContain('sekret-key')
    // Default OAuth is unchanged.
    await commandCodeAccountsApi.startLogin('default')
    expect(transport.startCommandCodeLogin).toHaveBeenCalledWith('default')
  })

  it('redacts an API key from failures and never logs or announces the key', async () => {
    const events: Array<{ reason?: string; accountId?: string }> = []
    const unsubscribe = subscribeCommandCodeAccountList((change) => {
      events.push(change as { reason?: string; accountId?: string })
    })
    try {
      transport.startCommandCodeLogin.mockRejectedValueOnce(
        new Error('provider rejected sekret-key for default')
      )
      await expect(commandCodeAccountsApi.startLogin('default', 'sekret-key')).rejects.toThrow(
        'provider rejected [redacted] for default'
      )
      expect(events).toEqual([])
      expect(JSON.stringify(logFrontendError.mock.calls)).not.toContain('sekret-key')
    } finally {
      unsubscribe()
    }
  })
})
