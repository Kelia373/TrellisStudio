/**
 * Reactive registry of per-session active bindings plus the composer's
 * pending pool-confirm and pool-exhausted notices (Item 222).
 */

import { create } from 'zustand'
import { logFrontendError } from '@/lib/log-api'
import type { ModelPoolSlot, SessionActiveBinding } from '@/lib/model-pools-api'
import {
  cachedSessionBinding,
  loadSessionActiveBinding,
  persistSessionActiveBinding,
  readBindingCache
} from '@/lib/session-active-binding'

export interface PendingPoolConfirm {
  sessionId: string
  fromLabel?: string | null
  slot: ModelPoolSlot
  reason?: string | null
}

export interface PoolExhaustedNotice {
  sessionId: string
  poolId: string
  message: string
}

interface SessionBindingsState {
  bindings: Record<string, SessionActiveBinding>
  pendingConfirms: Record<string, PendingPoolConfirm>
  exhausted: Record<string, PoolExhaustedNotice>
  /** Monotonic stamp updated on every auto-switch so the pill can glow amber. */
  autoSwitchedAt: Record<string, number>

  hydrateFromCache: () => void
  loadBinding: (sessionId: string) => Promise<SessionActiveBinding | null>
  /** Persist and publish a session's own binding. */
  setBinding: (sessionId: string, binding: SessionActiveBinding) => Promise<void>
  /** Update only in-memory state (e.g. a fresh session before persistence). */
  rememberBinding: (sessionId: string, binding: SessionActiveBinding) => void
  clearBinding: (sessionId: string) => void

  setPendingConfirm: (confirm: PendingPoolConfirm) => void
  clearPendingConfirm: (sessionId: string) => void

  setExhausted: (notice: PoolExhaustedNotice) => void
  clearExhausted: (sessionId: string) => void

  markAutoSwitched: (sessionId: string) => void
  clearAutoSwitched: (sessionId: string) => void
}

export const useSessionBindingsStore = create<SessionBindingsState>((set, get) => ({
  bindings: {},
  pendingConfirms: {},
  exhausted: {},
  autoSwitchedAt: {},

  hydrateFromCache: () => {
    const cached = readBindingCache()
    if (Object.keys(cached).length === 0) return
    set((state) => ({ bindings: { ...cached, ...state.bindings } }))
  },

  loadBinding: async (sessionId) => {
    const local = get().bindings[sessionId] ?? cachedSessionBinding(sessionId)
    if (local) {
      set((state) => ({ bindings: { ...state.bindings, [sessionId]: local } }))
      return local
    }
    const loaded = await loadSessionActiveBinding(sessionId)
    if (loaded) {
      set((state) => ({ bindings: { ...state.bindings, [sessionId]: loaded } }))
    }
    return loaded
  },

  setBinding: async (sessionId, binding) => {
    if (!sessionId.trim()) return
    set((state) => ({ bindings: { ...state.bindings, [sessionId]: binding } }))
    await persistSessionActiveBinding(sessionId, binding)
  },

  rememberBinding: (sessionId, binding) => {
    if (!sessionId.trim()) return
    set((state) => ({ bindings: { ...state.bindings, [sessionId]: binding } }))
  },

  clearBinding: (sessionId) => {
    set((state) => {
      const bindings = { ...state.bindings }
      delete bindings[sessionId]
      return { bindings }
    })
  },

  setPendingConfirm: (confirm) => {
    set((state) => ({
      pendingConfirms: { ...state.pendingConfirms, [confirm.sessionId]: confirm }
    }))
  },

  clearPendingConfirm: (sessionId) => {
    set((state) => {
      if (!(sessionId in state.pendingConfirms)) return {}
      const pendingConfirms = { ...state.pendingConfirms }
      delete pendingConfirms[sessionId]
      return { pendingConfirms }
    })
  },

  setExhausted: (notice) => {
    set((state) => ({ exhausted: { ...state.exhausted, [notice.sessionId]: notice } }))
    void logFrontendError({
      level: 'warn',
      source: 'session-bindings-store.poolExhausted',
      message: `Session ${notice.sessionId} has no routable slot in pool ${notice.poolId}`
    })
  },

  clearExhausted: (sessionId) => {
    set((state) => {
      if (!(sessionId in state.exhausted)) return {}
      const exhausted = { ...state.exhausted }
      delete exhausted[sessionId]
      return { exhausted }
    })
  },

  markAutoSwitched: (sessionId) => {
    set((state) => ({ autoSwitchedAt: { ...state.autoSwitchedAt, [sessionId]: Date.now() } }))
  },

  clearAutoSwitched: (sessionId) => {
    set((state) => {
      if (!(sessionId in state.autoSwitchedAt)) return {}
      const autoSwitchedAt = { ...state.autoSwitchedAt }
      delete autoSwitchedAt[sessionId]
      return { autoSwitchedAt }
    })
  }
}))

/** Non-reactive read of one session's active binding (cache-backed fallback). */
export function sessionBindingNow(sessionId: string): SessionActiveBinding | undefined {
  return useSessionBindingsStore.getState().bindings[sessionId] ?? cachedSessionBinding(sessionId)
}
