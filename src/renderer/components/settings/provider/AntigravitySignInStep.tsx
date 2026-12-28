import {
  ANTIGRAVITY_GOOGLE_METHOD,
  type AntigravityAccountView
} from '@shared/types/antigravity-accounts.types'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Globe } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import {
  ANTIGRAVITY_SIGN_IN_METHODS,
  cancelAntigravitySignIn,
  isAntigravitySignInCancelled,
  signInAntigravityAccount
} from '@/lib/antigravity-account-sign-in'
import { openerApi } from '@/lib/api'
import { useAcpStore } from '@/stores/acp-store'
import { AccountSignInWaiting, AccountStepHeader } from './account-dialog-parts'
import { accountErrorText } from './account-error'

/**
 * The Antigravity "Sign in" step: pick a Google account or Gemini Enterprise,
 * then wait while the browser sign-in window shows the Google page. Same
 * layout as the Claude and Codex sign-in steps.
 */
export function AntigravitySignInStep({
  accountName,
  method,
  starting = false,
  error,
  onPick,
  onCancel,
  onReopen = null
}: {
  accountName: string
  /** The method that is running, or null while the user picks one. */
  method: string | null
  /** True while the Antigravity agent itself is still starting. */
  starting?: boolean
  error: string | null
  onPick: (methodId: string) => void
  onCancel: () => void
  /** Reopen the browser authorization page without displaying its URL. */
  onReopen?: (() => void) | null
}): React.JSX.Element {
  const description =
    method === null
      ? 'Antigravity accounts use a Google login. Sign in with a Google account, or with Gemini Enterprise for a work account.'
      : starting
        ? 'Antigravity is starting. Your browser opens the Google sign-in page as soon as it is ready.'
        : method === ANTIGRAVITY_GOOGLE_METHOD
          ? 'The sign-in window opened Google. Sign in with the account you want to add, then come back here.'
          : 'The sign-in window opened Google. Sign in with your Gemini Enterprise account, then come back here.'
  return (
    <>
      <AccountStepHeader
        tone="muted"
        icon={<Globe size={15} />}
        title={`Sign in to ${accountName}`}
      >
        {description}
      </AccountStepHeader>
      {method === null ? (
        <div className="grid gap-2">
          {ANTIGRAVITY_SIGN_IN_METHODS.map((option) => (
            <Button
              key={option.id}
              type="button"
              size="sm"
              variant={option.id === ANTIGRAVITY_GOOGLE_METHOD ? 'default' : 'secondary'}
              onClick={() => onPick(option.id)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      ) : (
        <AccountSignInWaiting
          label={
            starting
              ? 'Starting Antigravity… this can take up to a minute on Windows.'
              : 'Waiting for the sign-in in your browser…'
          }
        />
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        {onReopen ? (
          <Button variant="outline" size="sm" onClick={onReopen}>
            Open sign-in page
          </Button>
        ) : null}
      </DialogFooter>
    </>
  )
}

/**
 * Runs an Antigravity sign-in: the method pick, then the wait. `onRunningChange`
 * reports a running sign-in, so the dialog can react to it. Without `onFailed`
 * a failure shows its reason here and the pick comes back.
 */
export function AntigravitySignInRun({
  account,
  onRunningChange,
  onSignedIn,
  onFailed,
  onCancel
}: {
  account: AntigravityAccountView
  onRunningChange: (running: boolean) => void
  onSignedIn: () => void
  onFailed?: (reason: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [method, setMethod] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [agentId, setAgentId] = useState<string | null>(null)
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const activeRef = useRef(false)
  const attemptRef = useRef(0)
  const mountedRef = useRef(true)
  const pendingSignIn = useAcpStore((s) => (agentId ? s.pendingSignIn[agentId] : undefined))

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      attemptRef.current += 1
      if (activeRef.current) {
        activeRef.current = false
        void cancelAntigravitySignIn(account.id)
      }
    }
  }, [account.id])

  useEffect(() => {
    if (pendingSignIn?.kind !== 'browser') return
    if (!/^https?:\/\//i.test(pendingSignIn.url)) return
    // Keep the URL only in memory for a safe re-open button. Never render or
    // log it: it carries OAuth state/code.
    setAuthUrl(pendingSignIn.url)
  }, [pendingSignIn])

  const start = async (methodId: string): Promise<void> => {
    const attempt = ++attemptRef.current
    activeRef.current = true
    setMethod(methodId)
    setStarting(true)
    setError(null)
    setAgentId(null)
    setAuthUrl(null)
    onRunningChange(true)
    try {
      await signInAntigravityAccount(account.id, methodId, (startedAgentId) => {
        if (attemptRef.current !== attempt || !mountedRef.current) return
        setStarting(false)
        setAgentId(startedAgentId)
      })
      if (attemptRef.current !== attempt || !mountedRef.current) return
      activeRef.current = false
      onRunningChange(false)
      onSignedIn()
    } catch (err) {
      if (attemptRef.current !== attempt || !mountedRef.current) return
      activeRef.current = false
      onRunningChange(false)
      setStarting(false)
      setAgentId(null)
      setAuthUrl(null)
      if (isAntigravitySignInCancelled(err)) {
        setMethod(null)
        setError(null)
        return
      }
      if (onFailed) {
        onFailed(accountErrorText(err))
        return
      }
      setError(accountErrorText(err))
      setMethod(null)
    }
  }

  const handleCancel = (): void => {
    attemptRef.current += 1
    if (activeRef.current) {
      activeRef.current = false
      void cancelAntigravitySignIn(account.id)
    }
    setMethod(null)
    setStarting(false)
    setError(null)
    setAgentId(null)
    setAuthUrl(null)
    onRunningChange(false)
    onCancel()
  }

  const handleReopen = (): void => {
    if (!authUrl) return
    // Web: the facade opens the window inside this click gesture. Never log or
    // render the URL.
    void openerApi.openUrlWithSystemBrowser(authUrl).then((result) => {
      if (!result.success) toast.error('Could not open the sign-in page.')
    })
  }

  return (
    <AntigravitySignInStep
      accountName={account.name}
      method={method}
      starting={starting}
      error={error}
      onPick={(methodId) => void start(methodId)}
      onCancel={handleCancel}
      onReopen={method !== null && authUrl ? handleReopen : null}
    />
  )
}
