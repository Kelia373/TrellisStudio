import type { RemoteStatus, TunnelMode } from '@shared/types/ipc.types'
import { useEffect, useState } from 'react'
import { postJson } from '@/lib/ipc/http'
import { invokeIpc } from '@/lib/ipc/tauri'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useRemoteStatusStore } from '@/stores/remote-status-store'

interface TunnelStatus {
  tunnelUrl?: string | null
  tunnelMode?: TunnelMode | null
  tunnelConfigError?: string | null
  tunnel?: string | null
}
export function useTunnelAddress(enabled = true) {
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
    const load = async () => {
      if (inFlight) return
      inFlight = true
      try {
        let status: TunnelStatus
        if (isTauriContext()) {
          const result = await invokeIpc<RemoteStatus & TunnelStatus>('remote_server_status')
          if (!result.success) throw new Error(result.error)
          status = result.data
        } else {
          const result = await postJson<TunnelStatus>('/server/tunnel/status', {})
          if (!result.success) throw new Error(result.error)
          status = result.data
        }
        if (status.tunnelConfigError) throw new Error(status.tunnelConfigError)
        if (!cancelled) {
          setError(null)
          const mode = status.tunnelMode ?? { mode: 'quick' as const }
          setSaved((previous) =>
            JSON.stringify(previous) === JSON.stringify(mode) ? previous : mode
          )
          setShareUrl(status.tunnel ?? status.tunnelUrl ?? null)
        }
      } catch {
        if (!cancelled) {
          setError('Could not load the tunnel address.')
          setShareUrl(null)
        }
      } finally {
        inFlight = false
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    const poll = window.setInterval(() => void load(), 3000)
    return () => {
      window.clearInterval(poll)
      cancelled = true
    }
  }, [attempt, enabled])
  const save = async (mode: TunnelMode, allowWrites = false) => {
    void logFrontendError({
      level: 'info',
      source: 'TunnelAddress',
      message: 'Saving tunnel address'
    })
    try {
      if (isTauriContext()) {
        const result = await invokeIpc<RemoteStatus>('remote_server_start', {
          tunnelMode: mode,
          allowWrites
        })
        if (!result.success) throw new Error(result.error)
        useRemoteStatusStore.getState().setStatus(result.data)
        setShareUrl(result.data.tunnelUrl)
      } else {
        const result = await postJson<TunnelStatus>('/server/tunnel', mode)
        if (!result.success) throw new Error(result.error)
        setShareUrl(result.data.tunnel ?? null)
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
