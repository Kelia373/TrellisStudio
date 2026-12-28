import { useCallback, useEffect, useState } from 'react'
import type { BotGroup } from '@/lib/bot-groups-api'
import { useActiveGroupId, useBotGroupsStore } from '@/stores/bot-groups-store'

export interface BotGroupsRail {
  groups: BotGroup[]
  homesByGroup: ReturnType<typeof useBotGroupsStore.getState>['homesByGroup']
  readAtByGroup: ReturnType<typeof useBotGroupsStore.getState>['readAtByGroup']
  activeGroupId: string | null
  createOpen: boolean
  setCreateOpen: React.Dispatch<React.SetStateAction<boolean>>
  editTarget: BotGroup | null
  setEditTarget: React.Dispatch<React.SetStateAction<BotGroup | null>>
  deleteTarget: BotGroup | null
  setDeleteTarget: React.Dispatch<React.SetStateAction<BotGroup | null>>
  enterGroupWorkspace: (group: BotGroup) => void
  createdGroup: (group: BotGroup) => void
  savedGroup: () => void
  confirmDelete: () => void
}

/**
 * State and action coordinator for the group rows that live inside the
 * merged Bots section: refresh, workspace entry and create/edit/delete dialogs.
 */
export function useBotGroupsRail(): BotGroupsRail {
  const groups = useBotGroupsStore((state) => state.groups)
  const homesByGroup = useBotGroupsStore((state) => state.homesByGroup)
  const readAtByGroup = useBotGroupsStore((state) => state.readAtByGroup)
  const refreshGroups = useBotGroupsStore((state) => state.refreshGroups)
  const enterGroupWorkspace = useBotGroupsStore((state) => state.enterGroupWorkspace)
  const deleteGroup = useBotGroupsStore((state) => state.deleteGroup)
  const activeGroupId = useActiveGroupId()

  const [createOpen, setCreateOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<BotGroup | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<BotGroup | null>(null)

  useEffect(() => {
    void refreshGroups()
  }, [refreshGroups])

  const createdGroup = useCallback(
    (group: BotGroup) => {
      void refreshGroups().then(() => enterGroupWorkspace(group))
    },
    [enterGroupWorkspace, refreshGroups]
  )

  const savedGroup = useCallback(() => {
    void refreshGroups()
  }, [refreshGroups])

  const confirmDelete = useCallback(() => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleteTarget(null)
    void deleteGroup(target)
  }, [deleteGroup, deleteTarget])

  return {
    groups,
    homesByGroup,
    readAtByGroup,
    activeGroupId,
    createOpen,
    setCreateOpen,
    editTarget,
    setEditTarget,
    deleteTarget,
    setDeleteTarget,
    enterGroupWorkspace,
    createdGroup,
    savedGroup,
    confirmDelete
  }
}
