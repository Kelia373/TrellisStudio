import { PersistenceKeys } from '@shared/types/persistence.types'
import { useCallback, useEffect } from 'react'
import { persistenceApi } from '@/lib/api'
import { trimListToCap } from '@/lib/persistence-trim'
import { projectTargetId } from '@/lib/workspace-target'
import { type CommandHistoryEntry, useCommandHistoryStore } from '@/stores/command-history-store'

/** The newest entries (the list is newest first) that fit the host's value cap. */
function newestWithinCap(projectEntries: CommandHistoryEntry[]): readonly CommandHistoryEntry[] {
  return trimListToCap(projectEntries, (kept) => kept, 'head').items
}

export function useCommandHistoryLoader(projectId: string | null): void {
  const setHistory = useCommandHistoryStore((state) => state.setHistory)
  const entries = useCommandHistoryStore((state) => state.entries)
  const target = projectTargetId(projectId)

  useEffect(() => {
    if (!target) return
    const selected = target

    async function load(): Promise<void> {
      const result = await persistenceApi.read<CommandHistoryEntry[]>(
        PersistenceKeys.commandHistory(selected)
      )
      if (result.success && result.data) {
        // Merge with existing entries from other projects
        const otherProjectEntries = entries.filter((e) => e.projectId !== selected)
        setHistory([...result.data, ...otherProjectEntries])
      }
    }
    load()
    // Only run on projectId change, not on entries change
  }, [target, setHistory, entries.filter])
}

export function useSaveCommandHistory(projectId: string | null): () => Promise<void> {
  const entries = useCommandHistoryStore((state) => state.entries)
  const target = projectTargetId(projectId)

  return useCallback(async () => {
    if (!target) return
    const projectEntries = entries.filter((e) => e.projectId === target)
    await persistenceApi.write(
      PersistenceKeys.commandHistory(target),
      newestWithinCap(projectEntries)
    )
  }, [target, entries])
}

export function useAddCommand(): (
  command: string,
  terminalName: string,
  terminalId: string,
  projectId: string
) => Promise<void> {
  const addCommand = useCommandHistoryStore((state) => state.addCommand)

  return useCallback(
    async (command: string, terminalName: string, terminalId: string, projectId: string) => {
      // Don't store empty or whitespace-only commands
      const trimmed = command.trim()
      const target = projectTargetId(projectId)
      if (!trimmed || !target) return

      addCommand({
        command: trimmed,
        terminalName,
        terminalId,
        projectId: target,
        timestamp: Date.now()
      })

      // Persist after adding
      const { entries } = useCommandHistoryStore.getState()
      const projectEntries = entries.filter((e) => e.projectId === target)
      await persistenceApi.write(
        PersistenceKeys.commandHistory(target),
        newestWithinCap(projectEntries)
      )
    },
    [addCommand]
  )
}

export function useCommandHistory(projectId: string | null): CommandHistoryEntry[] {
  const entries = useCommandHistoryStore((state) => state.entries)
  const target = projectTargetId(projectId)
  if (!target) return []
  return entries.filter((e) => e.projectId === target)
}

export function useAllCommandHistory(): CommandHistoryEntry[] {
  const entries = useCommandHistoryStore((state) => state.entries)
  // Return a sorted copy (newest-first) across all projects
  return [...entries].sort((a, b) => b.timestamp - a.timestamp)
}
