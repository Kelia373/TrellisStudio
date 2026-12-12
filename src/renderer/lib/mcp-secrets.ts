/**
 * The shared secret vault, from the renderer — canonical facade.
 *
 * An MCP server's `env` / `headers` values can be kept out of `store.json` and
 * in the host's vault instead: the settings form saves the value here and the
 * stored config keeps `${NAME}`, which the host expands in memory when it
 * probes or starts the server.
 *
 * Rules this facade keeps:
 * - A value only ever travels *to* the host. `configured()` answers whether a
 *   name is set; no call returns a value, so nothing here can leak one.
 * - The route (`POST /secrets/*`) is the capability of record; the desktop
 *   `invoke` path delegates to the same Rust `SecretService`.
 * - Failures are normalized to `{ ok: false, message }` and logged without the
 *   value.
 */

import { invoke } from '@tauri-apps/api/core'
import { logFrontendError } from '@/lib/log-api'
import type { KeyValueRow, McpServerDraft } from '@/lib/mcp-server-draft'
import { isTauriContext } from '@/lib/tauri-runtime'
import { webServerSecrets } from '@/lib/web-server-api'

/** The domain a secret belongs to (`{scope}:{owner}:{name}` on the host). */
export type SecretScope = 'automation' | 'mcp' | 'provider'

export interface SecretOutcome {
  ok: boolean
  /** A value-free reason, for a toast. */
  message?: string
}

const SCOPE_LABEL: Record<SecretScope, string> = {
  automation: 'Automation secret',
  mcp: 'MCP secret',
  provider: 'Provider key'
}

/**
 * Save `value` under `{scope, owner, name}`. Never logs or returns the value.
 */
export async function saveSecret(
  scope: SecretScope,
  owner: string,
  name: string,
  value: string
): Promise<SecretOutcome> {
  try {
    if (isTauriContext()) {
      await invoke('secret_set', { scope, owner, name, value })
    } else {
      const result = await webServerSecrets.set(scope, owner, name, value)
      if (!result.success) return { ok: false, message: result.error || result.code }
    }
    void logFrontendError({
      level: 'info',
      source: 'mcp-secrets.saveSecret',
      message: `${SCOPE_LABEL[scope]} ${name} saved for ${owner}`
    })
    return { ok: true }
  } catch (error) {
    void logFrontendError({
      level: 'error',
      source: 'mcp-secrets.saveSecret',
      message: `${SCOPE_LABEL[scope]} ${name} could not be saved (${String(error)})`
    })
    return { ok: false, message: String(error) }
  }
}

/** Delete `{scope, owner, name}`; a name that is not set is fine. */
export async function deleteSecret(
  scope: SecretScope,
  owner: string,
  name: string
): Promise<SecretOutcome> {
  try {
    if (isTauriContext()) {
      await invoke('secret_delete', { scope, owner, name })
    } else {
      const result = await webServerSecrets.delete(scope, owner, name)
      if (!result.success) return { ok: false, message: result.error || result.code }
    }
    return { ok: true }
  } catch (error) {
    void logFrontendError({
      level: 'error',
      source: 'mcp-secrets.deleteSecret',
      message: `Secret ${name} could not be deleted (${String(error)})`
    })
    return { ok: false, message: String(error) }
  }
}

/**
 * Which of `names` are configured. A host failure reads as "none configured",
 * which is the safe answer: the form then offers to save the value again.
 */
export async function configuredSecrets(
  scope: SecretScope,
  owner: string,
  names: string[]
): Promise<Record<string, boolean>> {
  if (names.length === 0) return {}
  try {
    if (isTauriContext()) {
      return await invoke<Record<string, boolean>>('secret_configured', { scope, owner, names })
    }
    const result = await webServerSecrets.configured(scope, owner, names)
    return result.success ? (result.data ?? {}) : {}
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'mcp-secrets.configuredSecrets',
      message: `Secret state could not be read (${String(error)})`
    })
    return {}
  }
}

/** `${NAME}` — the reference the stored config keeps for a vault value. */
export function secretReference(name: string): string {
  return `\${${name}}`
}

/** The literal `${NAME}` a hint shows; a plain string cannot hold it. */
export const SECRET_REFERENCE_SAMPLE = `\${NAME}`

/**
 * Turn every row the user marked secure into a vault entry: the value goes to
 * the host under `{ scope: 'mcp', owner }` and the draft row keeps `${name}`,
 * so the config that gets stored never holds the value. A row whose value is
 * already a `${VAR}` reference, or that is not marked secure, is left alone.
 *
 * Returns the draft to save and the names that could not be stored; the caller
 * must not save the server when `failed` is not empty (the value would either
 * be lost or written to `store.json` in plaintext).
 */
export async function stageSecureRows(
  draft: McpServerDraft,
  owner: string
): Promise<{ draft: McpServerDraft; failed: string[] }> {
  const failed: string[] = []
  const stage = async (rows: KeyValueRow[]): Promise<KeyValueRow[]> => {
    const next: KeyValueRow[] = []
    for (const row of rows) {
      const name = row.name.trim()
      const value = row.value
      if (!row.secure || name === '' || value === '' || isSecretReference(value)) {
        next.push(row)
        continue
      }
      const outcome = await saveSecret('mcp', owner, name, value)
      if (!outcome.ok) {
        failed.push(name)
        next.push(row)
        continue
      }
      next.push({ ...row, value: secretReference(name) })
    }
    return next
  }
  return {
    draft: {
      ...draft,
      remote: { ...draft.remote, headers: await stage(draft.remote.headers) },
      local: { ...draft.local, env: await stage(draft.local.env) }
    },
    failed
  }
}

/** Whether a value already refers to a variable instead of holding one. */
export function isSecretReference(value: string): boolean {
  return /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(value.trim())
}
