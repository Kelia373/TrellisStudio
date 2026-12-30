import { toast } from 'sonner'
import { isBotWorkspaceOnScreen } from '@/lib/bot-workspace-exit'
import { logFrontendError } from '@/lib/log-api'
import { leaveQuickChatView, noProjectChatKind, showNoProjectChat } from '@/lib/no-project-chat'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import type { SwitchOutcome, SwitchRequest } from '@/lib/project-switch/types'
import { releaseFocusNotOfProject } from '@/lib/release-stale-focus'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { sessionProjectId, useAcpStore } from '@/stores/acp-store'
import { useAgentChatLifetimeStore } from '@/stores/agent-chat-lifetime-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { useSSHStore } from '@/stores/ssh-store'
import {
  agentChatTabId,
  findPaneById,
  findPaneContainingTab,
  useWorkspaceStore
} from '@/stores/workspace-store'
import type { DropPosition } from '@/types/workspace.types'

/** Where a chat tab should land: into `paneId` (`center`) or split off its `zone` edge. */
export interface AgentChatPlacement {
  paneId: string
  zone: DropPosition
}

/**
 * `opened`: the tab is on screen in this project. `switched-project`: the chat
 * belongs to another project and the switch was started. `rejected`: a
 * placement was requested for a foreign chat; nothing was changed.
 */
export type OpenAgentChatOutcome = 'opened' | 'switched-project' | 'rejected'

/**
 * Put the chat tab into the requested pane or split. An existing tab moves (no
 * duplicate); a missing target pane falls back to today's open-in-place.
 */
function openAgentChatAtPlacement(sessionId: string, placement: AgentChatPlacement): void {
  const workspace = useWorkspaceStore.getState()
  const target = findPaneById(workspace.root, placement.paneId)
  if (target?.type !== 'leaf') {
    workspace.addAgentChatTab(sessionId)
    return
  }
  // Creates the tab in the target pane, or just activates it where it already is.
  workspace.addAgentChatTab(sessionId, placement.paneId)
  const tabId = agentChatTabId(sessionId)
  const source = findPaneContainingTab(useWorkspaceStore.getState().root, tabId)
  if (!source) return
  const next = useWorkspaceStore.getState()
  if (placement.zone === 'center') {
    next.moveTabToPane(tabId, source.id, placement.paneId)
    return
  }
  // The only tab of a pane cannot be split off that same pane.
  if (source.id === placement.paneId && source.tabs.length < 2) return
  next.moveTabToNewSplit(tabId, source.id, placement.paneId, placement.zone)
}

/**
 * Bring an Agent chat on screen IN ITS OWN PROJECT. Each project has its own
 * pane tree and only the active one is visible, so adding another project's
 * chat tab directly would land it in the wrong workspace. A chat owned by
 * another project switches to that project first (the sidebar "needs you"
 * pattern): the chat is retained + one-shot focused for the owner, and an
 * explicit `open` switch request activates it once the owner's tree is
 * committed. Unknown ownership opens in place (fail-open).
 *
 * With a `placement` the tab lands in that pane or split instead; a chat owned
 * by another project is rejected (no tab, no project switch, no retain).
 *
 * A quick or older chat (no project) opens in the quick view. With a
 * `placement` it is rejected. A project chat closes the quick view first.
 */
