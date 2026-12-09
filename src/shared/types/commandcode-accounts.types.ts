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

export interface CommandCodeUsageWindow {
  kind: 'credits'
  /** Percent used, 0–100. */
  percent: number
  /** ISO-8601 reset time; `null` when the API did not send one. */
  resetsAt: string | null
  windowDurationMins: number | null
}

export type CommandCodeUsageStatus = 'ok' | 'unavailable' | 'signed_out' | 'error'

/** The usage of one Command Code Account at `checkedAt`. */
export interface CommandCodeAccountUsage {
  accountId: string
  status: CommandCodeUsageStatus
  /** Plan name from the API (`goat`, …). Never a credential. */
  planType: string | null
  windows: CommandCodeUsageWindow[]
  /** Unix epoch milliseconds of the read. */
  checkedAt: number
  /** Reason for `error` or `unavailable`. Never holds login details. */
  message: string | null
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
