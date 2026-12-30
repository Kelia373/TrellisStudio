function paneTreeHasTabs(node: PaneNode): boolean {
  if (node.type === 'leaf') return node.tabs.length > 0
  return node.children.some((child) => paneTreeHasTabs(child))
}

/**
 * True when a parkable tree already holds at least one open tab (chat, editor,
 * terminal, etc.). Ordinary Rail clicks restore that content instead of
 * opening the main chat or a launcher over it.
 */
function workspaceHasOpenTabs(workspace: { root: PaneNode; activePaneId: string }): boolean {
  const activePane = findPaneById(workspace.root, workspace.activePaneId)
  if (activePane?.type === 'leaf' && activePane.tabs.length > 0) return true
  return paneTreeHasTabs(workspace.root)
}

/**
 * Shared client store for the Bots list and the virtual Bot workspaces.
 *
 * The workspace actually on screen is `workspace-store.activeProjectId`:
 * `bot:<slug>` for a bot, a project id for a project. The active bot is
 * derived from it (`useActiveBotSlug`), so the Rail highlight and the pane tree
 * can never disagree. This store owns the bot list, the chat launch sequence
 * (main chat or new chat) and entering / leaving a bot workspace.
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import { engineBindingAvailability } from '@/lib/account-availability'
import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { filesystemApi } from '@/lib/api'
import { agentForBot } from '@/lib/bot-agent'
import { chatsOfBot } from '@/lib/bot-chats'
import { pruneBotDerivedConfigs } from '@/lib/bot-derived-configs'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import { pendingOptionsForBinding } from '@/lib/bot-model-binding'
import { applyBotPermissionMode } from '@/lib/bot-permission-mode'
import { prewarmBotSilently } from '@/lib/bot-prewarm'
import { leaveBotWorkspace } from '@/lib/bot-workspace-exit'
import {
  type BotView,
  listBots,
  clearBotHome as requestClearBotHome,
  saveBot,
  saveInputFromBot
} from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { leaveQuickChatView } from '@/lib/no-project-chat'
import { projectSwitch } from '@/lib/project-switch/coordinator'
import { navigateToChatSession, navigateToWorkspaceRoot } from '@/lib/router-navigate'
import { resolveInitialSessionBinding } from '@/lib/session-active-binding'
import { randomUUID } from '@/lib/uuid'
import { botWorkspaceId, parseWorkspaceTarget, workspaceTargetId } from '@/lib/workspace-target'
import { agentReuseKey } from '@/stores/acp-reuse-keys'
import { useAcpStore } from '@/stores/acp-store'
import { useBotSettingsDraftStore } from '@/stores/bot-settings-draft-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'
import { sessionBindingNow, useSessionBindingsStore } from '@/stores/session-bindings-store'
import { agentChatTabId, findPaneById, useWorkspaceStore } from '@/stores/workspace-store'
import type { PaneNode } from '@/types/workspace.types'

/** How long a bot chat may wait for its session before the UI gives up waiting. */
export const BOT_CHAT_START_TIMEOUT_MS = 30_000

class BotChatStartTimeout extends Error {
  constructor() {
    super('The agent did not answer in time')
    this.name = 'BotChatStartTimeout'
  }
}

const grantedBotFolders = new Set<string>()

/** Reset the granted bot folder cache between unit tests. */
export function _resetGrantedBotFoldersForTests(): void {
  grantedBotFolders.clear()
}

/**
 * Grant the Tauri desktop `plugin-fs` scope for bot folder roots so the right-hand
 * `FileExplorer` can read `<app_data>/bots/<slug>` without hitting a scope block.
 * Non-blocking: failures log silently and stay retryable on the next entry.
 */
