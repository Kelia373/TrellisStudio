import { useCallback } from 'react'
import {
  formatKeyForDisplay,
  resolveActiveShortcutKey,
  useKeyboardShortcutsStore
} from '@/stores/keyboard-shortcuts-store'

/** Resolved shortcut key lookups (custom key wins over the default). */
export function useShortcutLabels() {
  // Keyboard shortcuts
  const shortcuts = useKeyboardShortcutsStore((state) => state.shortcuts)

  // Display labels ("⌘T", "Ctrl+T"): the same formatter as the Settings page.
  const getShortcutLabel = useCallback(
    (id: string): string | undefined => {
      const activeKey = resolveActiveShortcutKey(shortcuts[id])
      return activeKey ? formatKeyForDisplay(activeKey) || undefined : undefined
    },
    [shortcuts]
  )

  const getProjectShortcutLabel = useCallback(
    (index: number): string | undefined => {
      const activeKey = resolveActiveShortcutKey(shortcuts[`project-${index + 1}`])
      return activeKey ? formatKeyForDisplay(activeKey) || undefined : undefined
    },
    [shortcuts]
  )

  // Helper to get active key for a shortcut
  const getActiveKey = useCallback(
    (id: string): string => resolveActiveShortcutKey(shortcuts[id]),
    [shortcuts]
  )

  return { getShortcutLabel, getProjectShortcutLabel, getActiveKey }
}
