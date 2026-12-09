/**
 * Command Code Accounts contract. Mirrors the Rust `acp::commandcode_accounts`
 * serde shapes. No field holds a secret: the Command Code CLI keeps its own
 * login in `~/.commandcode/auth.json`.
 */

/** Id of the one Account: the CLI's local login. */
export const BUILTIN_COMMANDCODE_ACCOUNT_ID = 'default'

export interface CommandCodeAccountView {
  id: string
  name: string
  /** `true` for the single Account the CLI owns. */
  builtin: boolean
  /** Login state; `null` when the host could not read the auth file. */
  signedIn: boolean | null
}

export interface CommandCodeAccountsSnapshot {
  accounts: CommandCodeAccountView[]
  defaultAccountId: string
  /** Project id → Account id; always empty for Command Code. */
  projectAccounts: Record<string, string>
  /** Session id → Account id; always empty for Command Code. */
  chatAccounts: Record<string, string>
  /** Always `false`: one login, nothing to switch between. */
  autoSwitch: boolean
}
