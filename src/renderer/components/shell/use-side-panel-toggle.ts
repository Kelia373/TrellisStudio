import { useCallback } from 'react'
import { useActiveWorkspaceId } from '@/hooks/use-active-workspace-id'
import { useShellLayoutStore, useSidePanelVisible } from '@/stores/shell-layout-store'

/**
 * Shows or hides the Side panel for the workspace on screen through the
 * shell-layout store, so each workspace keeps its own open state and the
 * global right-panel default and App Preferences are never rewritten.
 */
export function useSidePanelToggle(): { visible: boolean; toggle: () => void } {
  const workspaceId = useActiveWorkspaceId()
  const visible = useSidePanelVisible(workspaceId)

  const toggle = useCallback(() => {
    useShellLayoutStore.getState().setSidePanelVisible(!visible, workspaceId || undefined)
  }, [visible, workspaceId])

  return { visible, toggle }
}
