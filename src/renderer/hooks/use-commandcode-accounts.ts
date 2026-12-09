import type { CommandCodeAccountsSnapshot } from '@shared/types/commandcode-accounts.types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { commandCodeAccountsApi } from '@/lib/commandcode-accounts-api'

/** How often the group re-reads the account while `cmdc login` runs. */
const SIGN_IN_POLL_MS = 2000
/** Give up waiting for the browser after five minutes. */
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000

export interface CommandCodeAccountsState {
  snapshot: CommandCodeAccountsSnapshot | null
  loading: boolean
  /** Why the Account list could not be read. */
  error: string | null
  /** True while `cmdc login` runs and the group waits for the browser. */
  signingIn: boolean
  reload: () => Promise<void>
  /** Open the CLI login console, then poll until the account is signed in. */
  startLogin: () => Promise<void>
  /** Troupe's display name for the one login. */
  rename: (name: string) => Promise<void>
  /** Runs `cmdc logout`. */
  logout: () => Promise<void>
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * The Command Code CLI's one local login, read on mount. `enabled: false`
 * reads nothing (a group that stays mounted but hidden).
 */
export function useCommandCodeAccounts(
  options: { enabled?: boolean } = {}
): CommandCodeAccountsState {
  const enabled = options.enabled ?? true
  const [snapshot, setSnapshot] = useState<CommandCodeAccountsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const mounted = useRef(true)

  const reload = useCallback(async () => {
    try {
      const next = await commandCodeAccountsApi.list()
      if (!mounted.current) return
      setSnapshot(next)
      setError(null)
    } catch (err) {
      if (mounted.current) setError(message(err))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  const startLogin = useCallback(async () => {
    await commandCodeAccountsApi.startLogin()
    if (mounted.current) setSigningIn(true)
  }, [])

  const rename = useCallback(
    async (name: string) => {
      await commandCodeAccountsApi.rename(name)
      await reload()
    },
    [reload]
  )

  const logout = useCallback(async () => {
    await commandCodeAccountsApi.logout()
    await reload()
  }, [reload])

  useEffect(() => {
    mounted.current = true
    if (!enabled) {
      return () => {
        mounted.current = false
      }
    }
    void reload()
    return () => {
      mounted.current = false
    }
  }, [reload, enabled])

  // While the CLI login runs, read the account until it is signed in or the
  // wait times out.
  useEffect(() => {
    if (!signingIn) return
    const timer = setInterval(() => void reload(), SIGN_IN_POLL_MS)
    const deadline = setTimeout(() => setSigningIn(false), SIGN_IN_TIMEOUT_MS)
    return () => {
      clearInterval(timer)
      clearTimeout(deadline)
    }
  }, [signingIn, reload])

  useEffect(() => {
    if (signingIn && snapshot?.accounts.some((account) => account.signedIn === true)) {
      setSigningIn(false)
    }
  }, [signingIn, snapshot])

  return { snapshot, loading, error, signingIn, reload, startLogin, rename, logout }
}
