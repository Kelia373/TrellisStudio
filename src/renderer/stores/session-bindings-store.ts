/**
 * Reactive projection of the host's per-session active bindings plus the
 * composer's pending pool-confirm and pool-exhausted notices (Item 222/238).
 *
 * The Rust host is the single source of truth: every load verifies the host,
 * a host-empty record clears the projection instead of being resurrected from
 * a local cache, and a failed host write never updates the projection.
 */

import { create } from 'zustand'
import { logFrontendError } from '@/lib/log-api'
import {
  listSessionActiveBindings,
  type ModelPoolSlot,
  type SessionActiveBinding
} from '@/lib/model-pools-api'
import { loadSessionActiveBinding, persistSessionActiveBinding } from '@/lib/session-active-binding'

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

  /** Pull the host's binding map (replaces the projection; never resurrects). */
  hydrateFromHost: () => Promise<void>
  loadBinding: (sessionId: string) => Promise<SessionActiveBinding | null>
  /** Persist on the host first; publish locally only after the host succeeds. */
  setBinding: (sessionId: string, binding: SessionActiveBinding) => Promise<boolean>
  /**
   * Mirror a binding the host already committed atomically (e.g. inside the
   * `promote_session` hot-switch transaction) without a second IPC write.
   */
  applyHostBinding: (sessionId: string, binding: SessionActiveBinding) => void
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

  hydrateFromHost: async () => {
    const outcome = await listSessionActiveBindings()
    if (!outcome.ok) {
      void logFrontendError({
        level: 'warn',
        source: 'session-bindings-store.hydrateFromHost',
        message: `Could not read session bindings: ${outcome.code ?? 'error'} ${outcome.message ?? ''}`
      })
      return
    }
    set({ bindings: { ...(outcome.data ?? {}) } })
  },

  loadBinding: async (sessionId) => {
    if (!sessionId.trim()) return null
    const result = await loadSessionActiveBinding(sessionId)
    if (!result.ok) return get().bindings[sessionId] ?? null
    if (result.binding) {
      set((state) => ({ bindings: { ...state.bindings, [sessionId]: result.binding! } }))
      return result.binding
    }
    // The host authoritatively has no binding for this session (deleted or
    // never created): drop any stale projection entry, never resurrect it.
    set((state) => {
      if (!(sessionId in state.bindings)) return {}
      const bindings = { ...state.bindings }
      delete bindings[sessionId]
      return { bindings }
    })
    return null
  },

  setBinding: async (sessionId, binding) => {
    if (!sessionId.trim()) return false
    const ok = await persistSessionActiveBinding(sessionId, binding)
    if (!ok) return false
    set((state) => ({ bindings: { ...state.bindings, [sessionId]: binding } }))
    return true
  },

  applyHostBinding: (sessionId, binding) => {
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

/** Non-reactive read of one session's host-projected active binding. */
export function sessionBindingNow(sessionId: string): SessionActiveBinding | undefined {
  return useSessionBindingsStore.getState().bindings[sessionId]
}
