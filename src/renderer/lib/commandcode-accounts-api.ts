/**
 * Command Code Accounts facade.
 *
 * Command Code keeps one login on the host, in its own CLI auth file. The
 * account group only lists it; there is no add, rename, remove or switch.
 */

import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage,
  CommandCodeAccountView
} from '@shared/types/commandcode-accounts.types'
import { getAcpTransport } from './acp-transport'
import { notifyCommandCodeAccountListChanged } from './commandcode-account-list'
import {
  isLocalWindowsTauriHost,
  LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE
} from './local-desktop-host'
import { logFrontendError } from './log-api'

const redact = (text: string, secret: string): string =>
  secret.length > 0 ? text.split(secret).join('[redacted]') : text

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export const commandCodeAccountsApi = {
  /**
   * Open the Command Code CLI's own login console and browser OAuth flow by
   * default. Passing an explicit `apiKey` uses the key-only host branch: an
   * empty key is refused without calling the host, and failures never echo or
   * log the key.
   */
  startLogin: async (accountId: string, apiKey?: string): Promise<void> => {
    if (apiKey !== undefined && !isLocalWindowsTauriHost()) {
      throw new Error(LOCAL_DESKTOP_API_KEY_SIGN_IN_UNAVAILABLE)
    }
    const trimmedKey = apiKey?.trim()
    if (apiKey !== undefined && !trimmedKey) {
      throw new Error('Enter a Command Code API key.')
    }
    const key = trimmedKey === undefined ? undefined : trimmedKey
    try {
      if (key === undefined) {
        await getAcpTransport().startCommandCodeLogin(accountId)
        notifyCommandCodeAccountListChanged()
        return
      }
      await getAcpTransport().startCommandCodeLogin(accountId, key)
      notifyCommandCodeAccountListChanged({ reason: 'sign-in', accountId })
    } catch (error) {
      const raw = errorMessage(error)
      const safe = key === undefined ? raw : redact(raw, key)
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.startLogin',
        message:
          key === undefined
            ? `Command Code login start failed: ${raw}`
            : 'Command Code API key sign-in failed'
      })
      if (key !== undefined) throw new Error(safe || 'Could not sign in with that API key.')
      throw error
    }
  },

  add: async (name: string): Promise<CommandCodeAccountView> => {
    try {
      const account = await getAcpTransport().addCommandCodeAccount(name)
      notifyCommandCodeAccountListChanged()
      return account
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.add',
        message: `Command Code add failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  /** Trellis's display name for one Account; the CLI's auth is untouched. */
  rename: async (accountId: string, name: string): Promise<void> => {
    try {
      await getAcpTransport().renameCommandCodeAccount(accountId, name)
      notifyCommandCodeAccountListChanged()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.rename',
        message: `Command Code rename failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  setDefault: async (accountId: string): Promise<void> => {
    try {
      await getAcpTransport().setDefaultCommandCodeAccount(accountId)
      notifyCommandCodeAccountListChanged()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.setDefault',
        message: `Command Code default change failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  remove: async (accountId: string): Promise<void> => {
    try {
      await getAcpTransport().removeCommandCodeAccount(accountId)
      notifyCommandCodeAccountListChanged()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.remove',
        message: `Command Code remove failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  /** Signs one Account out; Trellis's display name stays. */
  logout: async (accountId: string): Promise<void> => {
    try {
      await getAcpTransport().logoutCommandCodeAccount(accountId)
      notifyCommandCodeAccountListChanged()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.logout',
        message: `Command Code sign-out failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  /** The selected Account's plan and credit windows. */
  usage: async (force = false): Promise<CommandCodeAccountUsage[]> => {
    try {
      return await getAcpTransport().listCommandCodeUsage(force)
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.usage',
        message: `Command Code usage failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  list: async (): Promise<CommandCodeAccountsSnapshot> => {
    try {
      return await getAcpTransport().listCommandCodeAccounts()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.list',
        message: `Command Code account list failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  }
}
