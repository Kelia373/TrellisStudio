/**
 * Shared Bot Items cache: the Bot Home panel renders from it and the Rail's
 * bot rows count `needs_you` items from it. The bots watch invalidates a slug
 * on `bot_items_changed`; a fetch error silently keeps the previous list.
 */

import { create } from 'zustand'
import { type BotItem, listBotItems } from '@/lib/bot-items-api'

interface BotItemsState {
  itemsBySlug: Record<string, BotItem[]>
  loaded: Record<string, boolean>
  refreshing: Record<string, boolean>
  refresh: (slug: string, force?: boolean) => Promise<BotItem[]>
  refreshAll: (slugs: readonly string[], force?: boolean) => Promise<void>
  setItems: (slug: string, items: BotItem[]) => void
  invalidate: (slug?: string) => void
  reset: () => void
}

export const useBotItemsStore = create<BotItemsState>((set, get) => ({
  itemsBySlug: {},
  loaded: {},
  refreshing: {},

  refresh: async (slug, force = false) => {
    if (!slug) return []
    if (!force) {
      if (get().loaded[slug] || get().refreshing[slug]) {
        return get().itemsBySlug[slug] ?? []
      }
    }
    set((state) => ({ refreshing: { ...state.refreshing, [slug]: true } }))
    const outcome = await listBotItems(slug)
    if (outcome.ok && Array.isArray(outcome.data)) {
      const items = outcome.data
      set((state) => ({
        itemsBySlug: { ...state.itemsBySlug, [slug]: items },
        loaded: { ...state.loaded, [slug]: true },
        refreshing: { ...state.refreshing, [slug]: false }
      }))
      return items
    }
    set((state) => ({ refreshing: { ...state.refreshing, [slug]: false } }))
    return get().itemsBySlug[slug] ?? []
  },

  refreshAll: async (slugs, force = false) => {
    await Promise.all(slugs.map((slug) => get().refresh(slug, force)))
  },

  setItems: (slug, items) =>
    set((state) => ({
      itemsBySlug: { ...state.itemsBySlug, [slug]: items },
      loaded: { ...state.loaded, [slug]: true }
    })),

  invalidate: (slug) =>
    set((state) => {
      if (!slug) return { loaded: {}, itemsBySlug: {} }
      const loaded = { ...state.loaded }
      delete loaded[slug]
      return { loaded }
    }),

  reset: () => set({ itemsBySlug: {}, loaded: {}, refreshing: {} })
}))
