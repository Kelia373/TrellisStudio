import type { TunnelMode } from '@shared/types/ipc.types'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'

const QUICK_TUNNEL: TunnelMode = { mode: 'quick' }

export function TunnelAddressSettings({
  saved = QUICK_TUNNEL,
  loading = false,
  error: loadError = null,
  disabled = false,
  adminText = 'Turned off by your administrator',
  running = false,
  onSave,
  onRetry
}: {
  saved?: TunnelMode
  loading?: boolean
  error?: string | null
  running?: boolean
  adminText?: string | null
  disabled?: boolean
  onSave: (mode: TunnelMode) => Promise<void>
  onRetry?: () => void
}): React.JSX.Element {
  const [mode, setMode] = useState<TunnelMode['mode']>(saved.mode)
  const [tunnelId, setTunnelId] = useState(saved.mode === 'named' ? saved.tunnelId : '')
  const [credentialsFile, setCredentialsFile] = useState(
    saved.mode === 'named' ? saved.credentialsFile : ''
  )
  const [hostname, setHostname] = useState(saved.mode === 'named' ? saved.hostname : '')
  const [url, setUrl] = useState(saved.mode === 'external' ? saved.url : '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [success, setSuccess] = useState(false)
  const preserveDraft = useRef(false)
  useEffect(() => {
    if (preserveDraft.current) return
    setMode(saved.mode)
    if (saved.mode === 'named') {
      setTunnelId(saved.tunnelId)
      setCredentialsFile(saved.credentialsFile)
      setHostname(saved.hostname)
    }
    if (saved.mode === 'external') setUrl(saved.url)
  }, [saved])
  const submit = async () => {
    setError(null)
    setSuccess(false)
    const value: TunnelMode =
      mode === 'named'
        ? { mode, tunnelId, credentialsFile, hostname }
        : mode === 'external'
          ? { mode, url }
          : { mode }
    if (mode === 'external') {
      try {
        const parsed = new URL(url)
        if (
          parsed.protocol !== 'https:' ||
          !parsed.hostname ||
          parsed.username ||
          parsed.password ||
          url.includes('?') ||
          url.includes('#')
        ) {
          setError('public URL requires HTTPS without userinfo, query or fragment')
          return
        }
      } catch {
        setError('invalid public URL')
        return
      }
    }
    if (
      mode === 'named' &&
      (!tunnelId.trim() ||
        !credentialsFile.trim() ||
        !hostname ||
        !/^[a-zA-Z0-9.-]+$/.test(hostname))
    ) {
      setError('invalid named tunnel configuration')
      return
    }
    setBusy(true)
    preserveDraft.current = true
    try {
      await onSave(value)
      preserveDraft.current = false
      setSuccess(true)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : typeof err === 'object' && err && 'message' in err
            ? String(err.message)
            : String(err)
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3">
      {disabled && adminText && <p className="text-sm text-muted-foreground">{adminText}</p>}
      {running && (
        <p className="text-xs text-muted-foreground">
          Turn remote access off to change the address.
        </p>
      )}
      {loading && <Spinner label="Loading tunnel address" />}
      {loadError && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {loadError}
          </p>
          <Button variant="secondary" size="xs" onClick={onRetry}>
            Try again
          </Button>
        </>
      )}
      <fieldset
        disabled={disabled || running || loading || busy || !!loadError}
        className="space-y-3"
      >
        <Label htmlFor="tunnel-mode">Tunnel address</Label>
        <Select
          value={mode}
          onValueChange={(value) => {
            setMode(value as TunnelMode['mode'])
            setError(null)
            setSuccess(false)
          }}
        >
          <SelectTrigger id="tunnel-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="quick">Quick tunnel</SelectItem>
            <SelectItem value="named">Named Cloudflare tunnel</SelectItem>
            <SelectItem value="external">Use my own URL</SelectItem>
          </SelectContent>
        </Select>
        {mode === 'named' && (
          <>
            <Label htmlFor="tunnel-id">Tunnel ID</Label>
            <Input id="tunnel-id" value={tunnelId} onChange={(e) => setTunnelId(e.target.value)} />
            <Label htmlFor="tunnel-credentials">Credentials file path</Label>
            <Input
              id="tunnel-credentials"
              value={credentialsFile}
              onChange={(e) => setCredentialsFile(e.target.value)}
            />
            <Label htmlFor="tunnel-hostname">Hostname</Label>
            <Input
              id="tunnel-hostname"
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Provision DNS and Cloudflare credentials on the host. Enter only the file path.
            </p>
            {hostname && <p className="text-sm break-all">https://{hostname}</p>}
          </>
        )}
        {mode === 'external' && (
          <>
            <Label htmlFor="tunnel-url">HTTPS URL</Label>
            <Input id="tunnel-url" value={url} onChange={(e) => setUrl(e.target.value)} />
            <p className="text-xs text-muted-foreground">
              Route this address to the host before saving.
            </p>
          </>
        )}
        <p className="text-xs text-muted-foreground">
          {mode === 'quick'
            ? 'This address changes every time the tunnel restarts'
            : 'This address stays the same across restarts'}
        </p>
        <Button variant="secondary" size="xs" onClick={() => void submit()}>
          {busy ? 'Saving…' : 'Save and start tunnel'}
        </Button>
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {success && (
        <p role="status" className="text-xs text-muted-foreground">
          Tunnel address saved
        </p>
      )}
    </div>
  )
}
