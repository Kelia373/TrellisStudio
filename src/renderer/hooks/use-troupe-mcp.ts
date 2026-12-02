/**
 * Settings → Troupe MCP state: the host's status, refreshed while the page is
 * open so new connections and calls show up, and the changes the page makes.
 */

import type { IpcResult } from '@shared/types/ipc.types'
import type { TroupeMcpSettingsChange, TroupeMcpStatus } from '@shared/types/troupe-mcp.types'
import { useCallback, useEffect, useRef, useState } from 'react'
import { troupeMcpApi } from '@/lib/troupe-mcp-api'

/** How often the open page refreshes the connected list. */
export const TROUPE_MCP_REFRESH_MS = 5000

export interface TroupeMcpState {
  status: TroupeMcpStatus | null
  /** The last failure to load or change, in words that say what to do. */
  error: string | null
  /** A change is being saved. */
  saving: boolean
  /** This device may look but not change anything (a remote viewer). */
  viewOnly: boolean
  update(change: TroupeMcpSettingsChange): Promise<void>
  forget(clientId: string): Promise<void>
  reload(): Promise<void>
}

/**
 * `visible`: the page is showing. A hidden page loads once and stops
 * refreshing until it shows again.
 */
export function useTroupeMcp(visible = true): TroupeMcpState {
  const [status, setStatus] = useState<TroupeMcpStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [viewOnly, setViewOnly] = useState(false)
  const mounted = useRef(true)

  const take = useCallback((result: IpcResult<TroupeMcpStatus>, isChange: boolean) => {
    if (!mounted.current) return
    if (result.success) {
      setStatus(result.data)
      setError(null)
      return
    }
    if (isChange && result.code === 'FORBIDDEN') {
      setViewOnly(true)
      setError(null)
      return
    }
    setError(result.error)
  }, [])

  const reload = useCallback(async () => {
    take(await troupeMcpApi.getStatus(), false)
  }, [take])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    void reload()
    if (!visible) return
    const timer = window.setInterval(() => void reload(), TROUPE_MCP_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [reload, visible])

  const change = useCallback(
    async (run: () => Promise<IpcResult<TroupeMcpStatus>>) => {
      setSaving(true)
      try {
        take(await run(), true)
      } finally {
        if (mounted.current) setSaving(false)
      }
    },
    [take]
  )

  const update = useCallback(
    (settings: TroupeMcpSettingsChange) => change(() => troupeMcpApi.updateSettings(settings)),
    [change]
  )
  const forget = useCallback(
    (clientId: string) => change(() => troupeMcpApi.forgetClient(clientId)),
    [change]
  )

  return {
    status,
    error,
    saving,
    viewOnly: viewOnly || status?.canChange === false,
    update,
    forget,
    reload
  }
}
