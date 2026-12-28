import type { AutomationId, NodeId } from '@shared/types/automation.types'
import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { useAutomationFocus } from '@/components/automations/automation-focus'
import type { BotHomeItem, BotHomeReplay } from '@/components/bots/BotHomePanel'
import {
  beginHomeNavigation,
  cancelHomeNavigation,
  isHomeNavigationCurrent,
  useHomeNavigation
} from '@/components/bots/home-navigation'
import { getAutomation, listAutomationRuns } from '@/lib/automation-api'
import type {
  BotApprovalOriginLink,
  BotGroupOriginLink,
  BotMailThreadOriginLink
} from '@/lib/bot-item-origin-links'
import { getBotMailThread } from '@/lib/bot-mail-api'
import { openProjectThen } from '@/lib/open-agent-chat'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useBotGroupsStore } from '@/stores/bot-groups-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

const APPROVAL_RUN_LOOKUP_LIMIT = 200

function hasExactSourceMessage(
  home: ReturnType<typeof useBotGroupsStore.getState>['homesByGroup'][string] | undefined,
  groupId: string,
  sourceMessageId: string
): boolean {
  if (!home || home.group.id !== groupId) return false
  return home.messages.some(
    (message) => message.id === sourceMessageId && message.groupId === groupId
  )
}

/**
 * An approval jump to a real project delegates to openProjectThen, which first
 * leaves the origin virtual workspace (unmounting the Home panel) and then
 * hydrates the target project. That origin unmount is expected; any other
 * workspace switch before the target commits means the user moved on and the
 * pending switch/afterCommit must be cancelled.
 */
function guardExpectedProjectSwitch(
  originWorkspaceId: string,
  targetProjectId: string,
  epoch: number
): () => void {
  let leftOrigin = false
  let stopped = false
  const stop = (): void => {
    if (stopped) return
    stopped = true
    unsubscribe()
  }
  const unsubscribe = useWorkspaceStore.subscribe((state, previous) => {
    if (state.activeProjectId === previous.activeProjectId) return
    if (!isHomeNavigationCurrent(epoch)) {
      stop()
      return
    }
    const next = state.activeProjectId
    if (!leftOrigin) {
      if (next === originWorkspaceId) return
      leftOrigin = true
      if (next === targetProjectId) return
      if (parseWorkspaceTarget(next).kind === 'project') return
      cancelHomeNavigation()
      projectSwitch.cancelPending(targetProjectId)
      stop()
      return
    }
    if (next === targetProjectId) return
    cancelHomeNavigation()
    projectSwitch.cancelPending(targetProjectId)
    stop()
  })
  return stop
}

/**
 * Shared Home item action handlers: exact origin resolution, latest-wins
 * cancellation, and cross-workspace return context.
 */