async function grantBotFolderScopes(paths: string[]): Promise<void> {
  const fresh = [...new Set(paths)].filter((path) => path && !grantedBotFolders.has(path))
  if (fresh.length === 0) return
  try {
    const grant = await filesystemApi.grantFsScope(fresh)
    if (grant.success) {
      for (const path of fresh) grantedBotFolders.add(path)
    } else {
      void logFrontendError({
        level: 'warn',
        source: 'BotWorkspaceStore.grantFsScope',
        message: `Bot folder fs scope grant failed: ${grant.error ?? 'unknown error'}`
      })
    }
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'BotWorkspaceStore.grantFsScope',
      message: `Bot folder fs scope grant threw: ${error instanceof Error ? error.message : String(error)}`
    })
  }
}

/**
 * Background, low-priority prewake for a bot history chat: once the first
 * screen has installed from disk, warm the agent process for the bot's config
 * and folder so the user's first keystroke/send does not pay a cold spawn.
 * Every failure is silent (warn log only) and never blocks or toasts.
 */
function prewakeBotHistorySession(sessionId: string): void {
  try {
    const state = useAcpStore.getState()
    const session = state.sessions?.[sessionId]
    if (session && session.status !== 'closed') return
    const entry = state.sessionIndex?.find((item) => item.id === sessionId)
    const activeSlug = activeBotSlugNow()
    const botSlug = entry?.botSlug ?? session?.botSlug ?? activeSlug
    if (!activeSlug || !botSlug || botSlug !== activeSlug) return
    const bot = useBotWorkspaceStore.getState().bots.find((item) => item.slug === botSlug)
    // Item 221: an existing chat resumes on its own active binding, never on
    // whatever the Bot's settings happen to say today.
    const ownBinding = sessionBindingNow(sessionId)
    const configId =
      ownBinding?.agentId ||
      entry?.agentConfigId ||
      (bot
        ? agentForBot(bot.engineBinding, state.agentConfigs ?? [], cachedLastSelectedAgentId())
        : null)
    const cwd = session?.cwd || entry?.cwd || bot?.folderPath
    if (!configId || !cwd) return
    const projectId = (session?.projectId || entry?.projectId || '').trim() || undefined
    const reuseKey = agentReuseKey(configId, cwd, projectId)
    const liveAgent = state.configToLiveAgent?.[reuseKey]
    if (liveAgent && state.agentStatus?.[liveAgent] === 'connected') return
    if (typeof state.prewarmAgent !== 'function') return
    void Promise.resolve(state.prewarmAgent(configId, cwd, projectId)).catch((error: unknown) => {
      void logFrontendError({
        level: 'warn',
        source: 'BotWorkspaceStore.prewakeHistory',
        message: `Background prewake for bot chat ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`
      })
    })
  } catch (error) {
    void logFrontendError({
      level: 'warn',
      source: 'BotWorkspaceStore.prewakeHistory',
      message: `Background prewake for bot chat ${sessionId} threw: ${error instanceof Error ? error.message : String(error)}`
    })
  }
}

