import type { CommandCodeAccountView } from '@shared/types/commandcode-accounts.types'
import { useId, useRef, useState } from 'react'
import { KeyRound } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { AccountGlyph } from './AccountGlyph'

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Explicit API-key fallback for one Command Code Account. It opens only from
 * the Account's menu, never on the default Sign in path, and clears the key
 * when cancelled, submitted, or closed.
 */
export function CommandCodeApiKeyDialog({
  account,
  onClose,
  onSubmit
}: {
  account: CommandCodeAccountView | null
  onClose: () => void
  onSubmit: (apiKey: string) => Promise<void>
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog
      open={account !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent className="max-h-[90dvh] gap-5 overflow-y-auto overscroll-contain sm:max-w-[400px]">
        {account && (
          <ApiKeyForm
            key={account.id}
            account={account}
            onBusyChange={setBusy}
            onClose={onClose}
            onSubmit={onSubmit}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function ApiKeyForm({
  account,
  onBusyChange,
  onClose,
  onSubmit
}: {
  account: CommandCodeAccountView
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onSubmit: (apiKey: string) => Promise<void>
}): React.JSX.Element {
  const inputId = useId()
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submitting = useRef(false)

  const trimmed = apiKey.trim()

  const close = (): void => {
    if (busy || submitting.current) return
    setApiKey('')
    setError(null)
    onClose()
  }

  const submit = async (): Promise<void> => {
    if (busy || submitting.current) return
    if (!trimmed) {
      setError('Enter a Command Code API key.')
      return
    }
    submitting.current = true
    setBusy(true)
    onBusyChange(true)
    setError(null)
    try {
      await onSubmit(trimmed)
      setApiKey('')
    } catch (err) {
      const raw = errorText(err)
      const safe = raw.split(trimmed).join('[redacted]')
      setApiKey('')
      setError(safe || 'Could not sign in with that API key.')
    } finally {
      submitting.current = false
      setBusy(false)
      onBusyChange(false)
    }
  }

  return (
    <>
      <DialogHeader className="flex-row items-start gap-3 space-y-0 text-left">
        <AccountGlyph tone="muted">
          <KeyRound size={15} />
        </AccountGlyph>
        <div className="flex flex-col gap-1">
          <DialogTitle>{`Sign in to ${account.name} with API key`}</DialogTitle>
          <p className="text-xs text-muted-foreground">
            Paste a Command Code API key for {account.name}. Use this only when the browser sign-in
            is unavailable.
          </p>
        </div>
      </DialogHeader>
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Label htmlFor={inputId} className="text-xs">
          API key
        </Label>
        <Input
          id={inputId}
          type="password"
          autoFocus
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={apiKey}
          disabled={busy}
          aria-invalid={error !== null}
          placeholder="Paste API key"
          onChange={(event) => {
            setApiKey(event.target.value)
            if (error) setError(null)
          }}
          className="h-9 font-mono"
        />
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </form>
      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={close} disabled={busy}>
          Cancel
        </Button>
        <Button size="sm" onClick={() => void submit()} disabled={busy} aria-busy={busy}>
          {busy ? 'Signing in…' : 'Sign in with API key'}
        </Button>
      </DialogFooter>
    </>
  )
}