export function useHomeItemOriginActions({
  workspaceId,
  replayRequestRef,
  onMailReplay
}: {
  workspaceId: string
  replayRequestRef: { current: number }
  onMailReplay: (replay: BotHomeReplay) => void
}): {
  openGroupSource: (item: BotHomeItem, link: BotGroupOriginLink) => Promise<void>
  openMailSource: (item: BotHomeItem, link: BotMailThreadOriginLink) => Promise<void>
  openApprovalSource: (item: BotHomeItem, link: BotApprovalOriginLink) => Promise<void>
} {
  const localRequestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      localRequestRef.current += 1
    }
  }, [])

  const openGroupSource = async (item: BotHomeItem, link: BotGroupOriginLink): Promise<void> => {
    const groupId = link.groupId.trim()
    const sourceMessageId = link.sourceMessageId.trim()
    if (!groupId || !sourceMessageId) {
      toast.error('This group source link is missing its group or source message ID')
      return
    }
    if (!mountedRef.current) return

    const epoch = beginHomeNavigation()
    const localRequest = ++localRequestRef.current
    const workspaceAtStart = useWorkspaceStore.getState().activeProjectId
    const isCurrent = (): boolean =>
      mountedRef.current &&
      localRequestRef.current === localRequest &&
      isHomeNavigationCurrent(epoch) &&
      (workspaceAtStart.trim() === '' ||
        useWorkspaceStore.getState().activeProjectId === workspaceAtStart)

    const groups = useBotGroupsStore.getState()
    let home = groups.homesByGroup[groupId]
    if (!hasExactSourceMessage(home, groupId, sourceMessageId)) {
      let refreshed: Awaited<ReturnType<typeof groups.refreshHome>>
      try {
        refreshed = await groups.refreshHome(groupId)
      } catch (error) {
        if (!isCurrent()) return
        toast.error('Could not load the source group', {
          description:
            error instanceof Error ? error.message : 'The linked group could not be loaded.'
        })
        return
      }
      if (!isCurrent()) return
      if (!refreshed || refreshed.group.id !== groupId) {
        toast.error('Could not load the source group', {
          description: 'The linked group is unavailable or not loaded.'
        })
        return
      }
      home = refreshed
    }
    if (!isCurrent()) return

    const currentGroups = useBotGroupsStore.getState()
    const group = currentGroups.groups.find((candidate) => candidate.id === groupId)
    const resolvedGroup = group ?? home?.group
    if (!resolvedGroup || resolvedGroup.id !== groupId) {
      toast.error('Could not load the source group', {
        description: 'The linked group is unavailable or not loaded.'
      })
      return
    }
    if (!hasExactSourceMessage(home, groupId, sourceMessageId)) {
      toast.error('Source message not found', {
        description: 'The linked source message is no longer in that group.'
      })
      return
    }

    const navigation = useHomeNavigation.getState()
    navigation.setOrigin({
      workspaceId,
      itemId: item.id,
      title: item.title,
      botSlug: item.botSlug ?? null,
      groupId: item.groupId ?? null
    })
    navigation.requestGroupMessage(groupId, sourceMessageId)
    currentGroups.enterGroupWorkspace(resolvedGroup)
  }

  const openMailSource = async (
    item: BotHomeItem,
    link: BotMailThreadOriginLink
  ): Promise<void> => {
    const owner = item.botSlug?.trim() ?? ''
    const threadId = link.threadId.trim()
    if (!owner || !threadId) {
      toast.error('This mail link is missing its owning Bot or thread ID')
      return
    }
    if (!mountedRef.current) return

    replayRequestRef.current += 1
    const requestId = replayRequestRef.current
    const isCurrent = (): boolean => mountedRef.current && replayRequestRef.current === requestId

    let result: Awaited<ReturnType<typeof getBotMailThread>>
    try {
      result = await getBotMailThread(owner, threadId)
    } catch (error) {
      if (!isCurrent()) return
      toast.error('Could not open the mail thread', {
        description: error instanceof Error ? error.message : 'The mail thread could not be loaded.'
      })
      return
    }
    if (!isCurrent()) return
    if (!result.ok || !result.data) {
      toast.error('Could not open the mail thread', {
        description: result.message ?? 'The mail thread could not be loaded.'
      })
      return
    }
    const messages = result.data.messages ?? []
    if (
      result.data.threadId !== threadId ||
      messages.length === 0 ||
      !messages.some((mail) => mail.fromBotSlug === owner || mail.toBotSlug === owner)
    ) {
      toast.error('Could not open the mail thread', {
        description: "The thread does not belong to the todo's Bot or has no loaded messages."
      })
      return
    }
    const title =
      link.subject?.trim() || messages[messages.length - 1]?.subject || result.data.threadId
    onMailReplay({ kind: 'mail', title, mails: messages })
  }

  const openApprovalSource = async (
    item: BotHomeItem,
    link: BotApprovalOriginLink
  ): Promise<void> => {
    const owner = item.botSlug?.trim() ?? ''
    const automationId = link.automationId.trim()
    const runId = link.runId.trim()
    if (!owner || !automationId || !runId) {
      toast.error('This approval link is missing its owning Bot, automation, or run ID')
      return
    }
    if (!mountedRef.current) return

    const epoch = beginHomeNavigation()
    const localRequest = ++localRequestRef.current
    const workspaceAtStart = useWorkspaceStore.getState().activeProjectId
    const isCurrent = (): boolean =>
      mountedRef.current &&
      localRequestRef.current === localRequest &&
      isHomeNavigationCurrent(epoch) &&
      (workspaceAtStart.trim() === '' ||
        useWorkspaceStore.getState().activeProjectId === workspaceAtStart)

    let detailResult: Awaited<ReturnType<typeof getAutomation>>
    try {
      detailResult = await getAutomation(automationId as AutomationId)
    } catch (error) {
      if (!isCurrent()) return
      toast.error('Could not load the approval run', {
        description: error instanceof Error ? error.message : 'The automation could not be loaded.'
      })
      return
    }
    if (!isCurrent()) return
    if (!detailResult.success) {
      toast.error('Could not load the approval run', {
        description: detailResult.error || 'The automation could not be loaded.'
      })
      return
    }
    const automation = detailResult.data.automation
    if ((automation.bot_slug ?? '').trim() !== owner) {
      toast.error('Approval run ownership could not be verified', {
        description: "The linked automation does not belong to the todo's Bot."
      })
      return
    }

    let runsResult: Awaited<ReturnType<typeof listAutomationRuns>>
    try {
      runsResult = await listAutomationRuns(automation.id, APPROVAL_RUN_LOOKUP_LIMIT)
    } catch (error) {
      if (!isCurrent()) return
      toast.error('Could not load the approval run', {
        description: error instanceof Error ? error.message : 'The run list could not be loaded.'
      })
      return
    }
    if (!isCurrent()) return
    if (!runsResult.success) {
      toast.error('Could not load the approval run', {
        description: runsResult.error || 'The run list could not be loaded.'
      })
      return
    }
    const run = runsResult.data.find((candidate) => candidate.id === runId)
    if (!run || run.automation_id !== automation.id) {
      toast.error('Approval run not found', {
        description: 'The linked run is not available for this automation.'
      })
      return
    }
    const nodeId = link.nodeId?.trim() ?? ''
    if (nodeId && !run.graph.nodes.some((node) => node.id === nodeId)) {
      toast.error('Approval run target is invalid', {
        description: 'The linked approval step is no longer in this run.'
      })
      return
    }
    const projectId = automation.project_id.trim()
    if (!projectId) {
      toast.error('Project for this approval run is not loaded', {
        description: 'The project workspace is unavailable.'
      })
      return
    }

    const focusRequest = {
      automationId: automation.id,
      run,
      nodeId: nodeId ? (nodeId as NodeId) : null
    }
    const rememberOrigin = (): void => {
      if (workspaceId === projectId) return
      useHomeNavigation.getState().setOrigin({
        workspaceId,
        itemId: item.id,
        title: item.title,
        botSlug: item.botSlug ?? null,
        groupId: item.groupId ?? null
      })
    }

    const destination = parseWorkspaceTarget(projectId)
    if (destination.kind === 'bot') {
      if (destination.slug !== owner) {
        toast.error('Approval run ownership could not be verified', {
          description: 'The linked run workspace belongs to a different Bot.'
        })
        return
      }
      let bot = useBotWorkspaceStore
        .getState()
        .bots.find((candidate) => candidate.slug === destination.slug)
      if (!bot) {
        try {
          const loaded = await useBotWorkspaceStore.getState().refreshBots()
          if (!isCurrent()) return
          bot = loaded.find((candidate) => candidate.slug === destination.slug)
        } catch (error) {
          if (!isCurrent()) return
          toast.error('Bot workspace for this approval run is not loaded', {
            description:
              error instanceof Error ? error.message : 'The owning Bot could not be loaded.'
          })
          return
        }
      }
      if (!bot) {
        toast.error('Bot workspace for this approval run is not loaded', {
          description: 'The owning Bot could not be found.'
        })
        return
      }
      if (!isCurrent()) return
      if (useWorkspaceStore.getState().activeProjectId !== projectId) {
        useBotWorkspaceStore.getState().enterBotWorkspace(bot)
      }
      if (useWorkspaceStore.getState().activeProjectId !== projectId) {
        toast.error('Bot workspace for this approval run is not loaded', {
          description: 'The owning Bot workspace could not be opened.'
        })
        return
      }
      rememberOrigin()
      useWorkspaceStore.getState().addAutomationsTab(projectId)
      useAutomationFocus.getState().requestRun(projectId, focusRequest)
      return
    }

    const project = useProjectStore
      .getState()
      .projects.find((candidate) => candidate.id === projectId && !candidate.isArchived)
    if (!project) {
      toast.error('Project for this approval run is not loaded', {
        description: 'The project workspace is unavailable.'
      })
      return
    }
    if (!isCurrent()) return

    const stopGuard = guardExpectedProjectSwitch(workspaceId, projectId, epoch)
    let switchPromise: ReturnType<typeof openProjectThen> | undefined
    try {
      switchPromise = openProjectThen(projectId, () => {
        stopGuard()
        if (!isHomeNavigationCurrent(epoch)) return
        const workspace = useWorkspaceStore.getState()
        if (workspace.activeProjectId !== projectId) return
        rememberOrigin()
        workspace.addAutomationsTab(projectId)
        useAutomationFocus.getState().requestRun(projectId, focusRequest)
      })
    } catch {
      stopGuard()
      if (isCurrent()) {
        toast.error('Project for this approval run is not loaded', {
          description: 'The project workspace could not be opened.'
        })
      }
      return
    }
    if (switchPromise && typeof switchPromise.finally === 'function') {
      void switchPromise.finally(stopGuard)
    }
  }

  return { openGroupSource, openMailSource, openApprovalSource }
}
