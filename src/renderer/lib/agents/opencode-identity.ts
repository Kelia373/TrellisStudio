/**
 * The single OpenCode identity rule shared by every renderer check (Item 234),
 * mirroring `crate::acp::config::is_opencode_identity` in the backend: an agent
 * runs OpenCode when its command leaf starts with `opencode` (quotes and path
 * stripped, case-insensitive) or its template/config id contains `opencode`.
 */
export interface OpenCodeIdentityInput {
  id?: string | null
  configId?: string | null
  templateId?: string | null
  command?: string | null
}

export function isOpenCodeIdentity(input: OpenCodeIdentityInput): boolean {
  if ((input.templateId ?? '').trim() === 'opencode') return true
  for (const value of [input.id, input.configId]) {
    if (typeof value === 'string' && value.toLowerCase().includes('opencode')) return true
  }
  const command = (input.command ?? '').trim().replace(/^["']+|["']+$/g, '')
  const leaf = command.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  return leaf.startsWith('opencode')
}
