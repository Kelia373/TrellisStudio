/**
 * Command Code Accounts facade.
 *
 * Command Code keeps one login on the host, in its own CLI auth file. The
 * account group only lists it; there is no add, rename, remove or switch.
 */

import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { getAcpTransport } from './acp-transport'
import { logFrontendError } from './log-api'

export const commandCodeAccountsApi = {
  /**
   * Open the Command Code CLI's own login console. The CLI opens the browser;
   * poll `list` until the account is signed in.
   */
  startLogin: async (): Promise<void> => {
    try {
      await getAcpTransport().startCommandCodeLogin()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.startLogin',
        message: `Command Code login start failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  /** Troupe's display name for the one login; the CLI's auth is untouched. */
  rename: async (name: string): Promise<void> => {
    try {
      await getAcpTransport().renameCommandCodeAccount(name)
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.rename',
        message: `Command Code rename failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    }
  },

  /** Runs `cmdc logout`; Troupe's display name stays. */
  logout: async (): Promise<void> => {
    try {
      await getAcpTransport().logoutCommandCodeAccount()
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: 'commandCodeAccounts.logout',
        message: `Command Code sign-out failed: ${error instanceof Error ? error.message : String(error)}`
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
