import { useCallback, useMemo } from 'react'
import { toast } from 'sonner'
import { chatNotStarted } from '@/components/chat/new-chat/chat-not-started'
import { isEmptyStartChat, replaceEmptyChat } from '@/components/chat/new-chat/open-new-chat'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { PrepareChatError } from '@/lib/agents/acp-spawn-errors'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { QUICK_CHAT_AGENT_CWD } from '@/stores/acp-reuse-keys'
import { useAcpStore } from '@/stores/acp-store'
import type { OptionValues } from '@/stores/acp-store/composer-options'
import { type AgentTab, catalogFromSessionState, type ModelCatalog } from './selector-model'
import { type SwitchModelPick, useAgentSwitch } from './use-agent-switch'

/**
 * The state of the composer agent's own model list, when it is not simply
 * ready (the launcher before its warm session is up).
 */
export interface SelectorModelStatus {
  loading: boolean
  error: PrepareChatError | null
  /** The list on screen is from the cache, not the agent (after an error). */
  stale: boolean
  signInLabel: string | null
  onSignIn: (() => void) | null
  onRetry: (() => void) | null
}

/**
 * Where the selector gets its agents and where its picks go. A chat has a
 * live session (`useSessionSelectorSource`); the launcher has a draft with no
 * session yet (`kind: 'draft'`).
 */
export interface SelectorSource {
  kind: 'session' | 'draft'
  /** Unique per mounted selector; keys the sliding thumbs. */
  key: string
  agentConfigs: readonly StoredAgentConfig[]
  entries: readonly SupportedAcpAgentEntry[]
  /** The chat's own agent, or the launcher's selected agent. */
  currentConfigId: string | null
  /** Armed switch target (chat only). */
  armedConfigId: string | null
  /**
   * The chat has not started (chat only): a pick on another agent's tab moves
   * it to that agent at once instead of arming a switch.
   */
  emptyChat: boolean
  blocked: boolean
  turnBusy: boolean
  installingConfigId: string | null
  install: (entry: SupportedAcpAgentEntry) => void
  /** Where other agents' model lists are read or prepared. */
  workspace: { cwd: string; projectId: string; quick?: boolean }
  /** The chat agent's own list while a switch is armed (chat only). */
  liveCatalog: ModelCatalog | null
  /** A model of the chat's own agent while a switch is armed (chat only). */
  pickCurrentModel: (catalog: ModelCatalog | null, value: string, values?: OptionValues) => void
  /** A model on another agent's tab: arm the switch, or select the agent. */
  pickOtherModel: (configId: string, pick: SwitchModelPick) => void
  cancelThenSwitch: (configId: string, pick: SwitchModelPick) => Promise<void>
  /**
   * Draft only: a tab click selects that agent for the new chat (the old agent
   * picker). Chat tabs only show another agent's models.
   */
  selectAgent: ((tab: AgentTab) => void) | null
  modelStatus: SelectorModelStatus | null
  /** Registry agent ids with a newer version (launcher; marked on agents). */
  updateAgentIds: ReadonlySet<string> | null
  /**
   * Real re-fetch of one agent's model list (the selector passes the viewed /
   * effective agent and an abort signal that fires when it switches away).
   */
  refreshModels?: ((configId: string, signal?: AbortSignal) => Promise<void> | void) | null
  /** Config ids whose refresh is in flight (button busy/disabled state). */
  refreshingModels?: Readonly<Record<string, true>>
  /**
   * How this selector uses account availability (Item 234): a new-bot draft is
   * `default-config`, an existing chat/bot binding is `history` (current
   * inactive agent shown read-only with a reason), execution is `schedule`.
   */
  selectionPurpose?: import('./use-activated-agents').AgentSelectionPurpose
}

const EMPTY_REFRESHING_MODELS: Readonly<Record<string, true>> = {}

/** The selector source for a chat with a live session. */
export function useSessionSelectorSource(sessionId: string): SelectorSource {
  const sw = useAgentSwitch(sessionId)
  const cwd = useAcpStore((s) => s.sessions?.[sessionId]?.cwd ?? '')
  const projectId = useAcpStore((s) => s.sessions?.[sessionId]?.projectId ?? '')
  const quick = useAcpStore((s) => s.sessions?.[sessionId]?.kind === 'quick')
  const liveModels = useAcpStore((s) => s.sessions?.[sessionId]?.models ?? null)
  const liveOptions = useAcpStore((s) => s.sessions?.[sessionId]?.configOptions ?? null)
  const emptyChat = useAcpStore((s) => chatNotStarted(s, sessionId))
  const refreshingModels = useAcpStore((s) => s.refreshingAgentModels ?? EMPTY_REFRESHING_MODELS)
  const refreshModels = useCallback(
    (configId: string, signal?: AbortSignal): Promise<void> => {
      const state = useAcpStore.getState()
      const live = state.sessions?.[sessionId]
      const liveQuick = live?.kind === 'quick'
      return state
        .refreshAgentModels({
          configId,
          cwd: liveQuick ? QUICK_CHAT_AGENT_CWD : (live?.cwd ?? cwd),
          projectId: liveQuick ? '' : (live?.projectId ?? projectId),
          quick: liveQuick,
          sessionId,
          signal
        })
        .then(() => undefined)
    },
    [sessionId, cwd, projectId]
  )

  return useMemo<SelectorSource>(
    () => ({
      kind: 'session',
      key: sessionId,
      agentConfigs: sw.agentConfigs,
      entries: sw.entries,
      currentConfigId: sw.currentConfigId,
      armedConfigId: sw.armedConfigId,
      emptyChat,
      blocked: sw.blocked,
      turnBusy: sw.turnBusy,
      installingConfigId: sw.installingConfigId,
      install: sw.install,
      workspace: { cwd, projectId, ...(quick ? { quick: true } : {}) },
      liveCatalog: catalogFromSessionState(liveModels, liveOptions),
      pickCurrentModel: (_catalog, value, values) => {
        // Back to the chat's own agent: drop the armed switch, set the model
        // and its values.
        const store = useAcpStore.getState()
        store.cancelAgentSwitch(sessionId)
        void store
          .pickModel(sessionId, value, values)
          .catch(() => toast.error('Could not switch model. Try again.'))
      },
      pickOtherModel: (configId, pick) => {
        // An empty chat has nothing to hand off, so it moves at once.
        if (isEmptyStartChat(sessionId)) {
          void replaceEmptyChat(sessionId, configId, pick)
          return
        }
        void sw.armWithModel(configId, pick)
      },
      cancelThenSwitch: sw.cancelThenSwitch,
      selectAgent: null,
      modelStatus: null,
      updateAgentIds: null,
      refreshModels,
      refreshingModels
    }),
    [
      sessionId,
      sw,
      cwd,
      projectId,
      quick,
      liveModels,
      liveOptions,
      emptyChat,
      refreshModels,
      refreshingModels
    ]
  )
}
