/**
 * One-way import of the MCP servers another CLI already configured.
 *
 * The preview lists what the host found (`~/.commandcode/mcp.json`, Cursor,
 * Claude Code / Desktop, ...) with the transport, the env/header names and
 * whether a value looks like a credential. It never carries a value: the
 * commit re-reads the same files on the host and moves each credential into the
 * encrypted vault, leaving `${NAME}` in Trellis's config. Trellis never writes
 * those files back, so an import cannot rotate another tool's token.
 */

import { invoke } from '@tauri-apps/api/core'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { webServerMcpImport } from '@/lib/web-server-api'

export interface ImportedPair {
  name: string
  hasValue: boolean
  sensitive: boolean
}

export interface ImportedServer {
  name: string
  transport: string
  command?: string
  args: string[]
  url?: string
  env: ImportedPair[]
  headers: ImportedPair[]
  source: string
  duplicateOf?: string
}

export interface ImportSource {
  path: string
  servers: number
}

export interface ImportSkipped {
  path: string
  reason: string
}

export interface ImportPreview {
  sources: ImportSource[]
  skipped: ImportSkipped[]
  servers: ImportedServer[]
}

const EMPTY: ImportPreview = { sources: [], skipped: [], servers: [] }

/** What the host's CLI config files hold. A failure reads as "nothing found". */
export async function previewMcpImport(): Promise<ImportPreview> {
  try {
    if (isTauriContext()) {
      return await invoke<ImportPreview>('mcp_import_preview', { paths: null })
    }
    const result = await webServerMcpImport.preview()
    if (!result.success) {
      void logFrontendError({
        level: 'warn',
        source: 'mcp-import.preview',
        message: `MCP import preview failed (${result.code})`
      })
      return EMPTY
    }
    return (result.data as ImportPreview) ?? EMPTY
  } catch (error) {
    void logFrontendError({
      level: 'error',
      source: 'mcp-import.preview',
      message: `MCP import preview failed (${String(error)})`
    })
    return EMPTY
  }
}

/** Copy the picked servers into Trellis. Returns the names that were added. */
export async function commitMcpImport(
  picks: { source: string; name: string }[]
): Promise<string[]> {
  if (picks.length === 0) return []
  try {
    if (isTauriContext()) {
      return await invoke<string[]>('mcp_import_commit', { servers: picks })
    }
    const result = await webServerMcpImport.commit(picks)
    if (!result.success) {
      void logFrontendError({
        level: 'error',
        source: 'mcp-import.commit',
        message: `MCP import failed (${result.code})`
      })
      return []
    }
    return result.data ?? []
  } catch (error) {
    void logFrontendError({
      level: 'error',
      source: 'mcp-import.commit',
      message: `MCP import failed (${String(error)})`
    })
    return []
  }
}

/** A stable key for one previewed server: its file plus its name. */
export function importKey(server: ImportedServer): string {
  return `${server.source}\u0000${server.name}`
}
