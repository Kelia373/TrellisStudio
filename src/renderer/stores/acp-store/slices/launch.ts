/**
 * Launch slice — extracted from ../acp-store.ts (spec-04 PR B). Pure move, no logic changes.
 */

import { toast } from 'sonner'
import type { StateCreator } from 'zustand'
import { flattenConfigOptionValues, wireConfigValue } from '@/components/chat/chat-input-bar-config'
import { type AgentId, acpApi, type ContentBlock, type SessionId } from '@/lib/acp-api'
import type { SessionIndexEntry } from '@/lib/acp-history-persistence'
import { agentPolicyForConfigId } from '@/lib/agents/acp-registry'
import {
  classifySetupError,
  formatAcpSpawnError,
  type PrepareChatError,
  SETUP_ERROR_LABELS
} from '@/lib/agents/acp-spawn-errors'
import { findStoredAgentConfig } from '@/lib/agents/agent-aliases'
import {
  HOST_FULL_ACCESS_MODE_ID,
  hostPermissionModeId,
  hostPermissionTierFromModeId,
  rawModeIdForTier
} from '@/lib/agents/permission-tiers'
import { applyBotPermissionMode } from '@/lib/bot-permission-mode'
import { listBots, type PermissionBias } from '@/lib/bots-api'
import { replaceSelectionContextsWithMarkers } from '@/lib/composer/selection-context'
import { replaceToolTokensWithLabels } from '@/lib/composer/tool-tokens'
import { logFrontendError } from '@/lib/log-api'
import type { InitialRouteDecision } from '@/lib/model-pools-api'
import { sanitizeDisplayText } from '@/lib/skill-tokens'
import { sessionBindingNow } from '@/stores/session-bindings-store'
import { QUICK_CHAT_AGENT_CWD } from '../../acp-reuse-keys'
import { pendingRestartVersionsAfterSpawn } from '../../agent-update-orchestration'
import { dropPromptQueueForSession } from '../../prompt-queue-orchestration'
import { botAgentConfigId, derivedBotConfig } from '../bot-agent-config'
import { isScopedOption, userPickedDuringRestore } from '../composer-options'
import {
  advertisedModelIds,
  botSlugFromPreparedKey,
  cacheOptionsFromSession,
  configIdForAgentId,
  currentSessionModel,
  dropEphemeralSessionState,
  dropPreparedSlots,
  dropRecordKey,
  isLivePreparedSession,
  matchModelId,
  newId,
  normalizeCwd,
  plainLastError,
  prepareChatKey,
  reapOrphanPreparedSession,
  usesNativeModelRoute,
  waitForReadvertisedOptions
} from '../helpers'
import { assertLaunchPermissionConfirmed, sessionPermissionTier } from '../launch-permission'
import { readModelCatalog } from '../model-catalog'
import { clearQuickDraftSession, markQuickDraftSession } from '../quick-draft-marker'
import {
  forgetRegistryMcpServers,
  registryMcpServersAreCurrent
} from '../registry-mcp-fingerprints'
import {
  cancelledChatLaunches,
  ensureLiveAgent,
  ephemeralSessionIds,
  inFlightPrepared,
  inFlightPromotions,
  nextSeq,
  type PreparedLaunchMeta,
  persistSession,
  preparedLaunchMeta,
  promotionFailures,
  reclaimAgentIfUnused,
  releaseWarmAgent,
  runsCurrentLaunch
} from '../shared-state'
import {
  type AcpSession,
  type AcpState,
  ChatLaunchCancelledError,
  type ChatMessage
} from '../types'
import { flushNextQueuedPrompt, runPromptTurn } from './prompt'

type PreparedExpectation = PreparedLaunchMeta

function normalizedText(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizedAccountKey(
  accountKey?: string | null,
  initialRoute?: InitialRouteDecision
): string | null {
  return normalizedText(accountKey) ?? normalizedText(initialRoute?.accountKey)
}

function normalizedPermissionBias(bias?: PermissionBias): string | null {
  if (!bias || bias === 'same-as-chat') return null
  return bias
}

function sameRouteDecision(left?: InitialRouteDecision, right?: InitialRouteDecision): boolean {
  if (!left || !right) return !left && !right
  return (
    normalizedText(left.poolId) === normalizedText(right.poolId) &&
    normalizedText(left.slotId) === normalizedText(right.slotId) &&
    normalizedText(left.accountKey) === normalizedText(right.accountKey) &&
    normalizedText(left.agentId) === normalizedText(right.agentId) &&
    normalizedText(left.providerId) === normalizedText(right.providerId) &&
    normalizedText(left.modelId) === normalizedText(right.modelId) &&
    normalizedText(left.thinkingLevel) === normalizedText(right.thinkingLevel)
  )
}

/**
 * Whether the recorded launch identity of a prepared slot matches the launch
 * asking for it. A slot without recorded metadata can only be reused by a
 * plain launch whose identity is proven by the live session fields alone;
 * route/account/permission/one-shot requests never assume a match.
 */
function metaMatchesExpectation(
  meta: PreparedLaunchMeta | undefined,
  expectation: PreparedExpectation,
  includeBotHome: boolean
): boolean {
  if (!meta) {
    return (
      !normalizedAccountKey(expectation.accountKey, expectation.initialRoute) &&
      !expectation.initialRoute &&
      !normalizedPermissionBias(expectation.botPermissionBias) &&
      !expectation.oneShotQuery
    )
  }
  if (
    meta.projectId !== expectation.projectId ||
    meta.quick !== expectation.quick ||
    normalizedText(meta.botSlug) !== normalizedText(expectation.botSlug) ||
    (includeBotHome && Boolean(meta.botHome) !== Boolean(expectation.botHome)) ||
    normalizedAccountKey(meta.accountKey, meta.initialRoute) !==
      normalizedAccountKey(expectation.accountKey, expectation.initialRoute) ||
    !sameRouteDecision(meta.initialRoute, expectation.initialRoute) ||
    normalizedPermissionBias(meta.botPermissionBias) !==
      normalizedPermissionBias(expectation.botPermissionBias) ||
    Boolean(meta.oneShotQuery) !== Boolean(expectation.oneShotQuery)
  ) {
    return false
  }
  return true
}

/**
 * Whether the host-confirmed binding of a prepared session matches the route
 * the launch asks for. A routed request without a host binding is never reused.
 */
function sessionBindingMatchesExpectation(
  binding: ReturnType<typeof sessionBindingNow>,
  expectation: PreparedExpectation,
  recorded?: PreparedLaunchMeta['hostBinding']
): boolean {
  if (recorded) {
    if (!binding) return false
    if (
      normalizedText(recorded.accountId) !== normalizedText(binding.accountId) ||
      normalizedText(recorded.agentId) !== normalizedText(binding.agentId) ||
      normalizedText(recorded.modelId) !== normalizedText(binding.modelId) ||
      normalizedText(recorded.thinkingLevel) !== normalizedText(binding.thinkingLevel) ||
      normalizedText(recorded.poolId) !== normalizedText(binding.poolId)
    ) {
      return false
    }
  }
  if (
    normalizedAccountKey(expectation.accountKey, expectation.initialRoute) === null &&
    !expectation.initialRoute
  ) {
    return true
  }
  if (!binding) return false
  const accountKey = normalizedAccountKey(expectation.accountKey, expectation.initialRoute)
  if (accountKey && normalizedText(binding.accountId) !== accountKey) return false
  const route = expectation.initialRoute
  if (!route) return true
  const expectedPool = route.poolId && route.poolId !== 'auto' ? normalizedText(route.poolId) : null
  if (normalizedText(binding.poolId) !== expectedPool) return false
  if (normalizedText(binding.agentId) !== normalizedText(route.agentId)) return false
  if (normalizedText(binding.modelId) !== normalizedText(route.modelId)) return false
  if (normalizedText(binding.thinkingLevel) !== normalizedText(route.thinkingLevel)) {
    return false
  }
  return true
}

/**
 * Strict identity match for a prepared slot: only a live session whose host
 * fields, recorded launch identity and host-confirmed route all agree with the
 * requesting launch may be reused. Anything else is released immediately.
 */
function preparedSlotMatchesExpectation(
  state: AcpState,
  key: string,
  sessionId: SessionId,
  expectation: PreparedExpectation
): boolean {
  const session = state.sessions[sessionId]
  if (!session) return false
  if (expectation.quick) {
    if (session.kind !== 'quick') return false
  } else {
    if (session.kind === 'quick') return false
    if (session.projectId !== expectation.projectId) return false
    const [, keyCwd = ''] = key.split('\0')
    if (normalizeCwd(session.cwd) !== normalizeCwd(keyCwd)) return false
  }
  // The prepared key already carries the bot slug; a legacy/live record that
  // omits the redundant field is still proven by the key + recorded metadata.
  if (
    session.botSlug !== undefined &&
    normalizedText(session.botSlug) !== normalizedText(expectation.botSlug)
  ) {
    return false
  }
  const permission = session.permission
  if (permission && (!permission.confirmed || Boolean(permission.blockedReason))) return false
  const meta = preparedLaunchMeta.get(key)
  if (!metaMatchesExpectation(meta, expectation, false)) return false
  return sessionBindingMatchesExpectation(
    sessionBindingNow(sessionId),
    expectation,
    meta?.hostBinding
  )
}

/**
 * Release every other warm slot in the same bot/quick scope that belongs to a
 * different config (rapid agent/bot switches), keeping the targeted key.
 */
function releaseSupersededScopedWarm(
  key: string,
  cwd: string,
  botSlug: string | undefined,
  quick: boolean,
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void
): void {
  if (!botSlug && !quick) return
  const state = get()
  const keys = new Set<string>([
    ...Object.keys(state.preparedSessions ?? {}),
    ...Object.keys(state.preparingChatKeys ?? {}),
    ...Object.keys(state.prepareChatErrors ?? {}),
    ...inFlightPrepared.keys()
  ])
  for (const oldKey of keys) {
    if (oldKey === key) continue
    const [oldConfigId = '', oldCwd = ''] = oldKey.split('\0')
    // Bot warm slots share the app-wide pure-prewarm budget: preparing any bot
    // target releases the previous bot's warm slot (rapid bot/agent switches
    // never accumulate empty sessions).
    const sameScope = botSlug
      ? botSlugFromPreparedKey(oldKey) !== null
      : quick && normalizeCwd(oldCwd) === normalizeCwd(cwd)
    if (!sameScope) continue
    const existing = state.preparedSessions?.[oldKey]
    cancelPreparedChatEntry(oldKey, set)
    if (existing && get().activeSessionId !== existing) {
      void logFrontendError({
        level: 'info',
        source: 'acp-store.prepareChat',
        message: `Released superseded warm session ${existing} for ${oldConfigId} in ${oldCwd}`
      })
      void reapOrphanPreparedSession(get, set, existing).catch(() => undefined)
    }
  }
}

/**
 * The config a prepared key's agent was actually spawned with: a bot with
 * flags runs its derived config (`<base>::bot:<slug>`), a bot without flags
 * (and every ordinary chat) runs the base config.
 */
function preparedLaunchConfigId(state: AcpState, key: string, configId: string): string {
  const botSlug = botSlugFromPreparedKey(key)
  if (!botSlug) return configId
  const derivedId = botAgentConfigId(configId, botSlug)
  return state.agentConfigs.some((config) => config.id === derivedId) ? derivedId : configId
}

/**
 * The derived config a bot chat's process spawns with (the base config plus
 * the bot's extra flags), or the base config when the bot has no flags.
 */
async function resolveBotConfigId(
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void,
  configId: string,
  botSlug: string
): Promise<string> {
  const bots = await listBots()
  const bot = bots.ok ? bots.data?.find((entry) => entry.slug === botSlug) : undefined
  const flags = bot?.extraArgs ?? []
  const base = findStoredAgentConfig(get().agentConfigs, configId)
  const derived = base ? derivedBotConfig(base, botSlug, flags) : null
  if (base && derived) {
    set((s) => ({
      agentConfigs: [
        ...s.agentConfigs.filter((entry) => entry.id !== derived.id),
        { ...base, ...derived }
      ]
    }))
    return derived.id
  }
  return configId
}

function cancelPreparedChatEntry(
  key: string,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void
): void {
  // Drop the in-flight promise identity so a stale task cannot write results
  // or clear a newer prepare's preparingChatKeys in `finally`.
  inFlightPrepared.delete(key)
  preparedLaunchMeta.delete(key)
  set((s) => {
    if (
      !(key in s.preparedSessions) &&
      !(key in s.preparingChatKeys) &&
      !(key in s.prepareChatErrors)
    ) {
      return s
    }
    const preparedSessions = { ...s.preparedSessions }
    const preparingChatKeys = { ...s.preparingChatKeys }
    const prepareChatErrors = { ...s.prepareChatErrors }
    delete preparedSessions[key]
    delete preparingChatKeys[key]
    delete prepareChatErrors[key]
    return { preparedSessions, preparingChatKeys, prepareChatErrors }
  })
}

/** Current mode from the native mode state, or the mode-category config option. */
function currentSessionModeId(session: AcpSession | undefined): string | undefined {
  if (!session) return undefined
  if (session.modes?.currentModeId) return session.modes.currentModeId
  const modeOption = session.configOptions.find((option) => option.category === 'mode')
  return typeof modeOption?.currentValue === 'string' ? modeOption.currentValue : undefined
}

const LAUNCH_TITLE_MAX_CHARS = 24
const LAUNCH_UNTITLED_TITLE = 'Untitled Chat'

/** First line of the launch prompt, readable and truncated to 24 characters. */
function deriveLaunchPlaceholderTitle(blocks: ContentBlock[]): string {
  const raw = blocks
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join(' ')
    .trim()
  if (!raw) return LAUNCH_UNTITLED_TITLE
  const readable = sanitizeDisplayText(
    replaceToolTokensWithLabels(replaceSelectionContextsWithMarkers(raw))
  )
  const firstLine = readable
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!firstLine) return LAUNCH_UNTITLED_TITLE
  const characters = Array.from(firstLine)
  return characters.length > LAUNCH_TITLE_MAX_CHARS
    ? `${characters.slice(0, LAUNCH_TITLE_MAX_CHARS).join('')}…`
    : firstLine
}

