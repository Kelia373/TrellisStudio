/**
 * Per-Bot memory of the last real project a Bot chat used.
 *
 * Keyed by Bot slug (never shared across Bots) and persisted on this device
 * under {@link PersistenceKeys.botLastProjects}. Only a user's explicit project
 * choice or a chat launch into a real registered project writes here; automatic
 * degradation (missing default, removed project, Bot root) never invents an
 * entry. Resolving the entry stays in `lib/bot-placement.ts`, which validates
 * it against the live registry and gracefully skips a stale one.
 */

import { PersistenceKeys } from '@shared/types/persistence.types'
import { create } from 'zustand'
import { persistenceApi } from '@/lib/api'
import type { BotLastProject } from '@/lib/bot-placement'
import { logFrontendError } from '@/lib/log-api'

export interface BotProjectMemoryState {
  lastProjectByBot: Record<string, BotLastProject>
  hydrated: boolean
  hydrate: () => Promise<void>
  remember: (slug: string, project: { id: string; path: string }) => void
  forget: (slug: string) => void
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Read untrusted persisted data into a safe slug → project map. */
export function parseBotProjectMemory(raw: unknown): Record<string, BotLastProject> {
  const out: Record<string, BotLastProject> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const source = (raw as { lastProjectByBot?: unknown }).lastProjectByBot
  if (!source || typeof source !== 'object' || Array.isArray(source)) return out
  for (const [slug, value] of Object.entries(source)) {
    if (!slug || slug === '__proto__') continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = value as { projectId?: unknown; path?: unknown }
    const projectId = clean(entry.projectId)
    const path = clean(entry.path)
    if (!projectId && !path) continue
    out[slug] = {
      ...(projectId ? { projectId } : {}),
      ...(path ? { path } : {})
    }
  }
  return out
}

let hydrating: Promise<void> | null = null
const SOURCE = 'botProjectMemory'

/**
 * Mutations issued before the first disk read settles. They are merged on top
 * of the loaded record (so a forget removes an entry that still exists on disk
 * and a remember wins over a stale one) and persisted once, serially.
 */
const pendingMutations = new Map<string, BotLastProject | null>()

/** Latest snapshot waiting to be written; coalesces bursts of edits. */
let pendingPersist: Record<string, BotLastProject> | null = null
let persistRunning = false
let persistGeneration = 0

function logPersistFailure(error: unknown): void {
  void logFrontendError({
    level: 'warn',
    source: SOURCE,
    message: `Could not save Bot last-project memory: ${error instanceof Error ? error.message : String(error)}`
  })
}

function persist(state: BotProjectMemoryState): void {
  pendingPersist = state.lastProjectByBot
  if (persistRunning) return
  persistRunning = true
  const generation = persistGeneration
  void (async () => {
    while (persistRunning && generation === persistGeneration && pendingPersist) {
      const snapshot = pendingPersist
      pendingPersist = null
      try {
        const result = await persistenceApi.write(PersistenceKeys.botLastProjects, {
          lastProjectByBot: snapshot
        })
        if (!result.success) {
          void logFrontendError({
            level: 'warn',
            source: SOURCE,
            message: `Could not save Bot last-project memory: ${result.code ?? 'UNKNOWN'}`
          })
        }
      } catch (error) {
        logPersistFailure(error)
      }
    }
    if (generation === persistGeneration) persistRunning = false
  })()
}

function ensureLoaded(): Promise<void> {
  if (useBotProjectMemoryStore.getState().hydrated) return Promise.resolve()
  if (hydrating) return hydrating
  hydrating = useBotProjectMemoryStore
    .getState()
    .hydrate()
    .finally(() => {
      hydrating = null
    })
  return hydrating
}

export const useBotProjectMemoryStore = create<BotProjectMemoryState>((set, get) => ({
  lastProjectByBot: {},
  hydrated: false,

  hydrate: async () => {
    if (get().hydrated) return
    let loaded: Record<string, BotLastProject> = {}
    try {
      const result = await persistenceApi.read<unknown>(PersistenceKeys.botLastProjects)
      if (result.success) {
        loaded = parseBotProjectMemory(result.data)
      } else if (result.code === 'KEY_NOT_FOUND') {
        // Only an explicit missing key/file may initialize as an empty table.
        loaded = {}
      } else {
        // A failed read (READ_ERROR, timeout, ...) is NOT an empty table.
        // Keep hydrated false and leave queued mutations pending so a later
        // retry re-reads disk before any write can overwrite other Bots' data.
        void logFrontendError({
          level: 'warn',
          source: SOURCE,
          message: `Could not read Bot last-project memory (${result.code ?? 'UNKNOWN'}); keeping queued edits for retry`
        })
        return
      }
    } catch (error) {
      void logFrontendError({
        level: 'warn',
        source: SOURCE,
        message: `Could not read Bot last-project memory: ${error instanceof Error ? error.message : String(error)}; keeping queued edits for retry`
      })
      return
    }
    // Merge queued edits on top of the disk record so a pre-hydration forget
    // removes a stale on-disk entry and the first write never overwrites other
    // Bots' remembered projects.
    const merged: Record<string, BotLastProject> = { ...loaded, ...get().lastProjectByBot }
    for (const [slug, entry] of pendingMutations) {
      if (entry) merged[slug] = entry
      else delete merged[slug]
    }
    const hadMutations = pendingMutations.size > 0
    pendingMutations.clear()
    set({ lastProjectByBot: merged, hydrated: true })
    if (hadMutations) persist(get())
  },

  remember: (slug, project) => {
    const key = slug.trim()
    const projectId = clean(project.id)
    const path = clean(project.path)
    if (!key || !projectId || !path) return
    const hydrated = get().hydrated
    if (!hydrated) {
      void ensureLoaded()
      const queued = pendingMutations.get(key)
      if (queued && queued.projectId === projectId && queued.path === path) return
      pendingMutations.set(key, { projectId, path })
      set((state) => ({
        lastProjectByBot: {
          ...state.lastProjectByBot,
          [key]: { projectId, path }
        }
      }))
      return
    }
    const current = get().lastProjectByBot[key]
    if (current?.projectId === projectId && current?.path === path) return
    set((state) => ({
      lastProjectByBot: {
        ...state.lastProjectByBot,
        [key]: { projectId, path }
      }
    }))
    persist(get())
  },

  forget: (slug) => {
    const key = slug.trim()
    if (!key) return
    const hydrated = get().hydrated
    if (!hydrated) {
      void ensureLoaded()
      pendingMutations.set(key, null)
      if (key in get().lastProjectByBot) {
        set((state) => {
          const lastProjectByBot = { ...state.lastProjectByBot }
          delete lastProjectByBot[key]
          return { lastProjectByBot }
        })
      }
      return
    }
    if (!(key in get().lastProjectByBot)) return
    set((state) => {
      const lastProjectByBot = { ...state.lastProjectByBot }
      delete lastProjectByBot[key]
      return { lastProjectByBot }
    })
    persist(get())
  }
}))

/** Start loading the device's remembered Bot projects once. */
export function loadBotProjectMemory(): Promise<void> {
  if (useBotProjectMemoryStore.getState().hydrated) return Promise.resolve()
  return ensureLoaded()
}

/** Non-react read of one Bot's remembered last project. */
export function lastProjectForBot(slug: string): BotLastProject | undefined {
  return useBotProjectMemoryStore.getState().lastProjectByBot[slug]
}

/** Record a real project choice for a Bot (explicit pick or a launch). */
export function rememberBotProject(slug: string, project: { id: string; path: string }): void {
  useBotProjectMemoryStore.getState().remember(slug, project)
}

/** Forget a Bot's remembered last project (explicit Bot root, or Bot deleted). */
export function forgetBotProject(slug: string): void {
  useBotProjectMemoryStore.getState().forget(slug)
}

export function _resetBotProjectMemoryForTests(): void {
  hydrating = null
  pendingMutations.clear()
  pendingPersist = null
  persistRunning = false
  persistGeneration += 1
  useBotProjectMemoryStore.setState({ lastProjectByBot: {}, hydrated: false })
}