/** Load a chat's transcript when it is not live yet; live chats return at once. */
function ensureHistoryLoaded(sessionId: string): void {
  const report = (error: unknown): void => {
    void logFrontendError({
      level: 'warn',
      source: 'BotWorkspaceStore.openChat',
      message: `Could not open bot chat ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
    })
    toast.error('Could not open that chat. Try again.')
  }
  try {
    // Local history opens at once (`deferAgent`) so reading is never blocked;
    // once it succeeds, silently warm the agent process in the background.
    void Promise.resolve(
      useAcpStore.getState().openHistorySession(sessionId, { deferAgent: true })
    ).then(() => prewakeBotHistorySession(sessionId), report)
  } catch (error) {
    // A synchronous throw must not leave the chat unopened or crash the click.
    report(error)
  }
}

/** Show the instant bot draft launcher in the active (or target) pane. */
function revealBotLauncher(paneId?: string): void {
  const workspace = useWorkspaceStore.getState()
  const target = paneId ?? workspace.activePaneId
  if (!target) return
  const leaf = findPaneById(workspace.root, target)
  // An empty pane already shows BotWorkspaceWelcome; an occupied pane gets
  // the launcher as an overlay, just like a project's New chat.
  if (leaf?.type === 'leaf' && leaf.tabs.length > 0) {
    if (workspace.agentLauncherPaneId !== target) workspace.showAgentLauncher(target)
  }
}

/**
 * Apply a host-confirmed home reset to the local projection: the host has
 * demoted every home of `slug` except a session registered with `txnId`, so
 * only that transaction's home may keep its pin. Never runs before the host
 * confirms (the pending transaction suppresses stale host rows meanwhile).
 */
function applyConfirmedHomeClear(slug: string, txnId: string): void {
  const matches = (entry: { botSlug?: string; botHome?: boolean; botHomeTxn?: string }): boolean =>
    entry.botSlug === slug && entry.botHome === true && entry.botHomeTxn !== txnId
  const patch = (state: {
    sessions?: Record<string, { botSlug?: string; botHome?: boolean; botHomeTxn?: string }>
    sessionIndex?: Array<{ botSlug?: string; botHome?: boolean; botHomeTxn?: string }>
  }) => {
    const sessions = state.sessions
      ? Object.fromEntries(
          Object.entries(state.sessions).map(([id, session]) => {
            if (!matches(session)) return [id, session]
            const { botHome: _home, botHomeTxn: _txn, ...rest } = session
            return [id, rest]
          })
        )
      : undefined
    const sessionIndex = state.sessionIndex?.map((entry) => {
      if (!matches(entry)) return entry
      const { botHome: _home, botHomeTxn: _txn, ...rest } = entry
      return rest
    })
    return {
      ...(sessions ? { sessions } : {}),
      ...(sessionIndex ? { sessionIndex } : {})
    }
  }
  const acp = useAcpStore as unknown as {
    setState?: (update: typeof patch) => void
    getState?: () => Parameters<typeof patch>[0]
  }
  if (typeof acp.setState === 'function') {
    acp.setState((state) => patch(state) as never)
  } else {
    const state = acp.getState?.()
    if (state) Object.assign(state, patch(state))
  }
}

/** Effective index entries for bot UI (pending home resets hide stale pins). */
function botChatsOfCurrent(slug: string): ReturnType<typeof chatsOfBot> {
  return chatsOfBot(effectiveBotChatEntries(useAcpStore.getState().sessionIndex), slug)
}

interface BotWorkspaceState {
  bots: BotView[]
  loaded: boolean
  /** Slug currently starting a chat (disables duplicate rapid clicks). */
  busySlug: string | null
  /** Which chat the busy bot is starting: its main chat or a new chat. */
  busyKind: 'home' | 'new' | null
  /** Bots whose next blank draft send should create a fresh home chat. */
  draftHomeByBot: Record<string, boolean>

  setBots: (bots: BotView[]) => void
  refreshBots: () => Promise<BotView[]>
  /** Enter `bot:<slug>`'s isolated workspace tree, preserving any previous project tree. */
  enterBotWorkspace: (bot: BotView, options?: { openMainChat?: boolean }) => void
  /** Leave any active bot workspace, restoring the project tree it was entered from. */
  exitBotWorkspace: () => void
  /** Drop a deleted bot's parked tree and leave it if it was active. */
  removeBotWorkspace: (slug: string) => void
  /** Start a new chat (or main chat) inside `bot`'s isolated workspace tree. */
  startBotChat: (
    bot: BotView,
    home: boolean,
    options?: { newHome?: boolean }
  ) => Promise<string | null>
  /** Open an existing chat session inside `bot`'s isolated workspace tree. */
  openBotChat: (bot: BotView, sessionId: string) => void
  /**
   * Open the bot's main chat: the existing home chat when there is one, the
   * instant draft launcher otherwise.
   */
  openMainChat: (bot: BotView) => Promise<string | null>
  /**
   * Reset the bot's main chat directly: close and delete the previous home
   * conversation, then open a fresh 0ms blank draft flagged as the bot's next
   * home chat. The old main chat is not kept as an ordinary history chat.
   */
  restartMainChat: (bot: BotView) => string | null
  /** Open an instant draft launcher in `bot`'s workspace (first send starts the chat). */
  openBotDraft: (bot: BotView, paneId?: string, options?: { home?: boolean }) => void
  /** Drop a bot's pending home-draft marker (it was sent or abandoned). */
  clearBotDraftHome: (slug: string) => void
  /** Pause/resume a bot (persisted `enabled`), keeping the local list in sync. */
  setBotEnabled: (bot: BotView, enabled: boolean) => Promise<boolean>
}

/** Latest-wins guard for overlapping bot-list refreshes (out-of-order replies). */
let refreshBotsSeq = 0

export const useBotWorkspaceStore = create<BotWorkspaceState>((set, get) => ({
  bots: [],
  loaded: false,
  busySlug: null,
  busyKind: null,
  draftHomeByBot: {},

  setBots: (bots) => set({ bots, loaded: true }),

  refreshBots: async () => {
    const seq = ++refreshBotsSeq
    const outcome = await listBots()
    if (!outcome.ok) {
      if (seq === refreshBotsSeq) {
        toast.error('Could not read the bots', { description: outcome.message })
      }
      return get().bots
    }
    const next = outcome.data ?? []
    // A slower earlier refresh must never overwrite a newer list.
    if (seq !== refreshBotsSeq) return next
    set({ bots: next, loaded: true })
    const activeTarget = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
    if (activeTarget.kind === 'bot' && !next.some((bot) => bot.slug === activeTarget.slug)) {
      // The bot whose workspace is on screen was deleted elsewhere.
      leaveBotWorkspace()
      useWorkspaceStore.getState().dropProjectTree(workspaceTargetId(activeTarget))
    }
    void grantBotFolderScopes(next.map((bot) => bot.folderPath))
    return next
  },

  enterBotWorkspace: (bot, options) => {
    leaveQuickChatView('bot-workspace')
    void grantBotFolderScopes([bot.folderPath])
    const workspaceId = botWorkspaceId(bot.slug)
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeProjectId !== workspaceId) {
      // Entering a bot workspace from elsewhere abandons any pending home-draft
      // marker left by an earlier visit (openBotDraft re-marks it when meant).
      if (get().draftHomeByBot[bot.slug]) get().clearBotDraftHome(bot.slug)
      // The coordinator is the one switch slot: entering a virtual workspace
      // bumps its sequence (a slow project switch can never land on top) and
      // commits the bot tree synchronously.
      void projectSwitch.enterVirtual(workspaceId)
      // The previous route may still name a project chat; leaving it on screen
      // would let the chat route re-delegate that project chat into this tree.
      navigateToWorkspaceRoot()
    }
    if (options?.openMainChat && !workspaceHasOpenTabs(useWorkspaceStore.getState())) {
      const { home } = botChatsOfCurrent(bot.slug)
      if (home) get().openBotChat(bot, home.id)
      else revealBotLauncher()
    }
  },

  openBotDraft: (bot, paneId, options) => {
    const workspaceId = botWorkspaceId(bot.slug)
    if (useWorkspaceStore.getState().activeProjectId !== workspaceId) {
      get().enterBotWorkspace(bot)
    }
    set((state) => {
      const draftHomeByBot = { ...state.draftHomeByBot }
      if (options?.home === true) draftHomeByBot[bot.slug] = true
      else delete draftHomeByBot[bot.slug]
      return { draftHomeByBot }
    })
    if (options?.home === true) {
      // Every home draft carries one launch transaction id; a restart already
      // minted one (with its host reset), an initial no-home draft mints one.
      const txns = useBotHomeTxnStore.getState()
      if (!txns.draftTxnByBot[bot.slug]) txns.setDraftTxn(bot.slug, randomUUID())
    } else {
      useBotHomeTxnStore.getState().clearDraftTxn(bot.slug)
    }
    revealBotLauncher(paneId)
  },

  clearBotDraftHome: (slug) => {
    set((state) => {
      if (!(slug in state.draftHomeByBot)) return {}
      const draftHomeByBot = { ...state.draftHomeByBot }
      delete draftHomeByBot[slug]
      return { draftHomeByBot }
    })
    useBotHomeTxnStore.getState().clearDraftTxn(slug)
  },

  setBotEnabled: async (bot, enabled) => {
    const outcome = await saveBot(saveInputFromBot(bot, { enabled }))
    if (!outcome.ok || !outcome.data) {
      toast.error(enabled ? 'Could not resume the bot' : 'Could not pause the bot', {
        description: outcome.message
      })
      return false
    }
    const saved = outcome.data
    set((state) => ({
      bots: state.bots.map((item) => (item.slug === saved.slug ? saved : item))
    }))
    return true
  },

  exitBotWorkspace: () => {
    leaveBotWorkspace()
  },

  removeBotWorkspace: (slug) => {
    const workspaceId = botWorkspaceId(slug)
    set((state) => {
      const draftHomeByBot = { ...state.draftHomeByBot }
      delete draftHomeByBot[slug]
      return {
        bots: state.bots.filter((bot) => bot.slug !== slug),
        draftHomeByBot
      }
    })
    const workspace = useWorkspaceStore.getState()
    if (workspace.activeProjectId === workspaceId) leaveBotWorkspace()
    useWorkspaceStore.getState().dropProjectTree(workspaceId)
    useBotHomeTxnStore.getState().clearDraftTxn(slug)
    useBotSettingsDraftStore.getState().dropScope(workspaceId)
    pruneBotDerivedConfigs(slug)
    // Unbind the deleted bot from local history so no ghost chat keeps a
    // `botSlug` pointing at a bot that no longer exists.
    const unbind = <
      T extends {
        botSlug?: string
        botHome?: boolean
        botSessionKind?: string
        refId?: string
        archivedAt?: number
      }
    >(
      item: T
    ): T => {
      if (item.botSlug !== slug) return item
      const {
        botSlug: _slug,
        botHome: _home,
        botSessionKind: _kind,
        refId: _ref,
        archivedAt: _archived,
        ...rest
      } = item
      return rest as T
    }
    const patch = (state: {
      sessions?: Record<
        string,
        {
          botSlug?: string
          botHome?: boolean
          botSessionKind?: string
          refId?: string
          archivedAt?: number
        }
      >
      sessionIndex?: Array<{
        botSlug?: string
        botHome?: boolean
        botSessionKind?: string
        refId?: string
        archivedAt?: number
      }>
    }) => ({
      sessions: Object.fromEntries(
        Object.entries(state.sessions ?? {}).map(([id, session]) => [id, unbind(session)])
      ),
      sessionIndex: (state.sessionIndex ?? []).map((entry) => unbind(entry))
    })
    const acp = useAcpStore as unknown as {
      setState?: (update: typeof patch) => void
      getState?: () => Parameters<typeof patch>[0]
    }
    if (typeof acp.setState === 'function') {
      acp.setState((state) => patch(state) as never)
    } else {
      const state = acp.getState?.()
      if (state) Object.assign(state, patch(state))
    }
  },

  startBotChat: async (bot, home, options) => {
    const acp = useAcpStore.getState()
    if (home && !options?.newHome) {
      const existingHome = botChatsOfCurrent(bot.slug).home
      if (existingHome) {
        get().openBotChat(bot, existingHome.id)
        return existingHome.id
      }
    }
    if (get().busySlug === bot.slug) return null
    const botPoolId = bot.engineBinding.poolId?.trim()
    if (!useModelPoolsStore.getState().loaded && botPoolId && botPoolId !== 'auto') {
      // Only a custom-pool bot needs the pool list before it can resolve its
      // first slot; auto-route bots start synchronously as before.
      await useModelPoolsStore.getState().refresh()
    }
    const availability = useQuotaStore.getState().availability
    const accountAvailability = availability.loaded ? availability.snapshot : null
    if (!availability.loaded) void useQuotaStore.getState().reloadAccountAvailability()
    const bindingCheck = engineBindingAvailability(bot.engineBinding, accountAvailability)
    if (!bindingCheck.available) {
      toast.error('This bot’s saved agent is unavailable', {
        description: bindingCheck.reason ?? 'Choose an available agent in Bot settings.'
      })
      return null
    }
    const pools = useModelPoolsStore.getState().pools
    const cooldowns = useModelPoolsStore.getState().cooldowns
    // Snapshot this new session's own active binding now. Later edits to the
    // Bot's settings only affect newer sessions (Item 221).
    const initialBinding = resolveInitialSessionBinding({
      engineBinding: bot.engineBinding,
      agentConfigs: acp.agentConfigs,
      pools,
      cooldowns,
      nowMs: Date.now(),
      lastSelectedAgentId: cachedLastSelectedAgentId(),
      accountAvailability
    })
    const agentConfigId =
      initialBinding.agentId ||
      agentForBot(bot.engineBinding, acp.agentConfigs, cachedLastSelectedAgentId())
    if (!agentConfigId) {
      toast.error('Choose an agent for this bot first')
      return null
    }
    get().enterBotWorkspace(bot)
    set({ busySlug: bot.slug, busyKind: home ? 'home' : 'new' })

    const applyBindingAndOpen = async (sessionId: string): Promise<void> => {
      const live = useAcpStore.getState()
      const configOptions = live.sessions[sessionId]?.configOptions ?? []
      // Custom API providers are snapshotted on the session binding as
      // `accountId: provider:<id>` with a bare model id. Re-attach the
      // provider id so launch options carry the canonical `<provider>/<model>`
      // id the agent advertises.
      const accountId = initialBinding.accountId
      const bindingProviderId =
        accountId?.startsWith('provider:') && accountId.length > 'provider:'.length
          ? accountId.slice('provider:'.length)
          : bot.engineBinding.kind === 'opencode-api'
            ? (bot.engineBinding.providerId ?? null)
            : null
      const pending = pendingOptionsForBinding(
        {
          kind: 'acp',
          agentId: initialBinding.agentId,
          providerId: bindingProviderId,
          model: initialBinding.modelId ?? null,
          thoughtLevel: initialBinding.thinkingLevel ?? null
        },
        configOptions
      )
      try {
        await live.applyPendingLauncherOptions(sessionId, pending)
      } catch (error) {
        void logFrontendError({
          level: 'warn',
          source: 'BotWorkspaceStore.applyBotBinding',
          message: `Could not apply the bot binding to ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
        })
      }
      // Persist the session's own binding and publish it to the composer.
      await useSessionBindingsStore
        .getState()
        .setBinding(sessionId, initialBinding)
        .catch((error) => {
          void logFrontendError({
            level: 'warn',
            source: 'BotWorkspaceStore.saveActiveBinding',
            message: `Could not save the active binding for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
          })
        })
      if (bot.permissionBias && bot.permissionBias !== 'same-as-chat') {
        try {
          const live = useAcpStore.getState()
          await applyBotPermissionMode(
            (id, modeId) => useAcpStore.getState().setMode(id, modeId),
            sessionId,
            bot.permissionBias,
            live.sessions[sessionId]?.modes
          )
        } catch (error) {
          void logFrontendError({
            level: 'warn',
            source: 'BotWorkspaceStore.applyBotPermission',
            message: `Could not apply ${bot.permissionBias} permission mode to ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
          })
        }
      }
      if (useWorkspaceStore.getState().activeProjectId === botWorkspaceId(bot.slug)) {
        useWorkspaceStore.getState().addAgentChatTab(sessionId)
        navigateToChatSession(sessionId)
      }
      ensureHistoryLoaded(sessionId)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const homeTxn = home ? useBotHomeTxnStore.getState().draftTxnByBot[bot.slug] : undefined
    const started = acp.startChat(agentConfigId, bot.folderPath, undefined, '', {
      botSlug: bot.slug,
      botHome: home,
      ...(homeTxn ? { botHomeTxn: homeTxn } : {})
    })
    // Late results of a timed-out start still open their chat rather than
    // leaving an orphaned session nobody can reach.
    const onLateStart = (): void => {
      void started
        .then(async (sessionId) => {
          await applyBindingAndOpen(sessionId)
        })
        .catch(() => {})
    }
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BotChatStartTimeout()), BOT_CHAT_START_TIMEOUT_MS)
      })
      const sessionId = await Promise.race([started, timeout])
      if (timer) clearTimeout(timer)
      if (home) get().clearBotDraftHome(bot.slug)
      await applyBindingAndOpen(sessionId)
      return sessionId
    } catch (error) {
      if (timer) clearTimeout(timer)
      if (error instanceof BotChatStartTimeout) {
        void logFrontendError({
          level: 'warn',
          source: 'BotWorkspaceStore.startBotChat',
          message: `Starting a chat as ${bot.slug} timed out after ${BOT_CHAT_START_TIMEOUT_MS}ms`
        })
        toast.error('Starting the chat timed out', {
          description:
            'The agent did not answer in time. Check that it is installed and signed in, then try again.'
        })
        onLateStart()
        return null
      }
      void logFrontendError({
        level: 'error',
        source: 'BotWorkspaceStore.startBotChat',
        message: `Could not start a chat as ${bot.slug} (${String(error)})`
      })
      toast.error('Could not start the chat', {
        description: error instanceof Error ? error.message : String(error)
      })
      return null
    } finally {
      if (get().busySlug === bot.slug) set({ busySlug: null, busyKind: null })
    }
  },

  openBotChat: (bot, sessionId) => {
    if (get().draftHomeByBot[bot.slug]) get().clearBotDraftHome(bot.slug)
    const workspaceId = botWorkspaceId(bot.slug)
    if (useWorkspaceStore.getState().activeProjectId !== workspaceId) {
      get().enterBotWorkspace(bot)
    }
    useWorkspaceStore.getState().addAgentChatTab(sessionId)
    ensureHistoryLoaded(sessionId)
  },

  openMainChat: async (bot) => {
    const { home } = botChatsOfCurrent(bot.slug)
    if (home) {
      get().openBotChat(bot, home.id)
      return home.id
    }
    // No home chat yet: open the instant draft launcher (first send starts the
    // real session and becomes the home chat).
    get().openBotDraft(bot)
    return null
  },

  restartMainChat: (bot) => {
    // End the current main chat without deleting it: switch to this bot's
    // workspace, start ONE home transaction (the host persistence clears the
    // old home pin as its own atomic commit; the renderer keeps only the
    // pending reset so a stale host refresh cannot revive it), close the old
    // home tab, and open a fresh blank home draft carrying the transaction id.
    get().enterBotWorkspace(bot)
    const acp = useAcpStore.getState()
    const oldHomeIds = new Set<string>()
    const indexedHome = botChatsOfCurrent(bot.slug).home
    if (indexedHome) oldHomeIds.add(indexedHome.id)
    for (const [id, session] of Object.entries(acp.sessions)) {
      if (session.botSlug === bot.slug && session.botHome === true) oldHomeIds.add(id)
    }
    for (const id of oldHomeIds) {
      useWorkspaceStore.getState().removeTab(agentChatTabId(id))
    }
    const txnId = randomUUID()
    useBotHomeTxnStore.getState().beginReset(bot.slug, txnId)
    const settle = requestClearBotHome(bot.slug, txnId)
    void settle.then((outcome) => {
      if (outcome.ok) {
        useBotHomeTxnStore
          .getState()
          .markHomeDemoted(bot.slug, [...oldHomeIds, ...(outcome.data ?? [])])
        applyConfirmedHomeClear(bot.slug, txnId)
      } else {
        void logFrontendError({
          level: 'warn',
          source: 'BotWorkspaceStore.restartMainChat',
          message: `Host home reset for ${bot.slug} failed: ${outcome.message}`
        })
      }
      useBotHomeTxnStore.getState().finishReset(bot.slug, txnId)
    })
    get().openBotDraft(bot, undefined, { home: true })
    return null
  }
}))

