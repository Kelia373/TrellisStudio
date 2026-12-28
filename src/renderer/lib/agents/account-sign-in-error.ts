import type { AgentConfig } from '@/lib/acp-api'
import { classifySetupError, formatAcpSpawnError } from './acp-spawn-errors'

export type AccountSignInStage = 'prepare' | 'sign-in'

/**
 * A classified account sign-in failure. `prepare` means the provider's agent
 * (or its adapter) never became ready; `sign-in` means the agent was ready but
 * the authentication step failed. The message is already user-facing and
 * contains no raw path stack.
 */
export class AccountSignInError extends Error {
  readonly code = 'ACCOUNT_SIGN_IN'
  readonly provider: string
  readonly stage: AccountSignInStage

  constructor(provider: string, stage: AccountSignInStage, detail: string) {
    super(
      stage === 'prepare'
        ? `Could not prepare the ${provider} agent: ${detail}`
        : `Could not sign in to ${provider}: ${detail}`
    )
    this.name = 'AccountSignInError'
    this.provider = provider
    this.stage = stage
  }
}

/**
 * Strip raw stderr tails, npm diagnostics, file paths, URLs and stack frames.
 * These strings come from adapter process output and often contain the user's
 * home directory or private installation paths; they must not reach the UI.
 */
export function sanitizeAccountErrorDetail(raw: unknown): string {
  let text = raw instanceof Error ? raw.message : String(raw ?? '')
  // The host appends the child's stderr tail after this marker.
  text = text.replace(/\n?agent stderr:\s*[\s\S]*$/i, '')
  text = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:npm\s+(?:error|err!)\b|at\s+\S+\s*\(|at\s+\S+:\d+)/i.test(line))
    .join('\n')
  text = text.replace(
    /(?:[A-Za-z]:[\\/][^\s"'<>]+|\/(?:Users|home|root|tmp|var|opt|usr|etc|private|mnt|Volumes)(?:\/[^\s"'<>]*)?)/g,
    '<path>'
  )
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
  text = text.replace(/\s+/g, ' ').trim()
  return text
}

/** User-facing preparation failure for an account sign-in spawn. */
export function prepareAccountSignInError(
  provider: string,
  raw: unknown,
  config?: Pick<AgentConfig, 'command'>
): AccountSignInError {
  const classified = classifySetupError(raw, config)
  const formatted =
    classified.category === 'spawn'
      ? formatAcpSpawnError(raw, config)
      : classified.category === 'transport'
        ? 'The agent connection closed while it was starting. Try again.'
        : classified.detail
  const detail =
    sanitizeAccountErrorDetail(formatted) || 'The agent did not finish starting. Try again.'
  return new AccountSignInError(provider, 'prepare', detail)
}

/** User-facing authentication failure after the account sign-in agent is ready. */
export function signInAccountSignInError(provider: string, raw: unknown): AccountSignInError {
  const detail = sanitizeAccountErrorDetail(raw) || 'The sign-in did not finish. Try again.'
  return new AccountSignInError(provider, 'sign-in', detail)
}
