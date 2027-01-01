import { useCallback, useEffect } from 'react'
import { projectTargetId } from '@/lib/workspace-target'
import {
  allHistoryEntriesNewestFirst,
  type CommandHistoryEntry,
  projectHistoryEntries,
  useCommandHistoryStore
} from '@/stores/command-history-store'

/** Loads the real project's persisted history once per project switch. */
export function useCommandHistoryLoader(projectId: string | null): void {
  const loadProjectHistory = useCommandHistoryStore((state) => state.loadProjectHistory)
  const target = projectTargetId(projectId)

  useEffect(() => {
    if (!target) return
    void loadProjectHistory(target)
  }, [target, loadProjectHistory])
}

/** Records an accepted command in the store and its single persistence path. */
export function useAddCommand(): (
  command: string,
  terminalName: string,
  terminalId: string,
  projectId: string
) => Promise<void> {
  const recordCommand = useCommandHistoryStore((state) => state.recordCommand)

  return useCallback(
    async (command: string, terminalName: string, terminalId: string, projectId: string) => {
      await recordCommand(command, terminalName, terminalId, projectId)
    },
    [recordCommand]
  )
}

/** The active project's history (empty for bot/group/empty virtual targets). */
export function useCommandHistory(projectId: string | null): CommandHistoryEntry[] {
  const entries = useCommandHistoryStore((state) => state.entries)
  return projectHistoryEntries(entries, projectId)
}

/** Explicit global history search across every project, newest first. */
export function useAllCommandHistory(): CommandHistoryEntry[] {
  const entries = useCommandHistoryStore((state) => state.entries)
  return allHistoryEntriesNewestFirst(entries)
}