/** Whether `id` is the virtual workspace id of a bot. */
export function isBotWorkspace(id: string | null | undefined): boolean {
  return parseWorkspaceTarget(id).kind === 'bot'
}

/** Slug of the bot whose workspace is on screen, or null for a project view. */
export function useActiveBotSlug(): string | null {
  return useWorkspaceStore((state) => {
    const target = parseWorkspaceTarget(state.activeProjectId)
    return target.kind === 'bot' ? target.slug : null
  })
}

/** The bot whose workspace is on screen; undefined for a project view. */
export function useActiveBot(): BotView | undefined {
  const slug = useActiveBotSlug()
  return useBotWorkspaceStore((state) =>
    slug ? state.bots.find((bot) => bot.slug === slug) : undefined
  )
}

/** Non-react read of the on-screen bot slug. */
export function activeBotSlugNow(): string | null {
  const target = parseWorkspaceTarget(useWorkspaceStore.getState().activeProjectId)
  return target.kind === 'bot' ? target.slug : null
}

/** Session-index fields used to rank a bot's latest activity. */
export interface BotActivitySession {
  botSlug?: string
  archivedAt?: number
  lastActivityAt?: number
}

/**
 * The enabled bot with the newest `lastActivityAt` across its chats. Bots
 * without any recorded activity are skipped; ties keep the earlier bot.
 */
