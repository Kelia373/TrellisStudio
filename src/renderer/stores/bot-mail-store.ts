/**
 * Live cache of peer bot mail records used by the main canvas's dispatch
 * cards and the Bots Rail working state. The host's existing `bots` watch
 * publishes `bot_items_changed` for both endpoints on every mail transition
 * (submit, finish, NACK); `bot-watch-sync` forwards each slug here to refetch
 * the tracked records. A fetch error keeps the previous snapshot.
 */
import { create } from 'zustand'
import { type BotMail, getBotMail } from '@/lib/bot-mail-api'

function isTerminal(mail: BotMail): boolean {
  return (
    mail.status === 'replied' ||
    mail.status === 'nacked' ||
    mail.msgType === 'nack' ||
    mail.msgType === 'reply'
  )
}

interface BotMailState {
  mailsById: Record<string, BotMail>
  /** Bot slug used to fetch each tracked mail (either endpoint is valid). */
  trackedSlugsById: Record<string, string>
  loadingById: Record<string, boolean>
  track: (mailId: string, botSlug: string) => void
  upsert: (mail: BotMail) => void
  refresh: (botSlug: string, mailId: string, force?: boolean) => Promise<BotMail | null>
  refreshForBot: (botSlug: string) => Promise<void>
  reset: () => void
}

const inflight = new Map<string, Promise<BotMail | null>>()
let generation = 0

export const useBotMailStore = create<BotMailState>((set, get) => ({
  mailsById: {},
  trackedSlugsById: {},
  loadingById: {},

  track: (mailId, botSlug) => {
    if (!mailId || !botSlug) return
    set((state) => {
      if (state.trackedSlugsById[mailId] === botSlug) return state
      return {
        trackedSlugsById: { ...state.trackedSlugsById, [mailId]: botSlug }
      }
    })
  },

  upsert: (mail) =>
    set((state) => ({
      mailsById: { ...state.mailsById, [mail.id]: mail },
      trackedSlugsById: state.trackedSlugsById[mail.id]
        ? state.trackedSlugsById
        : { ...state.trackedSlugsById, [mail.id]: mail.toBotSlug || mail.fromBotSlug }
    })),

  refresh: async (botSlug, mailId, force = false) => {
    if (!botSlug || !mailId) return null
    const running = inflight.get(mailId)
    if (running) return running
    const cached = get().mailsById[mailId]
    if (!force && cached) {
      get().track(mailId, botSlug)
      return cached
    }
    const epoch = generation
    set((state) => ({
      trackedSlugsById: { ...state.trackedSlugsById, [mailId]: botSlug },
      loadingById: { ...state.loadingById, [mailId]: true }
    }))
    const promise = (async (): Promise<BotMail | null> => {
      let loaded: BotMail | null = null
      try {
        const outcome = await getBotMail(botSlug, mailId)
        if (outcome.ok && outcome.data) loaded = outcome.data
      } catch {
        loaded = null
      }
      if (epoch === generation) {
        set((state) => ({
          ...(loaded
            ? {
                mailsById: { ...state.mailsById, [loaded.id]: loaded },
                trackedSlugsById: { ...state.trackedSlugsById, [loaded.id]: botSlug }
              }
            : {}),
          loadingById: { ...state.loadingById, [mailId]: false }
        }))
      }
      return loaded ?? get().mailsById[mailId] ?? null
    })()
    inflight.set(mailId, promise)
    try {
      return await promise
    } finally {
      if (inflight.get(mailId) === promise) inflight.delete(mailId)
    }
  },

  refreshForBot: async (botSlug) => {
    if (!botSlug) return
    const state = get()
    const ids = new Set<string>()
    for (const [mailId, trackedSlug] of Object.entries(state.trackedSlugsById)) {
      if (trackedSlug === botSlug) ids.add(mailId)
    }
    for (const mail of Object.values(state.mailsById)) {
      if (mail.fromBotSlug === botSlug || mail.toBotSlug === botSlug) ids.add(mail.id)
    }
    const targets = [...ids].filter((mailId) => {
      const cached = get().mailsById[mailId]
      return !cached || !isTerminal(cached)
    })
    await Promise.all(targets.map((mailId) => get().refresh(botSlug, mailId, true)))
  },

  reset: () => {
    generation += 1
    inflight.clear()
    set({ mailsById: {}, trackedSlugsById: {}, loadingById: {} })
  }
}))