/** Replace the optimistic index row in place without duplicating or reordering. */
function replaceLaunchPlaceholderInIndex(
  index: SessionIndexEntry[],
  placeholderId: SessionId,
  sessionId: SessionId,
  entry: SessionIndexEntry
): SessionIndexEntry[] {
  if (placeholderId === sessionId) return index
  const placeholderAt = index.findIndex((item) => item.id === placeholderId)
  if (placeholderAt < 0) {
    if (index.some((item) => item.id === sessionId)) {
      return index.map((item) => (item.id === sessionId ? entry : item))
    }
    return [entry, ...index]
  }
  const next: SessionIndexEntry[] = []
  let inserted = false
  for (const item of index) {
    if (item.id === placeholderId) {
      if (!inserted) {
        next.push({ ...entry, id: sessionId })
        inserted = true
      }
      continue
    }
    if (item.id === sessionId) continue
    next.push(item)
  }
  return next
}

function remarkEphemeralAndNotify(
  sessionId: SessionId,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void
): void {
  ephemeralSessionIds.add(sessionId)
  set((s) => {
    const session = s.sessions[sessionId]
    return session ? { sessions: { ...s.sessions, [sessionId]: { ...session } } } : {}
  })
}

/**
 * Promote an ephemeral pooled session to a real (persisted) chat now that it is
 * actually consumed by `startChat`. Persisting here (not at prepare time) is
 * what keeps an unconsumed warm session from leaving an orphan "Untitled Chat"
 * on disk. Also clears the warm-slot lookup and refills one warm session for the
 * pool's target agent (default MCP only), so the next chat is instant too.
 *
 * Refill is gated by `selectedAgentConfigId` so callers that don't opt into the
 * warm pool (and the GH-288 reuse assertion of a single `acp_new_session` invoke)
 * never fire an extra session/new.
 */
function promotePreparedSession(
  key: string,
  sessionId: SessionId,
  projectId: string,
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void,
  opts?: {
    onFailure?: 'remark' | 'silent'
    botHomeTxn?: string
    /** A launch placeholder already holds the optimistic row: publish the real
     * row only through the placeholder replacement, never before it. */
    deferIndexPublish?: boolean
  }
): Promise<void> {
  // Promoted: no longer an un-promoted pooled session — remove from the
  // ephemeral set so a later disconnect/close persists (not drops) it.
  ephemeralSessionIds.delete(sessionId)
  // Story 8: the session was created backend-ephemeral + promotable — fire
  // the backend promote (registers persistence metadata + clears the
  // ephemeral mark) and track it so `applyPendingLauncherOptions` and
  // `runPromptTurn` can await catalog registration before touching it.
  const promoteAgentId = get().sessions[sessionId]?.agentId
  let promotion = promoteAgentId ? inFlightPromotions.get(sessionId) : undefined
  if (promoteAgentId && !promotion) {
    const onFailure = opts?.onFailure ?? 'remark'
    promotion = acpApi
      .promoteSession(
        promoteAgentId,
        sessionId,
        opts?.botHomeTxn ? { botHomeTxn: opts.botHomeTxn } : undefined
      )
      .then(() => {
        promotionFailures.delete(sessionId)
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        promotionFailures.set(sessionId, message)
        console.warn('[acp] warm-pool session promotion failed', err)
        if (onFailure === 'remark') {
          // Visible, not just logged: the chat works but its history will not
          // survive a reload, and the user deserves to know.
          toast.error('Chat history will not be saved for this session', {
            description: message
          })
          // Keep renderer behavior consistent with the backend reality: the
          // session is STILL backend-ephemeral, so close/disconnect must drop
          // (never persist) it — same as an un-promoted pooled session.
          remarkEphemeralAndNotify(sessionId, set)
        } else {
          void logFrontendError({
            level: 'warn',
            source: 'acp.promotePreparedSession',
            message: `Promoting prepared session ${sessionId} failed: ${message}`
          })
        }
      })
      .finally(() => {
        inFlightPromotions.delete(sessionId)
      })
    inFlightPromotions.set(sessionId, promotion)
  }
  // Prepared keys exclude projectId. Stamp the consuming project when it is
  // the seed's project. A different project must not claim this session:
  // the agent process was spawned for the seed project's Claude Account.
  set((s) => {
    const session = s.sessions[sessionId]
    if (!session) return {}
    // Claiming a prepared session is a user-facing chat — the applied
    // update is now live in that chat, so Restart can clear.
    const [kConfig] = key.split('\0')
    return {
      sessions: { ...s.sessions, [sessionId]: { ...session, projectId } },
      pendingRestartVersions: pendingRestartVersionsAfterSpawn(s, kConfig)
    }
  })
  if (!opts?.deferIndexPublish) {
    persistSession(get(), sessionId, (entries) => set(() => ({ sessionIndex: entries })))
  }
  cancelPreparedChatEntry(key, set)
  const state = get()
  // `key` is a prepareChatKey (`configId\0cwd\0mcpKey`) — not a reuse key.
  const [kConfig, kCwd, kMcp] = key.split('\0')
  if (
    kConfig === state.selectedAgentConfigId &&
    // S2-TS policy: agents with `isolateNewSessions` reset every session's
    // model in their process, so a pooled reseed would clobber the active
    // chat — skip the warm-pool reseed for them (Factory Droid).
    agentPolicyForConfigId(kConfig).auth.isolateNewSessions !== true &&
    !kMcp
  ) {
    void state.prepareChat(kConfig, kCwd, undefined, projectId, { silent: true })
  }
  return promotion ?? Promise.resolve()
}

/**
 * A prepared session's promotion failed before the host catalog registered
 * it. Tear down every trace (host session, local index row, state, owning
 * process) so Retry starts clean instead of inheriting a zombie `ses_*` chat
 * with a half-written launch.
 */
