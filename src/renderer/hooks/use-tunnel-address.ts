import type { RemoteStatus, TunnelMode } from '@shared/types/ipc.types'
import { useEffect, useState } from 'react'
import { invokeIpc } from '@/lib/ipc/tauri'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { WebStoreSocket } from '@/lib/web-persistence-api'
import { useRemoteStatusStore } from '@/stores/remote-status-store'

let socket: WebStoreSocket | undefined
interface TunnelStatus {
  tunnelUrl?: string | null
  tunnelMode?: TunnelMode | null
  tunnel?: string | null
}
async function webRequest<T>(type: string, payload: unknown): Promise<T> {
  socket ??= new WebStoreSocket()
  return socket.request<T>(type as never, payload)
}
export function useTunnelAddress() {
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
    let cancelled = false
    setLoading(true)
    setError(null)
    const load = async () => {
      try {
        let status: TunnelStatus
        if (isTauriContext()) {
          const result = await invokeIpc<RemoteStatus & TunnelStatus>('remote_server_status')
          if (!result.success) throw new Error(result.error)
          status = result.data
        } else {
          status = await webRequest<TunnelStatus>('listeners_status', {})
        }
        if (!cancelled) {
          setSaved(status.tunnelMode ?? { mode: 'quick' })
          setShareUrl(status.tunnel ?? status.tunnelUrl ?? null)
        }
      } catch {
        if (!cancelled) setError('Could not load the tunnel address.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [attempt])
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
        const result = await webRequest<TunnelStatus>('listeners_set_tunnel', {
          enabled: true,
          tunnelMode: mode
        })
        setShareUrl(result.tunnel ?? null)
      }
      setSaved(mode)
      window.dispatchEvent(new Event('troupe:tunnel-address-changed'))
    } catch (error) {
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
