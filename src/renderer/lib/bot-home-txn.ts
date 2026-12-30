/**
 * Pending Home-chat launch/reset transactions (Item 232 P0-06).
 *
 * The host `session_persistence` is the source of truth for a bot's committed
 * home chat. The renderer only keeps the pending draft and the launch
 * transaction: one transaction id is minted when a restart/reset starts,
 * carried by the launch placeholder and by the real session registered for
 * it, so the host can keep the fresh home when a slow reset arrives late.
 *
 * While a reset is pending, a stale host index response that still marks the
 * old home as `botHome` must not revive it in the sidebar: the display/merge
 * helpers consult this store and treat the host's stale home as ordinary
 * until the host confirms the reset (and only that transaction's home stays
 * pinned).
 */

import { create } from 'zustand'

export interface PendingHomeReset {
  txnId: string
  seq: number
}

interface BotHomeTxnState {
  /** slug → reset in flight/not yet confirmed by the host. */
  pendingReset: Record<string, PendingHomeReset>
  /** slug → transaction id of the pending home draft (consumed by the launch). */
  draftTxnByBot: Record<string, string>
  /** Home ids the host has demoted: a stale host snapshot must not re-pin them. */
  demotedHomeIds: Record<string, Record<string, true>>
  beginReset: (slug: string, txnId: string) => void
  finishReset: (slug: string, txnId: string) => void
  setDraftTxn: (slug: string, txnId: string) => void
  clearDraftTxn: (slug: string) => void
  markHomeDemoted: (slug: string, sessionIds: readonly string[]) => void
  reset: () => void
}

let seq = 0

export const useBotHomeTxnStore = create<BotHomeTxnState>((set) => ({
  pendingReset: {},
  draftTxnByBot: {},
  demotedHomeIds: {},
  beginReset: (slug, txnId) => {
    seq += 1
    set((state) => ({
      pendingReset: { ...state.pendingReset, [slug]: { txnId, seq } },
      draftTxnByBot: { ...state.draftTxnByBot, [slug]: txnId }
    }))
  },
  finishReset: (slug, txnId) => {
    set((state) => {
      const current = state.pendingReset[slug]
      if (!current || current.txnId !== txnId) return state
      const pendingReset = { ...state.pendingReset }
      delete pendingReset[slug]
      return { pendingReset }
    })
  },
  setDraftTxn: (slug, txnId) => {
    set((state) => ({ draftTxnByBot: { ...state.draftTxnByBot, [slug]: txnId } }))
  },
  clearDraftTxn: (slug) => {
    set((state) => {
      if (!(slug in state.draftTxnByBot)) return state
      const draftTxnByBot = { ...state.draftTxnByBot }
      delete draftTxnByBot[slug]
      return { draftTxnByBot }
    })
  },
  markHomeDemoted: (slug, sessionIds) => {
    if (sessionIds.length === 0) return
    set((state) => ({
      demotedHomeIds: {
        ...state.demotedHomeIds,
        [slug]: {
          ...state.demotedHomeIds[slug],
          ...Object.fromEntries(sessionIds.map((id) => [id, true] as const))
        }
      }
    }))
  },
  reset: () => set({ pendingReset: {}, draftTxnByBot: {}, demotedHomeIds: {} })
}))

/** True when `sessionId` was demoted by a host-confirmed home reset. */
export function isHomeDemoted(slug: string | undefined, sessionId: string | undefined): boolean {
  if (!slug || !sessionId) return false
  return useBotHomeTxnStore.getState().demotedHomeIds[slug]?.[sessionId] === true
}

/** The launch transaction id a bot home draft should carry (if any). */
export function draftHomeTxnFor(slug: string): string | undefined {
  return useBotHomeTxnStore.getState().draftTxnByBot[slug]
}

/** The pending reset transaction id for `slug`, if a reset is not confirmed yet. */
export function pendingHomeResetTxn(slug: string): string | undefined {
  return useBotHomeTxnStore.getState().pendingReset[slug]?.txnId
}

/**
 * True when a home flag of `slug` coming from `source` (host index or local
 * projection) is stale because a reset is pending and the entry does not
 * belong to that transaction (`txnId`).
 */
export function isHomeSuppressedByPendingReset(slug: string | undefined, txnId?: string): boolean {
  if (!slug) return false
  const pending = useBotHomeTxnStore.getState().pendingReset[slug]
  if (!pending) return false
  return !txnId || txnId !== pending.txnId
}

/** Reset the transaction store between unit tests. */
export function _resetBotHomeTxnForTests(): void {
  useBotHomeTxnStore.getState().reset()
}

/** Drop a stale `botHome` flag for display without mutating the formal index. */
export function effectiveBotChatEntries<
  T extends { id?: string; botSlug?: string; botHome?: boolean; botHomeTxn?: string }
>(entries: readonly T[]): T[] {
  const state = useBotHomeTxnStore.getState()
  const pending = state.pendingReset
  if (Object.keys(pending).length === 0 && Object.keys(state.demotedHomeIds).length === 0) {
    return [...entries]
  }
  return entries.map((entry) => {
    if (entry.botHome !== true) return entry
    const slug = entry.botSlug
    if (!slug) return entry
    const reset = pending[slug]
    const stalePending = reset !== undefined && entry.botHomeTxn !== reset.txnId
    const demoted = entry.id !== undefined && state.demotedHomeIds[slug]?.[entry.id] === true
    if (!stalePending && !demoted) return entry
    const { botHome: _stale, ...rest } = entry
    return rest as T
  })
}