async function rollbackFailedPromotion(
  sessionId: SessionId,
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void
): Promise<void> {
  promotionFailures.delete(sessionId)
  const session = get().sessions[sessionId]
  const agentId = session?.agentId
  void logFrontendError({
    level: 'warn',
    source: 'acp.rollbackFailedPromotion',
    message: `Rolling back prepared session ${sessionId} after its promotion failed`
  })
  set((s) => ({
    ...(s.activeSessionId === sessionId ? { activeSessionId: null } : {}),
    sessionIndex: s.sessionIndex.filter((entry) => entry.id !== sessionId),
    preparedSessions: dropPreparedSlots(s.preparedSessions, (sid) => sid === sessionId)
  }))
  if (agentId) {
    try {
      await acpApi.disposeEphemeralSession(agentId, sessionId)
    } catch (error) {
      try {
        await acpApi.closeSession(agentId, sessionId)
      } catch (closeError) {
        void logFrontendError({
          level: 'warn',
          source: 'acp.rollbackFailedPromotion',
          message: `Could not close failed prepared session ${sessionId}: ${
            closeError instanceof Error ? closeError.message : String(closeError)
          } (dispose error: ${error instanceof Error ? error.message : String(error)})`
        })
      }
    }
  }
  try {
    await get().deleteHistorySession(sessionId)
  } finally {
    ephemeralSessionIds.delete(sessionId)
    forgetRegistryMcpServers(sessionId)
    set((s) => (s.sessions[sessionId] ? dropEphemeralSessionState(s, sessionId) : s))
  }
  if (agentId) {
    await reclaimAgentIfUnused(get, set, agentId, {
      reason: 'prepared session promotion failed',
      dropPreparedWarm: true
    })
  }
}

/**
 * A prepared session can be claimed only when it was seeded for this project.
 * A session with no project was spawned on the default Claude Account.
 */
function preparedSessionFitsProject(
  get: () => AcpState,
  sessionId: SessionId,
  projectId: string
): boolean {
  return get().sessions[sessionId]?.projectId === projectId
}

/**
 * Whether the warm session's agent runs the launch a new chat would get now.
 * After a Project's Claude account changes, a warm session spawned before is
 * on the old account and must not become the next chat. The same holds once
 * the user's MCP list changes after the warm session took it.
 */
function preparedLaunchIsCurrent(
  state: AcpState,
  key: string,
  sessionId: SessionId,
  expectation?: PreparedExpectation
): boolean {
  const session = state.sessions[sessionId]
  if (!session) return false
  // `key` is a prepareChatKey (`configId\0cwd\0mcpKey[::bot:slug]`).
  const [configId = '', cwd = ''] = key.split('\0')
  const launchConfigId = preparedLaunchConfigId(state, key, configId)
  const meta = preparedLaunchMeta.get(key)
  const accountKey =
    normalizedAccountKey(expectation?.accountKey, expectation?.initialRoute) ??
    normalizedAccountKey(meta?.accountKey, meta?.initialRoute)
  return (
    runsCurrentLaunch(
      state,
      session.agentId,
      launchConfigId,
      cwd,
      session.kind === 'quick' ? '' : session.projectId,
      accountKey
    ) && registryMcpServersAreCurrent(state, sessionId, session.agentId)
  )
}

function reconcilePreparedSlot(
  key: string,
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void,
  expectation?: PreparedExpectation
): SessionId | null {
  const sessionId = get().preparedSessions[key]
  if (!sessionId) return null
  const state = get()
  const live = isLivePreparedSession(state, sessionId)
  const identityMatches =
    !expectation || preparedSlotMatchesExpectation(state, key, sessionId, expectation)
  if (live && identityMatches && preparedLaunchIsCurrent(state, key, sessionId, expectation)) {
    return sessionId
  }
  const staleAgentId = state.sessions[sessionId]?.agentId
  void logFrontendError({
    level: 'info',
    source: 'acp.preparedSlot.stale',
    message:
      live && !identityMatches
        ? `Dropped warm session ${sessionId}: it does not match the requested launch identity (project, bot home, account, permission or route)`
        : live
          ? `Dropped warm session ${sessionId}: its agent ${staleAgentId} started with an outdated launch (env, Claude account or MCP servers)`
          : `Dropped stale prepared slot ${sessionId} (session ${state.sessions[sessionId]?.status ?? 'missing'})`
  })
  preparedLaunchMeta.delete(key)
  set((s) => ({
    preparedSessions: dropPreparedSlots(s.preparedSessions, (sid) => sid === sessionId)
  }))
  if (get().sessions[sessionId] && get().activeSessionId !== sessionId) {
    void reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
  }
  return null
}

/** Prepend the quick chat row once the user actually starts it. */
function prependQuickChatIndex(
  get: () => AcpState,
  set: (fn: (s: AcpState) => Partial<AcpState> | AcpState) => void,
  sessionId: SessionId,
  configId: string,
  agentId: AgentId,
  startedAt: number
): void {
  const session = get().sessions[sessionId]
  const now = Date.now()
  const title = session?.title ?? 'Untitled Chat'
  const cwd = session?.cwd ?? ''
  set((state) => ({
    activeSessionId: state.activeSessionId ?? sessionId,
    pendingRestartVersions: pendingRestartVersionsAfterSpawn(state, configId),
    sessionIndex: [
      {
        id: sessionId,
        agentId,
        agentConfigId: configId,
        title,
        cwd,
        projectId: '__unassigned__',
        createdAt: startedAt,
        lastActivityAt: now,
        messageCount: 0,
        status: 'active' as const,
        kind: 'quick' as const
      },
      ...state.sessionIndex.filter((entry) => entry.id !== sessionId)
    ]
  }))
}

type LaunchSliceState = Pick<
  AcpState,
  | 'preparedSessions'
  | 'preparingChatKeys'
  | 'prepareChatErrors'
  | 'cancelPreparedChat'
  | 'prepareChat'
  | 'startChat'
  | 'startQuickChat'
  | 'claimPreparedChat'
  | 'createLaunchPlaceholder'
  | 'discardLaunchPlaceholder'
  | 'seedLaunchUserMessage'
  | 'clearLaunchingSession'
  | 'applyPendingLauncherOptions'
  | 'finalizeChatLaunch'
>

