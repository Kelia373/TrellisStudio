import { useCallback } from 'react'
import { toast } from 'sonner'
import {
  findEditorInputTarget,
  routeForeignInsert
} from '@/components/terminal/command-editor/foreign-insert'
import {
  useAllCommandHistory,
  useCommandHistory,
  useCommandHistoryLoader
} from '@/hooks/use-command-history'
import { usePinnedCommandsLoader } from '@/hooks/use-pinned-commands'
import { useRecentCommandsLoader } from '@/hooks/use-recent-commands'
import { useCreateSnapshot, useSnapshotLoader } from '@/hooks/use-snapshots'
import { terminalApi } from '@/lib/api'
import { canTerminalWriteToPty } from '@/lib/command-lifecycle/input-guard'
import { projectTargetId } from '@/lib/workspace-target'
import { useCommandHistoryStore } from '@/stores/command-history-store'
import { useActiveTerminal } from '@/stores/terminal-store'

interface UseCommandPaletteDataOptions {
  /** Effective workspace target id; bot/group/empty resolve to no project. */
  activeProjectId: string | null
}

/** Loaders and handlers backing the command palette, snapshot and command-history modals. */
export function useCommandPaletteData({ activeProjectId }: UseCommandPaletteDataOptions) {
  const activeTerminal = useActiveTerminal()
  const projectId = projectTargetId(activeProjectId)

  // Load snapshots when project changes
  useSnapshotLoader(projectId)
  // Load recent commands for command palette
  useRecentCommandsLoader()
  // Load pinned commands for command palette
  usePinnedCommandsLoader()
  // Load command history for current project (real project only; bot/group none)
  useCommandHistoryLoader(projectId)
  const commandHistory = useCommandHistory(projectId)
  // Explicit global history search stays available even without a project.
  const allCommandHistory = useAllCommandHistory()
  const clearProjectHistory = useCommandHistoryStore((state) => state.clearProjectHistory)
  const createSnapshot = useCreateSnapshot(projectId)

  const handleCreateSnapshot = useCallback(
    async (name: string, description?: string) => {
      if (!projectId) throw new Error('No active project')
      await createSnapshot(name, description)
    },
    [projectId, createSnapshot]
  )

  // Command history handlers
  const handleInsertCommand = useCallback(
    (command: string) => {
      if (activeTerminal?.ptyId) {
        const target = findEditorInputTarget(activeTerminal.ptyId)
        if (target) {
          void routeForeignInsert(
            target,
            'history',
            command,
            async (text) => {
              await terminalApi.write(activeTerminal.ptyId!, text)
            },
            (message) => toast.error(message)
          )
          return
        }
        if (
          !canTerminalWriteToPty(activeTerminal.id, command) ||
          !canTerminalWriteToPty(activeTerminal.ptyId, command)
        ) {
          return
        }
        terminalApi.write(activeTerminal.ptyId, command)
      }
    },
    [activeTerminal]
  )

  const handleClearCommandHistory = useCallback(async () => {
    if (!projectId) return
    try {
      // The store owns the single persistence path (write empty, then clear local).
      await clearProjectHistory(projectId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(`Failed to clear history: ${message}`)
      throw error
    }
  }, [projectId, clearProjectHistory])

  return {
    commandHistory,
    allCommandHistory,
    handleCreateSnapshot,
    handleInsertCommand,
    handleClearCommandHistory
  }
}
