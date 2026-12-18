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
import { logFrontendError } from './log-api'

export const commandCodeAccountsApi = {
  /**
   * Open the Command Code CLI's own login console. The CLI opens the browser;
   * poll `list` until the account is signed in.
   */
  startLogin: async (accountId: string): Promise<void> => {
    try {
      await getAcpTransport().startCommandCodeLogin(accountId)
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.startLogin',
        message: `Command Code login start failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  add: async (name: string): Promise<CommandCodeAccountView> => {
    try {
      return await getAcpTransport().addCommandCodeAccount(name)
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