export const createLaunchSlice: StateCreator<AcpState, [], [], LaunchSliceState> = (set, get) => ({
  /** Prepared `session/new` results keyed by {@link prepareChatKey}. */
  preparedSessions: {},
  preparingChatKeys: {},
  prepareChatErrors: {},

  cancelPreparedChat: (key) => {
    // A prepared session was created via `createSession` — a live backend
    // session that is backend-EPHEMERAL since story 8 (nothing persisted).
    // When the user abandons it (dialog closed / inputs changed) we must tear
    // it down, not just drop the lookup entry. The reap also reclaims the
    // owning process when no live work remains.
    const sessionId = get().preparedSessions[key]
    const session = sessionId ? get().sessions[sessionId] : undefined
    cancelPreparedChatEntry(key, set)
    const quick = session?.kind === 'quick'
    if (sessionId && quick) {
      // Deleting a quick chat stops the agent that owns it. Detach that warm
      // process before the async delete so the next quick prepare spawns fresh
      // instead of racing a process that is about to be stopped.
      const [configId = '', cwd = ''] = key.split('\0')
      get().detachAgentForNewCredentials(configId, cwd)
    }
    if (!sessionId) return
    // If the user already navigated to this session, don't reap it.
    if (get().activeSessionId === sessionId) return
    void reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
  },

  prepareChat: (configId, cwd, mcpServers, projectId, opts) => {
    const trimmedCwd = cwd.trim()
    if (!configId || trimmedCwd.length === 0) return
    const quick = opts?.quick === true
    const effectiveProjectId = quick ? '' : projectId
    const key = prepareChatKey(configId, trimmedCwd, mcpServers, opts?.botSlug)
    const meta: PreparedLaunchMeta = {
      projectId: effectiveProjectId,
      quick,
      ...(opts?.botSlug ? { botSlug: opts.botSlug } : {}),
      ...(opts?.botHome ? { botHome: true } : {}),
      ...(normalizedAccountKey(opts?.accountKey, opts?.initialRoute)
        ? {
            accountKey: normalizedAccountKey(opts?.accountKey, opts?.initialRoute) ?? undefined
          }
        : {}),
      ...(opts?.initialRoute ? { initialRoute: opts.initialRoute } : {}),
      ...(normalizedPermissionBias(opts?.botPermissionBias)
        ? { botPermissionBias: opts?.botPermissionBias }
        : {}),
      ...(opts?.oneShotQuery ? { oneShotQuery: true } : {})
    }
    const expectation: PreparedExpectation = meta
    if (opts?.botSlug) {
      // A bot's warm slot is per bot slug; a home draft and a normal chat must
      // not claim each other's prepared session (the host stamps `botHome` at
      // creation, so a mismatch has to be prepared again). Regression reference:
      // cancel the entry and reap the host session (never double-release).
      const existing = get().preparedSessions[key]
      if (existing && Boolean(get().sessions[existing]?.botHome) !== (opts?.botHome === true)) {
        cancelPreparedChatEntry(key, set)
        void reapOrphanPreparedSession(get, set, existing).catch(() => undefined)
      }
    }
    releaseSupersededScopedWarm(key, trimmedCwd, opts?.botSlug, quick, get, set)
    if (reconcilePreparedSlot(key, get, set, expectation)) return
    if (inFlightPrepared.has(key)) {
      const inFlightMeta = preparedLaunchMeta.get(key)
      if (
        !inFlightMeta ||
        !metaMatchesExpectation(inFlightMeta, expectation, true) ||
        inFlightMeta.projectId !== expectation.projectId ||
        inFlightMeta.quick !== expectation.quick
      ) {
        // A prepare still in flight for another identity must not be joined:
        // drop its in-flight identity so its landing session is reaped.
        void logFrontendError({
          level: 'info',
          source: 'acp-store.prepareChat',
          message: `Cancelled an in-flight prepare for ${configId} at ${trimmedCwd}: its launch identity no longer matches`
        })
        cancelPreparedChatEntry(key, set)
      } else {
        return
      }
    }
    // AD-5: a definite host rejection (missing binary / invalid config) is not
    // retried by background (`silent`) seeds — pool reseed, retarget, model
    // catalog. A user-initiated (non-silent) prepare, e.g. a Retry click, is a
    // new intent and tries again.
    if (opts?.silent && get().prepareChatErrors[key]?.definite) return
    set((s) => {
      const prepareChatErrors = { ...s.prepareChatErrors }
      delete prepareChatErrors[key]
      return {
        preparingChatKeys: { ...s.preparingChatKeys, [key]: true },
        prepareChatErrors
      }
    })

    // Register the promise before any await so cancel/reopen can replace it
    // atomically and stale tasks can detect they are no longer current.
    let settle!: (value: SessionId | null) => void
    const task = new Promise<SessionId | null>((resolve) => {
      settle = resolve
    })
    preparedLaunchMeta.set(key, meta)
    inFlightPrepared.set(key, task)
    let outdated = false
    let heldAgentId: AgentId | null = null
    let createdSessionId: SessionId | null = null
    // Interactive auth failures keep the live agent so the launcher can offer
    // its advertised sign-in methods; every other failed warm prepare releases
    // and stops an agent that has no remaining live work.
    let keepAgentForSignIn = false

    void (async (): Promise<void> => {
      let effectiveConfigId = configId
      try {
        if (opts?.botSlug) {
          effectiveConfigId = await resolveBotConfigId(get, set, configId, opts.botSlug)
          if (inFlightPrepared.get(key) !== task) {
            settle(null)
            return
          }
        }
        const routeAccountKey = normalizedAccountKey(opts?.accountKey, opts?.initialRoute)
        const agentId = await ensureLiveAgent(get, set, effectiveConfigId, trimmedCwd, {
          projectId: effectiveProjectId,
          holder: 'warm',
          ...(routeAccountKey ? { accountKey: routeAccountKey } : {})
        })
        heldAgentId = agentId
        if (inFlightPrepared.get(key) !== task) {
          if (agentId) {
            await reclaimAgentIfUnused(get, set, agentId, {
              reason: 'warm prepare superseded before session creation'
            })
          }
          settle(null)
          return
        }
        if (!agentId) {
          if (inFlightPrepared.get(key) === task) {
            const config = get().agentConfigs.find((c) => c.id === effectiveConfigId)
            // Classify the spawn failure so the launcher renders a category
            // label (consistent with the catch path); only toast when
            // user-initiated (pool seeds stay silent).
            const classified: PrepareChatError = {
              category: 'spawn',
              label: SETUP_ERROR_LABELS.spawn,
              detail: formatAcpSpawnError(
                new Error(`failed to spawn agent for config ${effectiveConfigId}`),
                config
              )
            }
            set((s) => ({
              prepareChatErrors: { ...s.prepareChatErrors, [key]: classified }
            }))
            if (!opts?.silent) toast.error(classified.detail)
          }
          settle(null)
          return
        }
        // Story 8: the warm session is backend-ephemeral (never persisted —
        // no per-boot junk "Untitled Chat") + promotable (plan tool injected;
        // `promote_session` on claim makes it durable before the first
        // prompt).
        const sessionId = await get().createSession(
          agentId,
          trimmedCwd,
          mcpServers,
          effectiveProjectId,
          quick
            ? { ephemeral: true, kind: 'quick' as const }
            : {
                ephemeral: true,
                backendEphemeral: true,
                promotable: !opts?.oneShotQuery,
                ...(opts?.oneShotQuery ? { oneShotQuery: true } : {}),
                ...(opts?.botSlug ? { botSlug: opts.botSlug } : {}),
                ...(opts?.botHome ? { botHome: true } : {}),
                ...(opts?.botHomeTxn ? { botHomeTxn: opts.botHomeTxn } : {}),
                ...(opts?.initialRoute
                  ? { initialRoute: opts.initialRoute }
                  : opts?.accountKey
                    ? { accountKey: opts.accountKey }
                    : {})
              }
        )
        createdSessionId = sessionId
        // A bot session can be routed to a host-managed process whose agent id
        // differs from the config id we asked with; liveness must follow the
        // agent the session actually landed on.
        const sessionAgentId = get().sessions[sessionId]?.agentId ?? agentId
        // Disconnect race: if the agent died mid-prepare, don't register a dead
        // session — drop it (createSession added it to `ephemeralSessionIds`) and
        // bail so the pool re-seeds lazily on the next chat (re-spawn + refill).
        if (get().agentStatus[sessionAgentId] !== 'connected') {
          forgetRegistryMcpServers(sessionId)
          // A durable quick draft must also be removed from host history.
          if (quick) {
            await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
            settle(null)
            return
          }
          if (ephemeralSessionIds.has(sessionId)) {
            ephemeralSessionIds.delete(sessionId)
            set((s) => {
              if (!s.sessions[sessionId]) return s
              const sessions = { ...s.sessions }
              delete sessions[sessionId]
              return { sessions }
            })
          }
          settle(null)
          return
        }
        // Task-identity guard: cancel deletes the map entry; a newer prepare
        // replaces it. Either way the stale task must not write results.
        if (inFlightPrepared.get(key) !== task) {
          await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
          settle(null)
          return
        }
        if (prepareChatKey(configId, trimmedCwd, mcpServers, opts?.botSlug) !== key) {
          await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
          settle(null)
          return
        }
        if (
          !runsCurrentLaunch(
            get(),
            sessionAgentId,
            effectiveConfigId,
            trimmedCwd,
            effectiveProjectId,
            routeAccountKey
          )
        ) {
          // The Project's Claude account changed while this warm session was
          // prepared: it sits on the old account. Prepare it again.
          void logFrontendError({
            level: 'info',
            source: 'acp-store.prepareChat',
            message: `Warm session ${sessionId} on agent ${agentId} started with an outdated launch; preparing it again`
          })
          await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
          outdated = true
          settle(null)
          return
        }
        // A quick draft is durable on the host from session/new: persist its
        // draft marker before publishing the prepared slot so a crash/restart
        // keeps it out of history until the first send claims it. A failed
        // write (or a same-key user draft we must not overwrite) must not leave
        // an unprotected persistent quick draft.
        if (quick) {
          const marked = await markQuickDraftSession(sessionId)
          if (!marked) {
            get().detachAgentForNewCredentials(configId, trimmedCwd)
            await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
            settle(null)
            return
          }
        }
        // Re-check ownership after the draft-marker await: a cancel or a newer
        // prepare may have replaced this task while it was suspended. A stale
        // task must never publish its session (or leave it unreaped).
        if (inFlightPrepared.get(key) !== task || preparedLaunchMeta.get(key) !== meta) {
          await reapOrphanPreparedSession(get, set, sessionId).catch(() => undefined)
          settle(null)
          return
        }
        const hostBinding = sessionBindingNow(sessionId)
        if (hostBinding) {
          meta.hostBinding = {
            accountId: hostBinding.accountId ?? null,
            agentId: hostBinding.agentId,
            modelId: hostBinding.modelId ?? null,
            thinkingLevel: hostBinding.thinkingLevel ?? null,
            poolId: hostBinding.poolId ?? null
          }
        }
        set((s) => ({
          preparedSessions: { ...s.preparedSessions, [key]: sessionId }
        }))
        // createSession already wrote the options cache when possible; refresh
        // from the live session in case events enriched modes/models.
        cacheOptionsFromSession(set, get, sessionId)
        settle(sessionId)
      } catch (err) {
        console.warn('[acp] prepareChat failed', configId, err)
        if (inFlightPrepared.get(key) === task) {
          const config = get().agentConfigs.find((c) => c.id === configId)
          // Classify from the RAW error (P4) so the launcher can render a
          // category-specific label/action; `detail` carries the friendly text.
          const classified = classifySetupError(err, config)
          keepAgentForSignIn =
            classified.category === 'multi-auth' || classified.category === 'auth'
          set((s) => ({
            prepareChatErrors: { ...s.prepareChatErrors, [key]: classified }
          }))
          // A spawn (missing binary) failure is the only one worth a toast; the
          // rest are surfaced inline on the model picker (auth needs Sign-in, a
          // multi-method agent has no useful retry, etc.). Pool seeds stay
          // silent so a failing agent doesn't spam on startup.
          if (classified.category === 'spawn' && !opts?.silent) toast.error(classified.detail)
        }
        settle(null)
      } finally {
        // Any session created by this prepare that never reached the published
        // pool slot is an orphan: reap it before a retry can spawn another set
        // of processes beside it.
        if (
          createdSessionId &&
          get().preparedSessions[key] !== createdSessionId &&
          get().sessions[createdSessionId]
        ) {
          await reapOrphanPreparedSession(get, set, createdSessionId).catch(() => undefined)
        }
        if (heldAgentId) releaseWarmAgent(heldAgentId)
        if (heldAgentId && !keepAgentForSignIn) {
          await reclaimAgentIfUnused(get, set, heldAgentId, {
            reason: 'warm prepare failed or was abandoned'
          })
        }
        // Only this task may clear preparing / in-flight state.
        if (inFlightPrepared.get(key) === task) {
          inFlightPrepared.delete(key)
          if (
            preparedLaunchMeta.get(key) === meta &&
            get().preparedSessions[key] !== createdSessionId
          ) {
            preparedLaunchMeta.delete(key)
          }
          set((s) => {
            const preparingChatKeys = { ...s.preparingChatKeys }
            delete preparingChatKeys[key]
            return { preparingChatKeys }
          })
          if (outdated)
            get().prepareChat(configId, trimmedCwd, mcpServers, effectiveProjectId, opts)
        } else if (preparedLaunchMeta.get(key) === meta) {
          // Cancelled/superseded task: drop only this task's own metadata (a
          // newer prepare owns the key's metadata now).
          preparedLaunchMeta.delete(key)
        }
      }
    })()
  },

  startChat: async (configId, cwd, mcpServers, projectId, opts) => {
    const trimmedCwd = cwd.trim()
    const config = findStoredAgentConfig(get().agentConfigs, configId)
    if (!config) throw new Error(`unknown agent config ${configId}`)
    const botSlug = opts?.botSlug
    const botHome = opts?.botHome === true
    const botHomeTxn = opts?.botHomeTxn
    const deferIndexPublish = opts?.deferIndexPublish === true
    const key = prepareChatKey(configId, trimmedCwd, mcpServers, botSlug)
    const accountKey = normalizedAccountKey(opts?.accountKey, opts?.initialRoute)
    const expectation: PreparedExpectation = {
      projectId,
      quick: false,
      ...(botSlug ? { botSlug } : {}),
      ...(botHome ? { botHome: true } : {}),
      ...(accountKey ? { accountKey } : {}),
      ...(opts?.initialRoute ? { initialRoute: opts.initialRoute } : {}),
      ...(normalizedPermissionBias(opts?.botPermissionBias)
        ? { botPermissionBias: opts?.botPermissionBias }
        : {})
    }
    // A routing-scoped launch (explicit account key / initial route decision)
    // may reuse a warm session only when the host-confirmed binding matches
    // the requested route AND the recorded launch identity agrees. Any other
    // prepared/in-flight slot is released (mapping + host session) instead of
    // being silently abandoned.
    while (true) {
      const prepared = reconcilePreparedSlot(key, get, set, expectation)
      if (prepared) {
        if (!preparedSessionFitsProject(get, prepared, projectId)) {
          void logFrontendError({
            level: 'info',
            source: 'acp-store.startChat',
            message: `Prepared session ${prepared} for ${configId} at ${trimmedCwd} belongs to another project; releasing it and starting a separate agent`
          })
          cancelPreparedChatEntry(key, set)
          void reapOrphanPreparedSession(get, set, prepared).catch(() => undefined)
          break
        }
        // Regression reference (botHome mismatch): cancel the entry and reap
        // the host session once — never double-release.
        if (Boolean(get().sessions[prepared]?.botHome) !== botHome) {
          void logFrontendError({
            level: 'info',
            source: 'acp-store.startChat',
            message: `Prepared session ${prepared} for ${configId} at ${trimmedCwd} was prepared for a different bot home state; starting a separate session`
          })
          cancelPreparedChatEntry(key, set)
          void reapOrphanPreparedSession(get, set, prepared).catch(() => undefined)
          break
        }
        void promotePreparedSession(key, prepared, projectId, get, set, {
          onFailure: 'silent',
          botHomeTxn,
          deferIndexPublish
        })
        return prepared
      }
      const inFlight = inFlightPrepared.get(key)
      if (!inFlight) break
      const inFlightMeta = preparedLaunchMeta.get(key)
      if (
        !inFlightMeta ||
        !metaMatchesExpectation(inFlightMeta, expectation, true) ||
        inFlightMeta.projectId !== expectation.projectId ||
        inFlightMeta.quick !== expectation.quick
      ) {
        // Only an in-flight prepare for another launch identity exists: cancel
        // its in-flight state so the session it creates is reaped when it
        // lands, then start fresh.
        void logFrontendError({
          level: 'info',
          source: 'acp-store.startChat',
          message: `Cancelled the in-flight prepare for ${configId} at ${trimmedCwd}: it belongs to another launch identity`
        })
        cancelPreparedChatEntry(key, set)
        break
      }
      await inFlight
    }
    // A bot's flags reach the process here: the base config plus the bot's
    // flags becomes a derived config for this bot alone. With no flags the
    // configured agent is used exactly as before.
    let effectiveConfigId = configId
    if (botSlug) {
      effectiveConfigId = await resolveBotConfigId(get, set, configId, botSlug)
    }
    const agentId = await ensureLiveAgent(get, set, effectiveConfigId, trimmedCwd, {
      projectId,
      holder: 'chat',
      ...(opts?.accountKey ? { accountKey: opts.accountKey } : {})
    })
    if (!agentId) throw new Error(`failed to spawn agent for config ${configId}`)
    const createOpts =
      opts?.initialRoute && 'accountKey' in opts ? { ...opts, accountKey: undefined } : opts
    const sessionId = await get().createSession(
      agentId,
      trimmedCwd,
      mcpServers,
      projectId,
      createOpts
    )
    return sessionId
  },

  startQuickChat: async (configId) => {
    const config = findStoredAgentConfig(get().agentConfigs, configId)
    if (!config) throw new Error(`unknown agent config ${configId}`)
    const key = prepareChatKey(configId, QUICK_CHAT_AGENT_CWD, undefined)
    const expectation: PreparedExpectation = { projectId: '', quick: true }
    let preparedId: SessionId | null = null
    // Claim the launcher's prepared quick draft (a real host quick session
    // whose model list was fetched before Send) instead of creating another.
    for (;;) {
      const prepared = reconcilePreparedSlot(key, get, set, expectation)
      if (prepared) {
        preparedId = prepared
        break
      }
      const inFlight = inFlightPrepared.get(key)
      if (!inFlight) break
      await inFlight
    }
    if (preparedId) {
      const session = get().sessions[preparedId]
      const agentId = session?.agentId ?? ''
      // Claiming turns the draft into a real chat: clear the durable draft
      // marker before the chat is exposed/sent so a restart keeps sent history
      // visible (sent rows are never hidden even if this marker clear fails).
      if (session?.kind === 'quick') {
        const cleared = await clearQuickDraftSession(preparedId)
        if (!cleared) {
          void logFrontendError({
            level: 'warn',
            source: 'acp-store.startQuickChat',
            message: `Could not clear the quick draft marker for ${preparedId}; sent history stays visible`
          })
        }
      }
      ephemeralSessionIds.delete(preparedId)
      cancelPreparedChatEntry(key, set)
      prependQuickChatIndex(
        get,
        set,
        preparedId,
        configId,
        agentId,
        session?.createdAt ?? Date.now()
      )
      void logFrontendError({
        level: 'info',
        source: 'acp-store.startQuickChat',
        message: `Started quick chat ${preparedId} with ${configId} from its prepared draft`
      })
      return preparedId
    }
    // The spawn key is not a project path, so no project env (and no
    // per-project CODEX_HOME) is applied. The session cwd comes from the host.
    const agentId = await ensureLiveAgent(get, set, configId, QUICK_CHAT_AGENT_CWD, {
      holder: 'chat'
    })
    if (!agentId) throw new Error(`failed to spawn agent for config ${configId}`)
    const sessionId = await get().createSession(agentId, '', undefined, '', { kind: 'quick' })
    const cwd = get().sessions[sessionId]?.cwd ?? ''
    const actualAgentId = get().sessions[sessionId]?.agentId ?? agentId
    const now = Date.now()
    set((state) => ({
      sessionIndex: [
        {
          id: sessionId,
          agentId: actualAgentId,
          agentConfigId: configId,
          title: state.sessions[sessionId]?.title ?? 'Untitled Chat',
          cwd,
          projectId: '__unassigned__',
          createdAt: now,
          lastActivityAt: now,
          messageCount: 0,
          status: 'active' as const,
          kind: 'quick' as const
        },
        ...state.sessionIndex.filter((entry) => entry.id !== sessionId)
      ]
    }))
    void logFrontendError({
      level: 'info',
      source: 'acp-store.startQuickChat',
      message: `Started quick chat ${sessionId} with ${configId}`
    })
    return sessionId
  },

  claimPreparedChat: (key, projectId) => {
    const botSlug = botSlugFromPreparedKey(key)
    const expectation: PreparedExpectation = {
      projectId,
      quick: false,
      ...(botSlug ? { botSlug } : {})
    }
    // Wrong project / bot / route identity releases the old slot rather than
    // leaving an unclaimed host session behind.
    const sessionId = reconcilePreparedSlot(key, get, set, expectation)
    if (!sessionId || !preparedSessionFitsProject(get, sessionId, projectId)) return null
    promotePreparedSession(key, sessionId, projectId, get, set)
    return sessionId
  },

  createLaunchPlaceholder: ({
    configId,
    cwd,
    projectId,
    models,
    modes,
    configOptions,
    initialUserBlocks,
    worktreePath,
    worktreeBranch,
    worktreeProgressId,
    kind,
    botSlug,
    botHome,
    botHomeTxn,
    botThoughtLevel,
    botPermissionBias
  }) => {
    const sessionId = newId('launch')
    const blocks = initialUserBlocks ?? []
    const openTurnId = blocks.length > 0 ? newId('turn') : null
    const now = Date.now()
    const userMessage: ChatMessage | null =
      blocks.length > 0
        ? {
            id: newId('msg'),
            role: 'user',
            blocks,
            streaming: false,
            timestamp: now,
            seq: nextSeq(),
            sentHere: true
          }
        : null
    // Optimistic sidebar row: project and bot sidebars show the chat at once,
    // before `spawnAgent + initialize + createSession` finishes on the host.
    const indexEntry: SessionIndexEntry = {
      id: sessionId,
      agentId: '',
      agentConfigId: configId,
      title: deriveLaunchPlaceholderTitle(blocks),
      cwd,
      projectId,
      createdAt: now,
      lastActivityAt: now,
      messageCount: userMessage ? 1 : 0,
      status: 'initializing',
      discovered: false,
      botSessionKind: 'chat',
      ...(worktreePath ? { worktreePath } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      ...(kind === 'quick' ? { kind: 'quick' as const } : {}),
      ...(botSlug ? { botSlug } : {}),
      ...(botHome ? { botHome: true } : {}),
      ...(botHomeTxn ? { botHomeTxn } : {})
    }
    set((s) => ({
      sessions: {
        ...s.sessions,
        [sessionId]: {
          id: sessionId,
          agentId: '',
          cwd,
          projectId,
          status: 'initializing',
          title: null,
          activeTurn: Boolean(userMessage),
          openTurnId,
          modes: modes ?? null,
          models: models ?? null,
          configOptions: configOptions ?? [],
          lastError: null,
          createdAt: now,
          replaying: null,
          worktreePath,
          worktreeBranch,
          worktreeProgressId,
          launchConfigId: configId,
          ...(kind === 'quick' ? { kind: 'quick' as const } : {}),
          ...(botSlug ? { botSlug } : {}),
          ...(botHome ? { botHome: true } : {}),
          ...(botHomeTxn ? { botHomeTxn } : {}),
          ...(botThoughtLevel ? { launchBotThoughtLevel: botThoughtLevel } : {}),
          ...(botPermissionBias ? { launchBotPermissionBias: botPermissionBias } : {})
        }
      },
      messages: {
        ...s.messages,
        [sessionId]: userMessage ? [userMessage] : (s.messages[sessionId] ?? [])
      },
      launchingSessionIds: { ...s.launchingSessionIds, [sessionId]: true },
      sessionIndex: [indexEntry, ...s.sessionIndex.filter((entry) => entry.id !== sessionId)]
    }))
    return sessionId
  },

  discardLaunchPlaceholder: (sessionId) => {
    set((s) => {
      const hasIndexEntry = s.sessionIndex.some((entry) => entry.id === sessionId)
      if (!s.launchingSessionIds[sessionId] && !s.sessions[sessionId] && !hasIndexEntry) return s
      const sessions = { ...s.sessions }
      const messages = { ...s.messages }
      const launchingSessionIds = { ...s.launchingSessionIds }
      delete sessions[sessionId]
      delete messages[sessionId]
      delete launchingSessionIds[sessionId]
      return {
        sessions,
        messages,
        launchingSessionIds,
        promptQueues: dropPromptQueueForSession(s.promptQueues, sessionId),
        sessionIndex: hasIndexEntry
          ? s.sessionIndex.filter((entry) => entry.id !== sessionId)
          : s.sessionIndex,
        activeSessionId: s.activeSessionId === sessionId ? null : s.activeSessionId
      }
    })
  },

  seedLaunchUserMessage: (sessionId, blocks) => {
    if (blocks.length === 0) return
    set((s) => {
      const current = s.sessions[sessionId]
      if (!current || current.status === 'closed') return s
      if ((s.messages[sessionId] ?? []).some((m) => m.role === 'user' && !m.subagentUpdate)) {
        return {
          launchingSessionIds: { ...s.launchingSessionIds, [sessionId]: true },
          sessions: {
            ...s.sessions,
            [sessionId]: {
              ...current,
              activeTurn: true,
              openTurnId: current.openTurnId ?? newId('turn'),
              ...plainLastError(null)
            }
          }
        }
      }
      const userMessage: ChatMessage = {
        id: newId('msg'),
        role: 'user',
        blocks,
        streaming: false,
        timestamp: Date.now(),
        seq: nextSeq(),
        sentHere: true
      }
      return {
        messages: {
          ...s.messages,
          [sessionId]: [...(s.messages[sessionId] ?? []), userMessage]
        },
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...current,
            activeTurn: true,
            openTurnId: newId('turn'),
            ...plainLastError(null)
          }
        },
        launchingSessionIds: { ...s.launchingSessionIds, [sessionId]: true }
      }
    })
  },

  clearLaunchingSession: (sessionId) => {
    set((s) => {
      if (!s.launchingSessionIds[sessionId]) return s
      const launchingSessionIds = { ...s.launchingSessionIds }
      delete launchingSessionIds[sessionId]
      return { launchingSessionIds }
    })
  },

  applyPendingLauncherOptions: async (sessionId, pending, opts) => {
    if (!pending) return
    const restore = opts?.restore === true
    // A restore is not a pick: it leaves the saved record alone.
    const setOpts = restore ? { persist: false } : undefined
    // Re-read the session per step: earlier applies (and concurrent events)
    // may have changed the advertised options, and the session may have closed.
    const live = (): AcpSession | undefined => get().sessions[sessionId]
    if (!live() || live()?.status === 'closed') return
    // A claimed warm session becomes durable (and enters the host catalog)
    // only when its promote settles. Never push model/options while that
    // registration is still in flight: the host/agent can reject them as an
    // unknown session and strand a zombie chat.
    const pendingPromotion = inFlightPromotions.get(sessionId)
    if (pendingPromotion) await pendingPromotion
    const promotionFailure = promotionFailures.get(sessionId)
    if (promotionFailure) {
      await rollbackFailedPromotion(sessionId, get, set)
      throw new Error(`failed to promote prepared session ${sessionId}: ${promotionFailure}`)
    }
    if (pendingPromotion && (!live() || live()?.status === 'closed')) return
    // Per-option failure isolation: a rejected option logs a warn and the
    // remaining options still apply — one bad pick must never abort the rest
    // or fail the launch/switch that called this.
    const warnOptionFailure = (label: string, err: unknown): void => {
      void logFrontendError({
        level: 'warn',
        source: 'acp.applyPendingLauncherOptions',
        message: `Skipping option '${label}' on session ${sessionId} after apply failure: ${err instanceof Error ? err.message : String(err)}`
      })
    }
    const warnNotAdvertised = (label: string, what: 'option' | 'value' | 'model'): void => {
      void logFrontendError({
        level: 'warn',
        source: 'acp.applyPendingLauncherOptions',
        message: `Skipped option '${label}' on session ${sessionId}: the ${what} is not advertised by this session`
      })
    }
    const modeFailure = (modeId: string, err: unknown): never => {
      const detail = err instanceof Error ? err.message : String(err)
      const hostTier = hostPermissionTierFromModeId(modeId)
      if (
        modeId === HOST_FULL_ACCESS_MODE_ID ||
        hostTier === 'full-access' ||
        modeId === 'full-access'
      ) {
        throw new Error(`Could not confirm full access on session ${sessionId}: ${detail}`)
      }
      throw new Error(
        `Could not confirm permission mode "${modeId}" on session ${sessionId}: ${detail}`
      )
    }
    const tierFailure = (tier: string, err: unknown): never => {
      const detail = err instanceof Error ? err.message : String(err)
      if (tier === 'full-access') {
        throw new Error(`Could not confirm full access on session ${sessionId}: ${detail}`)
      }
      throw new Error(`Could not confirm permission "${tier}" on session ${sessionId}: ${detail}`)
    }
    let explicitModeId = pending.modeId
    let permissionTier = pending.permissionTier
    const legacyHostTier = hostPermissionTierFromModeId(explicitModeId)
    if (legacyHostTier) {
      permissionTier = permissionTier ?? legacyHostTier
      explicitModeId = undefined
    }
    if (explicitModeId) {
      const session = live()
      // Skip the wire call when the session already shows this mode.
      if (
        session &&
        session.status !== 'closed' &&
        currentSessionModeId(session) !== explicitModeId
      ) {
        try {
          await get().setMode(sessionId, explicitModeId)
        } catch (err) {
          throw modeFailure(explicitModeId, err)
        }
      }
    }
    if (permissionTier) {
      const session = live()
      if (session && session.status !== 'closed') {
        const currentTier = sessionPermissionTier(session)
        const blocked = Boolean(
          session.permission && (!session.permission.confirmed || session.permission.blockedReason)
        )
        if (currentTier !== permissionTier || blocked) {
          const desiredModeId =
            rawModeIdForTier(session.modes?.availableModes ?? [], permissionTier) ??
            hostPermissionModeId(permissionTier)
          try {
            await get().setMode(sessionId, desiredModeId)
          } catch (err) {
            throw tierFailure(permissionTier, err)
          }
          const after = live()
          if (after && after.status !== 'closed') {
            const actualTier = sessionPermissionTier(after)
            const afterBlocked = Boolean(
              after.permission && (!after.permission.confirmed || after.permission.blockedReason)
            )
            if (actualTier !== permissionTier || afterBlocked) {
              throw tierFailure(
                permissionTier,
                new Error(
                  after.permission?.blockedReason ??
                    `the session reports "${actualTier}" instead of "${permissionTier}"`
                )
              )
            }
          }
        }
      }
    }
    const sessionAfterMode = live()
    const modelConfigOption = sessionAfterMode?.configOptions.find(
      (o) => o.category === 'model' || o.id === 'model'
    )
    let modelConfigIdHandled: string | null = null
    let resolvedTargetModel: string | null = null
    // Scoped values (effort, Fast) belong to the requested model: none of them
    // apply when the session falls back to its default model.
    let modelMissed = false
    if (pending.modelId) {
      const sessionConfigId = sessionAfterMode
        ? configIdForAgentId(get(), sessionAfterMode.agentId)
        : null
      const cachedEntry = sessionConfigId ? get().agentOptionsCache[sessionConfigId] : undefined
      const advertisedIds = advertisedModelIds({
        models: sessionAfterMode?.models,
        configOptions: sessionAfterMode?.configOptions
      })
      const cachedIds = advertisedModelIds({
        models: cachedEntry?.models,
        configOptions: cachedEntry?.configOptions
      })
      let targetModelId = matchModelId([...advertisedIds, ...cachedIds], pending.modelId)
      if (!targetModelId && sessionConfigId) {
        // The live session can lag behind the saved agent model catalog (for
        // example a fresh bot process that only reports its default option
        // list). Resolve the normalized catalog id before giving up.
        const persisted = await readModelCatalog(sessionConfigId).catch(() => null)
        if (persisted) {
          targetModelId = matchModelId(
            [
              ...advertisedIds,
              ...cachedIds,
              ...(persisted.models?.availableModels.map((model) => model.modelId) ?? []),
              ...(persisted.modelOption?.options.map((option) => option.value) ?? [])
            ],
            pending.modelId
          )
        }
      }
      resolvedTargetModel = targetModelId ?? pending.modelId
      // Already-current fast path, keyed on the DISPLAYED model
      // (`resolveModelOption` precedence: the model config option when one is
      // advertised, else the native models state). A prefixed/unprefixed
      // suffix match counts as the same model.
      const displayedModel =
        typeof modelConfigOption?.currentValue === 'string'
          ? modelConfigOption.currentValue
          : sessionAfterMode?.models?.currentModelId
      let applied =
        displayedModel != null &&
        (displayedModel === resolvedTargetModel ||
          matchModelId([displayedModel], resolvedTargetModel) === displayedModel)
      if (applied && modelConfigOption) modelConfigIdHandled = modelConfigOption.id
      if (!applied && sessionAfterMode && sessionAfterMode.status !== 'closed') {
        if (usesNativeModelRoute(sessionAfterMode, modelConfigOption)) {
          try {
            const before = sessionAfterMode.configOptions
            await get().setModel(sessionId, resolvedTargetModel, setOpts)
            applied = true
            // `models` can be a projection of the same config option. When so,
            // applying the model above already handled this launcher value.
            modelConfigIdHandled = modelConfigOption?.id ?? null
            const valuesFollow = Object.keys(pending.configValues).some(
              (id) => id !== modelConfigIdHandled
            )
            if (valuesFollow) await waitForReadvertisedOptions(get, sessionId, before)
          } catch {
            // native setModel rejected; fall through to a model config option
          }
        }
        if (!applied && modelConfigOption) {
          try {
            await get().setConfigOption(
              sessionId,
              modelConfigOption.id,
              resolvedTargetModel,
              setOpts
            )
            applied = true
            modelConfigIdHandled = modelConfigOption.id
          } catch (err) {
            warnOptionFailure(modelConfigOption.id, err)
          }
        }
        if (!applied) {
          if (restore) return // the values belong to the model that did not apply
          modelMissed = true
          const description = modelConfigOption
            ? `The model "${pending.modelId}" is not offered by the agent's model option "${modelConfigOption.id}". Falling back to the agent's default model.`
            : sessionAfterMode.models
              ? `The model "${pending.modelId}" is not advertised by the agent. Falling back to the agent's default model.`
              : `The model "${pending.modelId}" is not advertised by the agent and the agent has no model config option. Falling back to the agent's default model.`
          toast.error('Selected model is not available in this session', { description })
        }
      }
    }
    for (const [configId, valueId] of Object.entries(pending.configValues)) {
      if (configId === modelConfigIdHandled) continue
      const session = live()
      if (!session || session.status === 'closed') return
      if (restore && pending.modelId) {
        const current = currentSessionModel(session)
        const wanted = resolvedTargetModel ?? pending.modelId
        if (!current || (current !== wanted && matchModelId([current], wanted) !== current)) return
      }
      const option = session.configOptions.find((o) => o.id === configId)
      // Skip ids the session doesn't advertise — stale/retired values in the
      // snapshot must not fire a doomed wire call on every launch.
      if (!option) {
        warnNotAdvertised(configId, 'option')
        continue
      }
      // A restore leaves an option the user set while it ran as the user set it.
      if (restore && userPickedDuringRestore(sessionId, configId)) continue
      if (modelMissed && isScopedOption(option)) {
        warnNotAdvertised(configId, 'model')
        continue
      }
      // Skip already-current values — picks that were flushed live to a warm
      // session earlier must not fire redundant wire calls on the claimed
      // session. Boolean options are stored as "true" / "false" and must go
      // out as booleans.
      const wireValue = wireConfigValue(option, valueId)
      if (
        option.type !== 'boolean' &&
        !flattenConfigOptionValues(option).some((entry) => entry.value === valueId)
      ) {
        warnNotAdvertised(configId, 'value')
        continue
      }
      if (wireValue == null || option.currentValue === wireValue) continue
      try {
        await get().setConfigOption(sessionId, configId, wireValue, setOpts)
      } catch (err) {
        warnOptionFailure(configId, err)
      }
    }
  },

  finalizeChatLaunch: async ({
    placeholderId,
    configId,
    cwd,
    projectId,
    mcpServers,
    pending,
    initialText,
    initialBlocks,
    adoptSession,
    worktreePath,
    worktreeBranch,
    botSlug,
    botHome,
    botHomeTxn,
    botPermissionBias,
    accountKey,
    initialRoute
  }) => {
    // Retained outside the try so a post-create failure (option application /
    // first-prompt send) still targets the real session after the merge has
    // already deleted the placeholder.
    let launchedSessionId: SessionId | null = null
    const blocks =
      initialBlocks && initialBlocks.length > 0
        ? initialBlocks
        : initialText && initialText.trim().length > 0
          ? ([{ type: 'text', text: initialText }] as ContentBlock[])
          : null
    try {
      const quick = get().sessions[placeholderId]?.kind === 'quick'
      // A quick chat's folder is host-derived. The client cwd is not sent.
      const sessionId = quick
        ? await get().startQuickChat(configId)
        : await get().startChat(configId, cwd, mcpServers, projectId, {
            worktreePath,
            worktreeBranch,
            ...(botSlug ? { botSlug } : {}),
            ...(botHome ? { botHome: true } : {}),
            ...(botHomeTxn ? { botHomeTxn } : {}),
            ...(accountKey ? { accountKey } : {}),
            ...(initialRoute ? { initialRoute } : {}),
            ...(botPermissionBias ? { botPermissionBias } : {}),
            // The placeholder row stays the sole index row until the atomic
            // merge below replaces it with the real session's row.
            deferIndexPublish: true
          })
      launchedSessionId = sessionId
      // Cancellation tombstone: the failed chat was deleted from history
      // while startChat was in flight — the user revoked the launch. Tear
      // down the just-created session instead of merging the deleted
      // placeholder's transcript into it and sending its prompt (which would
      // resurrect a ghost chat the user explicitly discarded).
      if (cancelledChatLaunches.delete(placeholderId)) {
        void logFrontendError({
          level: 'warn',
          source: 'acp.finalizeChatLaunch.cancelled',
          message: `Chat launch for ${placeholderId} cancelled by deletion; tearing down late session ${sessionId}`
        })
        set((s) => ({
          launchingSessionIds: dropRecordKey(s.launchingSessionIds, placeholderId)
        }))
        await get().closeSession(sessionId)
        await get().deleteHistorySession(sessionId)
        throw new ChatLaunchCancelledError(placeholderId)
      }

      // A claimed warm session enters the host catalog only when its promotion
      // settles. Wait for that before merging the chat / sending any options:
      // a failed promotion rolls the half-created session back cleanly and
      // leaves the placeholder as the single retryable error surface.
      const pendingPromotion = inFlightPromotions.get(sessionId)
      if (pendingPromotion) await pendingPromotion
      const promotionFailure = promotionFailures.get(sessionId)
      if (promotionFailure) {
        await rollbackFailedPromotion(sessionId, get, set)
        throw new Error(`failed to promote prepared session ${sessionId}: ${promotionFailure}`)
      }

      // Move optimistic UI onto the real session, then remap the tab before send
      // so the user stays on one chat (never a blank disconnected placeholder).
      const hadOptimisticUser = (get().messages[placeholderId] ?? []).some(
        (m) => m.role === 'user' && !m.subagentUpdate
      )
      if (sessionId !== placeholderId) {
        set((s) => {
          const placeholder = s.sessions[placeholderId]
          const real = s.sessions[sessionId]
          if (!real) return s
          const placeholderMessages = s.messages[placeholderId] ?? []
          const realMessages = s.messages[sessionId] ?? []
          const promptQueues = { ...s.promptQueues }
          const placeholderQueue = promptQueues[placeholderId] ?? []
          if (placeholderQueue.length > 0) {
            promptQueues[sessionId] = [...(promptQueues[sessionId] ?? []), ...placeholderQueue]
          }
          delete promptQueues[placeholderId]
          const messages = { ...s.messages }
          const sessions = { ...s.sessions }
          const launchingSessionIds = { ...s.launchingSessionIds }
          const wasLaunching = Boolean(launchingSessionIds[placeholderId])
          const mergedMessages = realMessages.length > 0 ? realMessages : placeholderMessages
          messages[sessionId] = mergedMessages
          const mergedReal: AcpSession = placeholder
            ? {
                ...real,
                activeTurn: placeholder.activeTurn || real.activeTurn,
                openTurnId: real.openTurnId ?? placeholder.openTurnId,
                title: real.title ?? placeholder.title,
                modes: real.modes ?? placeholder.modes,
                models: real.models ?? placeholder.models,
                configOptions:
                  real.configOptions.length > 0
                    ? real.configOptions
                    : (placeholder.configOptions ?? []),
                worktreePath: real.worktreePath ?? placeholder.worktreePath,
                worktreeBranch: real.worktreeBranch ?? placeholder.worktreeBranch,
                worktreeProgressId: real.worktreeProgressId ?? placeholder.worktreeProgressId,
                kind: real.kind ?? placeholder.kind,
                botHomeTxn: real.botHomeTxn ?? placeholder.botHomeTxn ?? botHomeTxn
              }
            : real
          sessions[sessionId] = mergedReal
          delete sessions[placeholderId]
          delete messages[placeholderId]
          delete launchingSessionIds[placeholderId]
          // The real session stays in launch mode through model/option
          // application so the chat can show its launch phases without a gap.
          if (wasLaunching) launchingSessionIds[sessionId] = true
          // Atomically swap the optimistic row for the real chat in place.
          const placeholderEntry = s.sessionIndex.find((entry) => entry.id === placeholderId)
          const existingRealEntry = s.sessionIndex.find((entry) => entry.id === sessionId)
          const baseEntry = existingRealEntry ?? placeholderEntry
          const lastSeq = mergedMessages.reduce(
            (max, message) => Math.max(max, typeof message.seq === 'number' ? message.seq : 0),
            baseEntry?.lastSeq ?? 0
          )
          const realEntry: SessionIndexEntry = {
            ...(baseEntry ?? { createdAt: mergedReal.createdAt }),
            id: sessionId,
            agentId: mergedReal.agentId || baseEntry?.agentId || '',
            ...((baseEntry?.agentConfigId ?? placeholderEntry?.agentConfigId)
              ? { agentConfigId: baseEntry?.agentConfigId ?? placeholderEntry?.agentConfigId }
              : {}),
            title:
              mergedReal.title ??
              placeholderEntry?.title ??
              existingRealEntry?.title ??
              'Untitled Chat',
            cwd: mergedReal.cwd || baseEntry?.cwd || '',
            projectId: mergedReal.projectId || baseEntry?.projectId || '',
            createdAt: baseEntry?.createdAt ?? mergedReal.createdAt,
            lastActivityAt: Date.now(),
            messageCount: mergedMessages.length,
            lastSeq,
            status: mergedReal.status,
            discovered:
              mergedReal.discovered ??
              baseEntry?.discovered ??
              placeholderEntry?.discovered ??
              false,
            ...((mergedReal.worktreePath ??
            baseEntry?.worktreePath ??
            placeholderEntry?.worktreePath)
              ? {
                  worktreePath:
                    mergedReal.worktreePath ??
                    baseEntry?.worktreePath ??
                    placeholderEntry?.worktreePath
                }
              : {}),
            ...((mergedReal.worktreeBranch ??
            baseEntry?.worktreeBranch ??
            placeholderEntry?.worktreeBranch)
              ? {
                  worktreeBranch:
                    mergedReal.worktreeBranch ??
                    baseEntry?.worktreeBranch ??
                    placeholderEntry?.worktreeBranch
                }
              : {}),
            ...((mergedReal.kind ?? baseEntry?.kind ?? placeholderEntry?.kind)
              ? { kind: (mergedReal.kind ?? baseEntry?.kind ?? placeholderEntry?.kind)! }
              : {}),
            ...(!quick && (mergedReal.botSlug ?? baseEntry?.botSlug ?? placeholderEntry?.botSlug)
              ? {
                  botSlug: mergedReal.botSlug ?? baseEntry?.botSlug ?? placeholderEntry?.botSlug
                }
              : {}),
            ...(!quick && (mergedReal.botHome ?? baseEntry?.botHome ?? placeholderEntry?.botHome)
              ? { botHome: true }
              : {}),
            ...(!quick &&
            (mergedReal.botHomeTxn ??
              baseEntry?.botHomeTxn ??
              placeholderEntry?.botHomeTxn ??
              botHomeTxn)
              ? {
                  botHomeTxn:
                    mergedReal.botHomeTxn ??
                    baseEntry?.botHomeTxn ??
                    placeholderEntry?.botHomeTxn ??
                    botHomeTxn
                }
              : {}),
            ...(!quick &&
            (mergedReal.botSessionKind ??
              baseEntry?.botSessionKind ??
              placeholderEntry?.botSessionKind)
              ? {
                  botSessionKind: (mergedReal.botSessionKind ??
                    baseEntry?.botSessionKind ??
                    placeholderEntry?.botSessionKind)!
                }
              : {})
          }
          return {
            sessions,
            messages,
            promptQueues,
            launchingSessionIds,
            activeSessionId: s.activeSessionId === placeholderId ? sessionId : s.activeSessionId,
            sessionIndex: replaceLaunchPlaceholderInIndex(
              s.sessionIndex,
              placeholderId,
              sessionId,
              realEntry
            )
          }
        })
        adoptSession?.(placeholderId, sessionId)
      }
      await get().applyPendingLauncherOptions(sessionId, pending)

      // The host re-resolves the route at create_session and commits the
      // authoritative target in `outcome.sessionBinding` (mirrored into the
      // bindings store). Verify the live session against THAT binding before
      // the first prompt; never against the pre-launch renderer hint.
      const hostBinding = sessionBindingNow(sessionId)
      if (initialRoute && !hostBinding) {
        throw new Error('The host did not commit a session binding for this routed launch')
      }
      if (hostBinding) {
        const targetModel = hostBinding.modelId?.trim() || null
        if (targetModel) {
          const routedSession = get().sessions[sessionId]
          const actualModel = currentSessionModel(routedSession)
          const applied =
            actualModel != null &&
            (actualModel === targetModel ||
              matchModelId([actualModel], targetModel) === actualModel)
          if (!applied) {
            throw new Error(
              `Routed model ${targetModel} was not applied (session reports ${actualModel ?? 'the agent default'})`
            )
          }
        }
        const targetThinking = hostBinding.thinkingLevel?.trim() || null
        if (targetThinking) {
          const routedSession = get().sessions[sessionId]
          const thoughtOption = routedSession?.configOptions.find(
            (option) => option.category === 'thought_level' || option.id === 'thought_level'
          )
          if (!thoughtOption || String(thoughtOption.currentValue ?? '') !== targetThinking) {
            throw new Error(
              `Routed thinking level ${targetThinking} was not applied (session reports ${String(thoughtOption?.currentValue ?? 'none')})`
            )
          }
        }
      }

      let botPick: Awaited<ReturnType<typeof applyBotPermissionMode>> = null
      if (botPermissionBias) {
        const liveSession = get().sessions[sessionId]
        try {
          botPick = await applyBotPermissionMode(
            (id, modeId) => get().setMode(id, modeId),
            sessionId,
            botPermissionBias,
            liveSession?.modes
          )
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          void logFrontendError({
            level: 'error',
            source: 'acp.finalizeChatLaunch.botPermissionBias',
            message: `Could not apply ${botPermissionBias} permission mode to ${sessionId}: ${detail}`
          })
          throw new Error(
            `Could not confirm the bot's permission (${botPermissionBias}) before sending the first message: ${detail}`
          )
        }
      }

      // Mandatory permission gate before the first message: align the launch
      // with the routed-model/thinking verification and background dispatch.
      // A rejected/timed-out permission apply or an unconfirmed process state
      // blocks the send instead of warning and continuing.
      assertLaunchPermissionConfirmed({
        session: get().sessions[sessionId],
        pending,
        botPick
      })

      // Options are applied: the launch phase ends and the pending turn takes
      // over the chat's bottom status until the agent starts responding.
      get().clearLaunchingSession(sessionId)

      if (blocks) {
        await runPromptTurn(
          set,
          get,
          sessionId,
          blocks,
          (session, turnId) => {
            const only = blocks.length === 1 ? blocks[0] : null
            if (only?.type === 'text' && typeof only.text === 'string') {
              return acpApi.sendPrompt(session.agentId, sessionId, only.text, turnId)
            }
            return acpApi.sendPromptBlocks(session.agentId, sessionId, blocks, turnId)
          },
          undefined,
          { skipUserAppend: hadOptimisticUser, leadsQueue: true }
        )
      }
      flushNextQueuedPrompt(set, sessionId)
      return sessionId
    } catch (err) {
      // Cancellation bypasses failure stamping entirely: the user deleted the
      // chat mid-launch, so there is nothing to re-mark 'error'.
      if (err instanceof ChatLaunchCancelledError) throw err
      // Deleted mid-launch AND the create itself failed: skip resurrecting the
      // discarded chat as a failed index entry — report cancellation instead.
      if (cancelledChatLaunches.delete(placeholderId)) {
        set((s) => ({
          launchingSessionIds: dropRecordKey(s.launchingSessionIds, placeholderId)
        }))
        throw new ChatLaunchCancelledError(placeholderId)
      }
      // Create-phase failure (placeholder still alive): record the launch
      // config so Retry (`retryFailedLaunch`) can re-run prepare without the
      // launcher, and project the failed launch into the local session index
      // so the sidebar lists it (with a "Failed" badge) instead of "No chats
      // yet" while the dead tab is open. In-memory only — a failed create has
      // no host session, so there is nothing to persist durably (history stays
      // host-owned).
      //
      // Prompt-phase failure (startChat succeeded; the merge already replaced
      // the placeholder with the real host session): keep the pre-existing raw
      // lastError stamping and skip the launchConfigId + index projection —
      // the real session already has its index entry from createSession, and
      // its retry stays on the retryCrashedSession reopen path so no orphan
      // host session is created. It also keeps the code and data: runPromptTurn
      // clears them at turn start, so any present belong to this prompt's
      // agent_error.
      const placeholderAlive = Boolean(get().sessions[placeholderId])
      // Actionable banner text: the additive `agent_auth_required` wire code /
      // `ACP_AUTH_REQUIRED` prefix classifies as auth (sign-in guidance); any
      // other failure keeps the generic setup classification (config-aware, so
      // ENOENT spawn failures produce command-specific guidance). Old servers
      // that send neither fall through to the same generic path as before.
      const classified = classifySetupError(
        err,
        get().agentConfigs.find((c) => c.id === configId)
      )
      // Target the placeholder while it still exists; after the merge it is
      // gone, so target the retained launched session instead. Never fall back
      // to activeSessionId — the user may have focused another chat mid-launch
      // and stamping it would mislabel an unrelated session. When neither id
      // is available (e.g. the user closed the tab before startChat settled),
      // skip the mutation entirely and only drop the launching flag.
      const failedId = placeholderAlive ? placeholderId : launchedSessionId
      set((s) => {
        const launchingSessionIds = dropRecordKey(s.launchingSessionIds, placeholderId)
        if (!failedId) return { launchingSessionIds }
        const target = s.sessions[failedId]
        if (!target) return { launchingSessionIds }
        return {
          sessions: {
            ...s.sessions,
            [failedId]: {
              ...target,
              status: 'error',
              activeTurn: false,
              openTurnId: null,
              ...(placeholderAlive
                ? {
                    ...plainLastError(`${classified.label}: ${classified.detail}`),
                    launchConfigId: configId,
                    pendingLauncherOptions: pending ?? null,
                    launchFirstTurnBlocks: blocks
                  }
                : { lastError: err instanceof Error ? err.message : String(err) })
            }
          },
          launchingSessionIds: dropRecordKey(launchingSessionIds, failedId)
        }
      })
      if (placeholderAlive && failedId) {
        persistSession(get(), failedId, (entries) => set({ sessionIndex: entries }))
      }
      throw err
    }
  }
})