export function mostRecentEnabledBot(
  bots: readonly BotView[],
  sessions: readonly BotActivitySession[]
): BotView | null {
  let best: { bot: BotView; activity: number } | null = null
  for (const bot of bots) {
    if (!bot.enabled) continue
    const own = bot as BotView & { lastActivityAt?: number }
    let activity =
      typeof own.lastActivityAt === 'number' ? own.lastActivityAt : Number.NEGATIVE_INFINITY
    for (const entry of sessions) {
      if (entry.botSlug !== bot.slug) continue
      if (entry.archivedAt !== undefined) continue
      if (typeof entry.lastActivityAt === 'number' && entry.lastActivityAt > activity) {
        activity = entry.lastActivityAt
      }
    }
    if (!Number.isFinite(activity)) continue
    if (!best || activity > best.activity) best = { bot, activity }
  }
  return best?.bot ?? null
}

let startupBotPrewarmConsumed = false

/** Reset the one-shot startup prewarm guard between unit tests. */
export function _resetStartupBotPrewarmForTests(): void {
  startupBotPrewarmConsumed = false
}

/**
 * Silent startup warm-up: once the bot list and persisted session index are
 * both available, warm the ACP process of the most recently active enabled bot
 * in the background. Never blocks startup, never toasts; failures only warn.
 */
export function startStartupBotPrewarm(): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const maybePrewarm = (): void => {
    if (stopped || startupBotPrewarmConsumed) return
    const botState = useBotWorkspaceStore.getState()
    if (!botState.loaded) return
    const acp = useAcpStore.getState()
    const sessions = acp.sessionIndex ?? []
    if (sessions.length === 0) return
    const bot = mostRecentEnabledBot(botState.bots, sessions)
    startupBotPrewarmConsumed = true
    if (!bot) return
    timer = setTimeout(() => {
      if (!stopped) prewarmBotSilently(bot)
    }, 0)
  }
  const stopBots = useBotWorkspaceStore.subscribe(() => maybePrewarm())
  const stopAcp = useAcpStore.subscribe(() => maybePrewarm())
  maybePrewarm()
  return () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    stopBots()
    stopAcp()
  }
}