export function openAgentChatInOwnProject(
  sessionId: string,
  source: string,
  placement?: AgentChatPlacement
): OpenAgentChatOutcome {
  const acp = useAcpStore.getState()
  // A bot chat belongs to its bot's workspace tree, never to the active
  // project's: switch into that bot workspace and open the tab there.
  const chat = acp.sessions[sessionId] ?? acp.sessionIndex.find((item) => item.id === sessionId)
  const botSlug = chat?.botSlug ?? null
  if (botSlug) {
    const bots = useBotWorkspaceStore.getState()
    const bot = bots.bots.find((item) => item.slug === botSlug)
    if (!bot) {
      if (placement) {
        void logFrontendError({
          level: 'info',
          source,
          message: `Rejected placement of bot chat ${sessionId}: bot ${botSlug} is not loaded`
        })
        return 'rejected'
      }
      // Bots not read yet (reload / deep link): read them, then open the chat
      // in its owner bot workspace rather than whatever tree is on screen. The
      // intent token drops the callback when the user navigated elsewhere or
      // started another lookup meanwhile (latest wins).
      const intent = projectSwitch.beginIntent()
      void bots.refreshBots().then((list) => {
        if (!projectSwitch.isIntentCurrent(intent)) return
        const found = list.find((item) => item.slug === botSlug)
        if (found) useBotWorkspaceStore.getState().openBotChat(found, sessionId)
      })
      return 'opened'
    }
    if (bot) {
      const activeTarget = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
      const inThisBot = activeTarget.kind === 'bot' && activeTarget.slug === bot.slug
      if (placement) {
        if (!inThisBot) {
          void logFrontendError({
            level: 'info',
            source,
            message: `Rejected placement of bot chat ${sessionId}: it belongs to bot ${botSlug}`
          })
          return 'rejected'
        }
        openAgentChatAtPlacement(sessionId, placement)
        return 'opened'
      }
      if (inThisBot) {
        leaveQuickChatView(source)
        useWorkspaceStore.getState().addAgentChatTab(sessionId)
      } else {
        bots.openBotChat(bot, sessionId)
      }
      return 'opened'
    }
  }
  // A quick or older chat has no project tree. It opens in the quick view,
  // never as a tab in the active project.
  const noProject = noProjectChatKind(acp, sessionId)
  if (noProject) {
    if (placement) {
      void logFrontendError({
        level: 'info',
        source,
        message: `Rejected placement of ${noProject} chat ${sessionId}: it has no project`
      })
      return 'rejected'
    }
    showNoProjectChat(sessionId, noProject, source)
    return 'opened'
  }
  leaveQuickChatView(source)
  const owner = sessionProjectId(acp, sessionId)
  const activeProjectId = useProjectStore.getState().activeProjectId
  const inBotWorkspace = isBotWorkspaceOnScreen()
  if (!owner || (owner === activeProjectId && !inBotWorkspace)) {
    if (placement) {
      if (inBotWorkspace) {
        // The visible tree is a bot's: a project chat must not land in it.
        void logFrontendError({
          level: 'info',
          source,
          message: `Rejected placement of chat ${sessionId}: a bot workspace is on screen`
        })
        return 'rejected'
      }
      openAgentChatAtPlacement(sessionId, placement)
    } else {
      useWorkspaceStore.getState().addAgentChatTab(sessionId)
    }
    return 'opened'
  }
  if (owner === activeProjectId) {
    if (placement) {
      void logFrontendError({
        level: 'info',
        source,
        message: `Rejected placement of chat ${sessionId}: a bot workspace is on screen`
      })
      return 'rejected'
    }
    // The chat belongs to the selected project, but a bot/group tree is on
    // screen: switch the coordinator straight to the project and add the tab
    // once its tree is committed (never insert into the virtual tree).
    openProjectThen(owner, () => useWorkspaceStore.getState().addAgentChatTab(sessionId))
    return 'switched-project'
  }
  if (placement) {
    void logFrontendError({
      level: 'info',
      source,
      message: `Rejected placement of chat ${sessionId}: owned by project ${owner}, active project is ${activeProjectId}`
    })
    return 'rejected'
  }
  const lifetime = useAgentChatLifetimeStore.getState()
  lifetime.retainProjectChats(owner, [sessionId])
  lifetime.requestFocus(owner, sessionId)
  void logFrontendError({
    level: 'info',
    source,
    message: `Opening chat ${sessionId} switches project ${activeProjectId} -> ${owner}`
  })
  // Activating the tab is a no-op when the commit's chat reattach already
  // put it on screen.
  openProjectThen(owner, () => useWorkspaceStore.getState().addAgentChatTab(sessionId))
  return 'switched-project'
}

/**
 * Switch to `projectId` the way the sidebar's project select does
 * (client-only on every surface), then run `afterCommit` once that project's
 * tree is the one on screen, so whatever it opens lands in that tree. It is
 * an explicit open (not an effect-driven pick): it survives the pick the
 * workspace hook issues for the same project.
 */
export function openProjectThen(
  projectId: string,
  afterCommit: () => void,
  options?: { isValid?: () => boolean }
): Promise<SwitchOutcome> {
  // The coordinator handles a virtual workspace on screen directly: it parks
  // the bot/group tree and hydrates the target project (no intermediate
  // restore of the project the bot was entered from).
  releaseFocusNotOfProject(projectId)
  useProjectStore.getState().selectProject(projectId)
  useSSHStore.getState().selectProfile(null)
  const request: SwitchRequest = { kind: 'open', projectId, afterCommit }
  if (options?.isValid) request.isValid = options.isValid
  return projectSwitch.request(request)
}

/**
 * Place an Agent chat in a pane or split (drag-and-drop, "Open in split"). Only
 * an `opened` outcome loads the session (a closed chat needs it, as a card
 * click does); a foreign chat is rejected with a toast and never resumed.
 */
export function openAgentChatPlaced(
  sessionId: string,
  source: string,
  placement: AgentChatPlacement
): OpenAgentChatOutcome {
  const outcome = openAgentChatInOwnProject(sessionId, source, placement)
  if (outcome === 'rejected') {
    toast.info(
      noProjectChatKind(useAcpStore.getState(), sessionId)
        ? 'A chat with no project cannot open in a pane.'
        : 'That chat belongs to another project.'
    )
    return outcome
  }
  if (outcome === 'opened') {
    const fail = (error: unknown): void => {
      // Never the chat title or any prompt text: the error message only.
      const reason = error instanceof Error ? error.message : 'unknown error'
      void logFrontendError({
        level: 'warn',
        source,
        message: `Open chat ${sessionId} failed: ${reason}`
      })
      toast.error('Could not open that chat. Try again.')
    }
    try {
      void useAcpStore.getState().openHistorySession(sessionId, { deferAgent: true }).catch(fail)
    } catch (error) {
      fail(error)
    }
  }
  return outcome
}
