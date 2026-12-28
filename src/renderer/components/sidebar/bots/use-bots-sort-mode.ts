import { useCallback, useState } from 'react'
import { BOTS_SORT_OPTIONS, type BotsSortMode, DEFAULT_BOTS_SORT_MODE } from './bots-sort'

export const BOTS_SORT_STORAGE_KEY = 'trellis:bots-sort-mode'

function isSortMode(value: unknown): value is BotsSortMode {
  return (
    typeof value === 'string' &&
    BOTS_SORT_OPTIONS.some((option) => option.value === (value as BotsSortMode))
  )
}

function readStoredSortMode(): BotsSortMode {
  try {
    const raw = globalThis.localStorage?.getItem(BOTS_SORT_STORAGE_KEY)
    return isSortMode(raw) ? raw : DEFAULT_BOTS_SORT_MODE
  } catch {
    return DEFAULT_BOTS_SORT_MODE
  }
}

function writeStoredSortMode(mode: BotsSortMode): void {
  try {
    globalThis.localStorage?.setItem(BOTS_SORT_STORAGE_KEY, mode)
  } catch {
    // Restricted storage keeps the preference in memory for this session.
  }
}

/** Local (this-device) sort preference for the Bots section. */
export function useBotsSortMode(): [BotsSortMode, (mode: BotsSortMode) => void] {
  const [mode, setModeState] = useState<BotsSortMode>(readStoredSortMode)
  const setMode = useCallback((next: BotsSortMode) => {
    if (!isSortMode(next)) return
    setModeState(next)
    writeStoredSortMode(next)
  }, [])
  return [mode, setMode]
}
