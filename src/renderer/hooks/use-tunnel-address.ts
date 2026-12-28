import type { TunnelMode } from '@shared/types/ipc.types'
import { useEffect, useState } from 'react'
import { bodyToResult, postJson, serverBase } from '@/lib/ipc/http'
import { logFrontendError } from '@/lib/log-api'
import { remoteServerApi } from '@/lib/tauri-remote-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { authHeader, getWebAuthToken } from '@/lib/web-auth-token'
import { useRemoteStatusStore } from '@/stores/remote-status-store'

interface TunnelStatus {
  tunnelUrl?: string | null
  tunnelMode?: TunnelMode | null
  tunnelConfigError?: string | null
  tunnel?: string | null
}

/**
 * Resolve the copyable share URL without requiring a secret in the read-only
 * status route. External ingress targets the server this client already talks
 * to, so its token is the browser's own web-auth token. A bare quick/named URL
 * keeps a tokenized URL obtained from the save/start response, but otherwise
 * uses the administrator-only share route when host-local proof is available;
 * other clients retain the ordinary LAN QR fallback.
 */
function shareUrlFromStatus(status: TunnelStatus, previous: string | null): string | null {
  const url = status.tunnel ?? status.tunnelUrl ?? null
  if (!url) return null
  if (url.includes('#token=')) return url
  if (previous?.startsWith(`${url}#token=`)) return previous
  if (status.tunnelMode?.mode === 'external') {
    const token = getWebAuthToken()
    return token ? `${url}#token=${encodeURIComponent(token)}` : url
  }
  return null
}
// A host launcher may bootstrap its private credential in the fragment.
// Keep it tab-local; ordinary bearer-authenticated browsers never receive it.
function hostLocalCredential(): string | undefined {
  try {
    const fragment = new URLSearchParams(window.location.hash.slice(1))
    const supplied = fragment.get('hostLocalToken')
    if (supplied) {
      window.sessionStorage.setItem('troupe.hostLocalToken', supplied)
      fragment.delete('hostLocalToken')
      window.history.replaceState(
        null,
        '',
        window.location.pathname +
          window.location.search +
          (fragment.size ? `#${fragment.toString()}` : '')
      )
    }
    return supplied ?? window.sessionStorage.getItem('troupe.hostLocalToken') ?? undefined
  } catch {
    return undefined
  }
}
export function useTunnelAddress(enabled = true, hostLocalProof = hostLocalCredential()) {
  const [saved, setSaved] = useState<TunnelMode>({ mode: 'quick' })
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const refresh = () => setAttempt((n) => n + 1)
    window.addEventListener('troupe:tunnel-address-changed', refresh)
    return () => window.removeEventListener('troupe:tunnel-address-changed', refresh)
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry reloads the host selection
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    setLoading(true)
    setError(null)
    let inFlight = false
    const isPageVisible = () =>
      typeof document === 'undefined' || document.visibilityState === 'visible'

    const load = async () => {
      if (cancelled || inFlight) return
      inFlight = true
      try {
        let status: TunnelStatus
        if (isTauriContext()) {
          // Desktop: `useRemoteProjects` keeps the shared status store fresh
          // every 3s. Prefer that snapshot over a second identical status IPC
          // from every mounted tunnel-address consumer.
          const sharedStatus = useRemoteStatusStore.getState().status
          if (sharedStatus) {
            status = sharedStatus
          } else {
            const result = await remoteServerApi.status()
            if (!result.success) throw new Error(result.error)
            status = result.data
            // Seed the shared store so other consumers (and our own next poll)
            // reuse this answer instead of issuing a second status IPC.
            useRemoteStatusStore.getState().setStatus(result.data)
          }
        } else {
          const result = await postJson<TunnelStatus>('/server/tunnel/status', {})
          if (!result.success) throw new Error(result.error)
          status = result.data
          if (hostLocalProof && status.tunnel && status.tunnelMode?.mode !== 'external') {
            const response = await fetch(`${serverBase()}/server/tunnel/share`, {
              method: 'POST',
              headers: { ...authHeader(), 'x-troupe-host-local': hostLocalProof }
            })
            const shared = bodyToResult<TunnelStatus>(await response.json())
            if (shared?.success) status = shared.data
          }
        }
        if (status.tunnelConfigError) {
          if (!cancelled) {
            setError('Could not load the tunnel address.')
            setShareUrl(null)
          }
          return
        }
        if (!cancelled) {
          setError(null)
          const mode = status.tunnelMode ?? { mode: 'quick' as const }
          setSaved((previous) =>
            JSON.stringify(previous) === JSON.stringify(mode) ? previous : mode
          )
          setShareUrl((previous) => shareUrlFromStatus(status, previous))
        }
      } catch {
        if (!cancelled) {
          setError(isTauriContext() ? 'Could not load the tunnel address.' : null)
          setShareUrl(null)
        }
      } finally {
        inFlight = false
        if (!cancelled) setLoading(false)
      }
    }

    let poll: ReturnType<typeof setInterval> | undefined
    const stopPolling = () => {
      if (poll === undefined) return
      window.clearInterval(poll)
      poll = undefined
    }
    const startPolling = () => {
      if (cancelled || poll !== undefined || !isPageVisible()) return
      void load()
      poll = window.setInterval(() => void load(), 3000)
    }
    const onVisibilityChange = () => {
      if (isPageVisible()) startPolling()
      else stopPolling()
    }

    // Desktop: react immediately when the shared status store changes instead
    // of waiting up to 3s for our own timer (still no duplicate IPC).
    const unsubscribeShared =
      isTauriContext() && typeof useRemoteStatusStore.subscribe === 'function'
        ? useRemoteStatusStore.subscribe(() => {
            if (isPageVisible()) void load()
          })
        : undefined

    startPolling()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stopPolling()
      unsubscribeShared?.()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      cancelled = true
    }
  }, [attempt, enabled, hostLocalProof])
  const save = async (mode: TunnelMode, allowWrites = false) => {
    void logFrontendError({
      level: 'info',
      source: 'TunnelAddress',
      message: 'Saving tunnel address'
    })
    try {
      if (isTauriContext()) {
        const result = await remoteServerApi.start({
          tunnelMode: mode,
          allowWrites
        })
        if (!result.success) throw new Error(result.error)
        useRemoteStatusStore.getState().setStatus(result.data)
        setShareUrl(shareUrlFromStatus(result.data, null))
      } else {
        const result = await postJson<TunnelStatus>('/server/tunnel', mode)
        if (!result.success) throw new Error(result.error)
        setShareUrl(shareUrlFromStatus(result.data, null))
      }
      setSaved(mode)
      window.dispatchEvent(new Event('troupe:tunnel-address-changed'))
    } catch (error) {
      window.dispatchEvent(new Event('troupe:tunnel-address-changed'))
      void logFrontendError({
        level: 'warn',
        source: 'TunnelAddress',
        message: 'Saving tunnel address failed'
      })
      throw error
    }
  }
  return { saved, shareUrl, loading, error, save, retry: () => setAttempt((n) => n + 1) }
}
