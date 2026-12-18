import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { logFrontendError } from '@/lib/log-api'
import {
  commitMcpImport,
  type ImportedServer,
  type ImportPreview,
  importKey,
  previewMcpImport
} from '@/lib/mcp-import'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'

const LOG_SOURCE = 'settings.McpImportDialog'

/** Where a server would come from, for the row's second line. */
function sourceLine(server: ImportedServer): string {
  const target = server.url ?? [server.command, ...server.args].filter(Boolean).join(' ')
  return `${server.transport} · ${target}`
}

/** The env/header names that would move into the encrypted vault. */
function sensitiveNames(server: ImportedServer): string[] {
  return [...server.env, ...server.headers]
    .filter((pair) => pair.sensitive && pair.hasValue)
    .map((pair) => pair.name)
}

/**
 * "Import from another app": reads the MCP servers Cursor, Claude Code / Desktop
 * or Command Code already configured and copies the picked ones into Trellis,
 * moving each credential into the encrypted vault. One-way by design — Trellis
 * never writes those files.
 */
export function useMcpImportDialog(): {
  open: () => void
  element: React.JSX.Element
} {
  const [isOpen, setIsOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const loadMcpServers = useAcpStore((state) => state.loadMcpServers)

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    setLoading(true)
    void previewMcpImport().then((found) => {
      if (cancelled) return
      setPreview(found)
      setSelected(
        new Set(
          found.servers.filter((server) => !server.duplicateOf).map((server) => importKey(server))
        )
      )
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [isOpen])

  const open = (): void => setIsOpen(true)

  const toggle = (server: ImportedServer, next: boolean): void => {
    setSelected((previous) => {
      const keys = new Set(previous)
      if (next) keys.add(importKey(server))
      else keys.delete(importKey(server))
      return keys
    })
  }

  const commit = async (): Promise<void> => {
    const servers = preview?.servers ?? []
    const picks = servers
      .filter((server) => selected.has(importKey(server)))
      .map((server) => ({ source: server.source, name: server.name }))
    if (picks.length === 0) return
    setCommitting(true)
    try {
      const added = await commitMcpImport(picks)
      if (added.length === 0) {
        toast.error('Nothing was imported. The servers may already be in Trellis.')
        return
      }
      await loadMcpServers()
      void logFrontendError({
        level: 'info',
        source: LOG_SOURCE,
        message: `Imported ${added.length} MCP server(s) from another app`
      })
      toast.success(`Imported ${added.length} MCP server${added.length === 1 ? '' : 's'}`, {
        description: 'Tokens moved into the encrypted vault. Start a new chat to use these servers.'
      })
      setIsOpen(false)
    } finally {
      setCommitting(false)
    }
  }

  const servers = preview?.servers ?? []
  const importable = servers.filter((server) => !server.duplicateOf)
  const nothing = !loading && importable.length === 0

  return {
    open,
    element: (
      <Dialog open={isOpen} onOpenChange={(next) => (!committing ? setIsOpen(next) : undefined)}>
        <DialogContent className="max-h-[88dvh] overflow-y-auto overscroll-contain sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Import MCP servers</DialogTitle>
            <DialogDescription>
              From the apps on this computer. Tokens are moved into the encrypted vault; Trellis
              never writes these files back.
            </DialogDescription>
          </DialogHeader>

          {loading ? (
            <p className="py-6 text-sm text-muted-foreground">Looking for MCP servers…</p>
          ) : nothing ? (
            <SettingsNotice tone="info">
              No MCP servers found in another app's config.{' '}
              {preview && preview.sources.length === 0
                ? 'Checked Cursor, Claude, Command Code and Windsurf.'
                : null}
            </SettingsNotice>
          ) : (
            <ul className="flex flex-col gap-2">
              {servers.map((server) => {
                const key = importKey(server)
                const duplicate = Boolean(server.duplicateOf)
                const secrets = sensitiveNames(server)
                return (
                  <li
                    key={key}
                    className={cn(
                      'flex items-start gap-3 rounded-lg border border-border px-3 py-2.5',
                      duplicate && 'opacity-60'
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">{server.name}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {sourceLine(server)}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {duplicate
                          ? 'Already in Trellis'
                          : secrets.length > 0
                            ? `${secrets.length} value${secrets.length === 1 ? '' : 's'} to encrypt: ${secrets.join(', ')}`
                            : server.source}
                      </p>
                    </div>
                    <Switch
                      checked={selected.has(key)}
                      disabled={duplicate}
                      aria-label={`Import ${server.name}`}
                      onCheckedChange={(next) => toggle(server, next)}
                    />
                  </li>
                )
              })}
            </ul>
          )}

          {preview && preview.skipped.length > 0 ? (
            <SettingsNotice tone="warning">
              Skipped {preview.skipped.length} file{preview.skipped.length === 1 ? '' : 's'}:{' '}
              {preview.skipped.map((entry) => `${entry.path} (${entry.reason})`).join('; ')}
            </SettingsNotice>
          ) : null}

          <DialogFooter className="gap-2 sm:space-x-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={committing}
              onClick={() => setIsOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={loading || committing || selected.size === 0}
              onClick={() => void commit()}
            >
              {committing
                ? 'Importing…'
                : `Import ${selected.size} server${selected.size === 1 ? '' : 's'}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }
}
