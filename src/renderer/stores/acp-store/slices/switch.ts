/**
 * Switch slice — extracted from ../acp-store.ts (spec-04 PR B). Pure move, no logic changes.
 */

import { PersistenceKeys } from '@shared/types/persistence.types'
import { toast } from 'sonner'
import type { StateCreator } from 'zustand'
import type { PendingLauncherOptions } from '@/components/agents/pending-launcher-options'
import {
  flattenConfigOptionValues,
  sessionModelSnapshot
} from '@/components/chat/chat-input-bar-config'
import { buildHandoffSummary, sanitizeHandoffWireBlocks } from '@/components/chat/handoff-summary'
import {
  type AgentId,
  acpApi,
  acpRecordAgentSwitch,
  type ContentBlock,
  type SessionId
} from '@/lib/acp-api'
import type { AgentSwitchRecord } from '@/lib/acp-history-persistence'
import { persistenceApi } from '@/lib/api'
import { logFrontendError } from '@/lib/log-api'
import { canonicalizeRoutingAccountKey } from '@/stores/quota-store'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { agentChatTabId, findPaneContainingTab, useWorkspaceStore } from '@/stores/workspace-store'
import { agentWideValues, modelValuesPatch } from '../composer-options'
import {
  acceptsSessionTranscriptEvents,
  appendOrderedAgents,
  configIdForAgentId,
  detachOldAgentForSwitch,
  killSpawnedAgentIfUnused,
  MAX_LIVE_TOOL_CALLS,
  plainLastError,
  prepareChatKey,
  reapOrphanPreparedSession,
  type SwitchMarkerFacts,
  setSwitchRejection,
  spliceSwitchTranscript,
  stampSwitchContinuation,
  switchBlockedReason,
  trimLiveToolCalls,
  withSwitchMarker
} from '../helpers'
import { reconfirmSwitchedAgentPermission } from '../launch-permission'
import {
  ensureLiveAgent,
  ephemeralSessionIds,
  handoffOnlyTurnIds,
  isHistoryCoveredEvent,
  liveSwitchSources,
  nextSeq,
  persistComposerOptions,
  persistSession
} from '../shared-state'
import type { AcpState } from '../types'
import { runPromptTurn } from './prompt'
import { flushCoalescedSync, trimLiveWindow } from './transcript'

/**
 * Story 3: sessions with an in-flight `switchAgent` execution. The staged
 * switch-on-send reads `switching` synchronously, so two rapid sends could
 * both observe the armed state before the first clears it (double spawn,
 * double marker, double remap). The guard rejects the second send while the
 * first execution runs.
 */
const inFlightAgentSwitches = new Set<SessionId>()

/** Current model the session advertises (model option or legacy models). */
function liveModelId(session: import('../types').AcpSession): string | null {
  if (session.models?.currentModelId) return session.models.currentModelId
  const option = session.configOptions.find((item) => item.category === 'model')
  return option && typeof option.currentValue === 'string' ? option.currentValue : null
}

function advertisedModelIds(session: import('../types').AcpSession): Set<string> {
  const ids = new Set<string>()
  for (const model of session.models?.availableModels ?? []) ids.add(model.modelId)
  for (const option of session.configOptions) {
    if (option.category !== 'model') continue
    if (typeof option.currentValue === 'string') ids.add(option.currentValue)
    for (const entry of option.options ?? []) {
      if (typeof entry.value === 'string') ids.add(entry.value)
      for (const nested of entry.options ?? []) {
        if (typeof nested.value === 'string') ids.add(nested.value)
      }
    }
  }
  return ids
}

/**
 * Apply and verify the target model/thinking level on a freshly-created hot
 * switch session BEFORE the durable marker, tab remap or first handoff prompt.
 * Any rejection (or an unapplied advertised model) throws so the caller can
 * roll back without polluting the session binding.
 */
export async function applyStrictHotSwitchTarget(
  get: () => import('../types').AcpState,
  sessionId: SessionId,
  target: { modelId?: string | null; thinkingLevel?: string | null }
): Promise<void> {
  const wantedModel = target.modelId?.trim() || null
  let verifyModel: (() => void) | null = null
  if (wantedModel) {
    const live = get().sessions[sessionId]
    if (!live) throw new Error(`unknown session ${sessionId}`)
    const advertised = advertisedModelIds(live)
    const candidates = [wantedModel]
    const slash = wantedModel.indexOf('/')
    if (slash > 0) candidates.push(wantedModel.slice(slash + 1))
    const resolved =
      candidates.find((candidate) => advertised.size === 0 || advertised.has(candidate)) ??
      wantedModel
    try {
      await get().pickModel(sessionId, resolved)
    } catch (error) {
      if (slash > 0 && resolved !== wantedModel.slice(slash + 1)) {
        await get().pickModel(sessionId, wantedModel.slice(slash + 1))
      } else {
        throw error
      }
    }
    const acceptable = new Set(candidates)
    verifyModel = (): void => {
      const after = get().sessions[sessionId]
      if (!after) throw new Error(`unknown session ${sessionId}`)
      const actual = liveModelId(after)
      if (actual == null || !acceptable.has(actual)) {
        throw new Error(
          `model ${resolved} was not applied (session still reports ${actual ?? 'none'})`
        )
      }
    }
    verifyModel()
  }
  const wantedThinking = target.thinkingLevel?.trim() || null
  if (wantedThinking) {
    const before = get().sessions[sessionId]
    if (!before) throw new Error(`unknown session ${sessionId}`)
    const option = before.configOptions.find(
      (item) => item.category === 'thought_level' || item.id === 'thought_level'
    )
    if (!option) {
      throw new Error(`thinking level ${wantedThinking} is not available on this session`)
    }
    const offered =
      option.type === 'boolean'
        ? wantedThinking === 'true' || wantedThinking === 'false'
        : flattenConfigOptionValues(option).some((entry) => entry.value === wantedThinking)
    if (!offered) {
      throw new Error(`thinking level ${wantedThinking} is not offered by this session`)
    }
    if (String(option.currentValue) !== wantedThinking) {
      await get().setConfigOption(sessionId, option.id, wantedThinking)
    }
    const applied = get().sessions[sessionId]?.configOptions.find((item) => item.id === option.id)
    if (!applied || String(applied.currentValue) !== wantedThinking) {
      throw new Error(
        `thinking level ${wantedThinking} was not applied (session reports ${String(applied?.currentValue ?? 'none')})`
      )
    }
  }
  // Setting the thinking option can reset the model to the agent default;
  // re-verify the model too so the committed target is jointly consistent.
  verifyModel?.()
}

type SwitchSliceState = Pick<
  AcpState,
  | 'agentSwitches'
  | 'armAgentSwitch'
  | 'cancelAgentSwitch'
  | 'setSwitchPendingOption'
  | 'switchAgent'
  | '_onAgentSwitch'
>

export const createSwitchSlice: StateCreator<AcpState, [], [], SwitchSliceState> = (set, get) => ({
  agentSwitches: {},

  // --- Story 3: staged in-chat agent switch (spec-in-chat-agent-switch) ----

  armAgentSwitch: async (sessionId, toConfigId) => {
    const blocked = switchBlockedReason(get(), sessionId)
    if (blocked) {
      // Busy gate: surface the block on the old session's banner (never a
      // silent queue-jump); the draft stays intact.
      setSwitchRejection(set, sessionId, blocked)
      void logFrontendError({
        level: 'warn',
        source: 'acp.switchAgent.start',
        message: `Switch arm rejected for session ${sessionId} (busy gate) → config ${toConfigId}: ${blocked}`
      })
      return false
    }
    // Same-config switch is a no-op — reject at arm time with the banner
    // (the old agent keeps the chat; nothing to switch to).
    const currentConfigId =
      configIdForAgentId(get(), get().sessions[sessionId]?.agentId ?? '') ??
      get().sessionIndex.find((e) => e.id === sessionId)?.agentConfigId ??
      undefined
    if (toConfigId === currentConfigId) {
      setSwitchRejection(set, sessionId, 'that agent already owns this chat')
      return false
    }
    // Validate the target at ARM time (not first-send time): an unknown
    // config id would otherwise arm silently and blow up on send.
    if (!get().agentConfigs.some((c) => c.id === toConfigId)) {
      setSwitchRejection(set, sessionId, `unknown agent config ${toConfigId}`)
      void logFrontendError({
        level: 'warn',
        source: 'acp.switchAgent.start',
        message: `Switch arm rejected for session ${sessionId}: unknown config ${toConfigId}`
      })
      return false
    }
    set((s) => {
      const session = s.sessions[sessionId]
      if (!session) return {}
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: { ...session, switching: { toConfigId, status: 'pending' } }
        }
      }
    })
    // Warm the target config (silent): while the switch is armed the composer
    // binds to the TARGET agent's advertised options — its prepared session
    // when this resolves, else `agentOptionsCache`. A prepare failure just
    // leaves the armed chips hidden; the armed banner is unchanged.
    const armedSession = get().sessions[sessionId]
    if (armedSession) {
      get().prepareChat(toConfigId, armedSession.cwd, undefined, armedSession.projectId, {
        silent: true
      })
    }
    return true
  },

  cancelAgentSwitch: (sessionId) => {
    set((s) => {
      const session = s.sessions[sessionId]
      if (!session?.switching) return {}
      return {
        sessions: { ...s.sessions, [sessionId]: { ...session, switching: null } }
      }
    })
  },

  setSwitchPendingOption: async (sessionId, patch) => {
    const session = get().sessions[sessionId]
    const switching = session?.switching
    if (!session || !switching) {
      void logFrontendError({
        level: 'warn',
        source: 'acp.setSwitchPendingOption',
        message: `Dropped a composer pick for session ${sessionId}: no switch is armed`
      })
      return
    }
    // Once `switchAgent` is executing, the pick window has closed — the
    // armed options were already read for application to the new session, so
    // accepting a pick now would persist it but never apply it.
    if (inFlightAgentSwitches.has(sessionId)) {
      void logFrontendError({
        level: 'warn',
        source: 'acp.setSwitchPendingOption',
        message: `Dropped a composer pick for session ${sessionId}: the agent switch is already executing`
      })
      return
    }
    const toConfigId = switching.toConfigId
    // The options the armed composer shows: the target's prepared session, else its cache.
    const preparedId = get().preparedSessions[prepareChatKey(toConfigId, session.cwd, undefined)]
    const prepared = preparedId ? get().sessions[preparedId] : undefined
    const targetOptions =
      prepared?.configOptions ?? get().agentOptionsCache[toConfigId]?.configOptions ?? []
    // Merge into the armed switch's pending options — the pick is queued for
    // the NEW session (`switchAgent` applies it), never written to the old
    // session's option state or its agent's wire.
    set((s) => {
      const current = s.sessions[sessionId]
      if (!current?.switching) return {}
      const prev = current.switching.pendingOptions
      // A model pick replaces the last model's values with its own (they come
      // in `patch`); only the agent-wide ones stay.
      const kept =
        patch.modelId === undefined
          ? prev?.configValues
          : agentWideValues(prev?.configValues ?? {}, targetOptions)
      const modePicked = patch.modeId !== undefined
      const pendingOptions: PendingLauncherOptions = {
        modelId: patch.modelId ?? prev?.modelId,
        modeId: modePicked ? patch.modeId : patch.permissionTier ? undefined : prev?.modeId,
        permissionTier: patch.permissionTier ?? (modePicked ? undefined : prev?.permissionTier),
        configValues: { ...kept, ...patch.configValues }
      }
      return {
        sessions: {
          ...s.sessions,
          [sessionId]: {
            ...current,
            switching: { ...current.switching, pendingOptions }
          }
        }
      }
    })
    const hasPick =
      patch.modelId !== undefined ||
      patch.modeId !== undefined ||
      patch.permissionTier !== undefined ||
      Object.keys(patch.configValues ?? {}).length > 0
    if (!hasPick) return
    void logFrontendError({
      level: 'info',
      source: 'acp.setSwitchPendingOption',
      message: `Queued switch pick on session ${sessionId} → config ${toConfigId}: model=${patch.modelId ?? '-'} mode=${patch.modeId ?? '-'} config=${Object.keys(patch.configValues ?? {}).join(',') || '-'}`
    })
    // The pick belongs to the agent that will own the next prompt — persist
    // it under the TARGET config (never the session's current owner).
    // Scoped values belong to the armed model (a model pick brings its own).
    const armedModel =
      get().sessions[sessionId]?.switching?.pendingOptions?.modelId ??
      sessionModelSnapshot(prepared ?? get().agentOptionsCache[toConfigId])?.modelId
    persistComposerOptions(toConfigId, {
      modelId: patch.modelId,
      modeId: patch.modeId,
      configValues: patch.configValues,
      ...modelValuesPatch(armedModel, patch.configValues ?? {}, targetOptions)
    })
    // NOTE: the armed composer's displayed values come from the
    // `switching.pendingOptions` overlay (AgentChatPanel), so the pick is
    // NOT live-applied to the pooled warm session — a mutated pooled session
    // would leak the user's picks into an unrelated launch that claims it
    // after the switch is cancelled.
  },

  switchAgent: async (sessionId, toConfigId, pending) => {
    const oldSession = get().sessions[sessionId]
    if (!oldSession) throw new Error(`unknown session ${sessionId}`)
    if (pending?.accountKey || pending?.binding?.accountId) {
      const rawAccountKey = pending.accountKey ?? pending.binding?.accountId
      const accountKey = rawAccountKey
        ? await canonicalizeRoutingAccountKey(rawAccountKey)
        : pending.accountKey
      const bindingAccountId = pending.binding?.accountId
        ? await canonicalizeRoutingAccountKey(pending.binding.accountId)
        : pending.binding?.accountId
      pending = {
        ...pending,
        ...(accountKey ? { accountKey } : {}),
        ...(pending.binding
          ? {
              binding: {
                ...pending.binding,
                ...(bindingAccountId ? { accountId: bindingAccountId } : {})
              }
            }
          : {})
      }
    }
    // Double-send race guard: the second send while an execution is running
    // is ignored (the first owns the switch — its outcome is already decided).
    if (inFlightAgentSwitches.has(sessionId)) return null
    inFlightAgentSwitches.add(sessionId)
    try {
      const cwd = oldSession.cwd
      const config = get().agentConfigs.find((c) => c.id === toConfigId)
      const oldConfigId =
        configIdForAgentId(get(), oldSession.agentId) ??
        get().sessionIndex.find((e) => e.id === sessionId)?.agentConfigId ??
        undefined
      const fromAgentName = get().agentConfigs.find((c) => c.id === oldConfigId)?.name ?? null

      void logFrontendError({
        level: 'info',
        source: 'acp.switchAgent.start',
        message: `Switching session ${sessionId} from config ${oldConfigId ?? '?'} to config ${toConfigId}`
      })

      const clearSwitching = (): void => {
        set((s) => {
          const session = s.sessions[sessionId]
          if (!session?.switching) return {}
          return {
            sessions: { ...s.sessions, [sessionId]: { ...session, switching: null } }
          }
        })
      }

      // Busy gate: refuse while a turn/queue/permission/question is live — no
      // spawn, no marker, no remap, draft intact (the banner carries the reason).
      const blocked = switchBlockedReason(get(), sessionId)
      if (blocked) {
        setSwitchRejection(set, sessionId, blocked)
        clearSwitching()
        void logFrontendError({
          level: 'warn',
          source: 'acp.switchAgent.failure',
          message: `Switch blocked for session ${sessionId} (busy gate) → config ${toConfigId}: ${blocked}`
        })
        return null
      }
      if (!config) {
        setSwitchRejection(set, sessionId, `unknown agent config ${toConfigId}`)
        clearSwitching()
        void logFrontendError({
          level: 'warn',
          source: 'acp.switchAgent.failure',
          message: `Switch failed for session ${sessionId}: unknown config ${toConfigId}`
        })
        return null
      }
      // A stopped chat has no owner: a same-config switch continues it in a new
      // session (a Claude account that cannot resume the old one, #1303). A
      // routing hot switch to another account/provider on the same agent also
      // needs a fresh process/session (carrying the target account).
      if (
        toConfigId === oldConfigId &&
        oldSession.status !== 'closed' &&
        pending?.requireNewSession !== true
      ) {
        setSwitchRejection(set, sessionId, 'that agent already owns this chat')
        clearSwitching()
        return null
      }

      // The pending user message: prefer the caller-provided wire/display pair
      // (the composer's submit seam already built them); fall back to deriving
      // the pair from `pendingText` so a bare `switchAgent` call still carries
      // the draft.
      const pendingText = pending?.pendingText ?? ''
      const pendingWireBlocks: ContentBlock[] =
        pending?.wireBlocks && pending.wireBlocks.length > 0
          ? pending.wireBlocks
          : pendingText.trim().length > 0
            ? [{ type: 'text', text: pendingText }]
            : []
      const pendingDisplayBlocks: ContentBlock[] =
        pending?.displayBlocks && pending.displayBlocks.length > 0
          ? pending.displayBlocks
          : pendingText.trim().length > 0
            ? [{ type: 'text', text: pendingText }]
            : []

      // Build the handoff from the old session's transcript (story 1). The
      // builder owns the wire contract: summary + '---' + sanitized pending
      // (sentinel-free) for a plain-text draft, and `displayBlocks` = the
      // pending draft only (the summary never renders as a user message).
      const handoff = buildHandoffSummary({
        messages: get().messages[sessionId] ?? [],
        toolCalls: get().toolCalls[sessionId] ?? [],
        agentName: fromAgentName,
        pendingText
      })
      let wireBlocks: ContentBlock[]
      if (pendingWireBlocks.length > 0) {
        // Caller supplied the composer's structured wire blocks (skills/file
        // pills/attachments): keep the structure — summary as its own text
        // block + the caller's blocks, their text fields swept sentinel-free by
        // the builder's own wire sanitizer; non-text blocks pass through.
        wireBlocks =
          handoff.summaryText.length > 0
            ? [
                { type: 'text', text: handoff.summaryText },
                ...sanitizeHandoffWireBlocks(pendingWireBlocks)
              ]
            : sanitizeHandoffWireBlocks(pendingWireBlocks)
      } else {
        // Plain-text (or empty) draft: the builder's own wireBlocks output is
        // the wire — summary + '---' + sanitized pending in one text block.
        wireBlocks = handoff.wireBlocks
      }
      const displayBlocks = pendingDisplayBlocks

      // Clear the old session's composer draft (CAP-3: the draft is the pending
      // user message, cleared from the old session's draft state).
      const draftKey = PersistenceKeys.chatDraft(oldSession.projectId, sessionId)
      void persistenceApi.delete(draftKey).catch(() => {})

      // Live merged transcript (spec-agent-switch-live-merged-transcript):
      // run the SAME splice the reopen redirect runs so the remapped tab's
      // first paint already shows old turns → the switch separator → the new
      // agent's turns — instead of a fresh empty pane. Renderer-only
      // projection: the durable model (marker on the OLD session's host log)
      // is unchanged, the copied records stay memory-only (every persistence
      // path round-trips the host), and the OLD session's slices are never
      // mutated (the reopen chain walk and its live-event handlers still
      // need them).
      //
      // Exactly one separator lands on the new timeline: a real record
      // already present on the OLD session (the `acp:agent_switch` fan-out
      // can beat the marker reply — EVENT_EARLY) rides the splice; otherwise
      // a fabricated marker joins the splice INPUT at the top of the old
      // band (seq = maxPayloadSeq + 1, the next renderer-visible seq; title
      // records advance the host counter but not this projection) so its re-stamped slot sits after every old record and
      // before every target record. Fabrication is pure projection — it
      // never depends on the durable write having succeeded (markerWarned
      // path still renders the separator).
      //
      // Re-entry (the dispatch-failure catch re-applies it) is a no-op: a
      // target-side record pointing at this new session means the splice
      // already ran — re-running would also steal late old-agent arrivals
      // into the new band, violating the live-event ownership contract.
      const spliceLiveSwitchTranscript = (targetId: SessionId): void => {
        // Drain buffered coalesced applies first: chunks queued for the OLD
        // session between the busy gate and this point must land in its
        // slices BEFORE the snapshot — a flush racing the splice would write
        // them onto the old session afterwards and the merged view would
        // silently drop pre-switch tail content until the next reopen.
        flushCoalescedSync()
        const pre = get()
        const targetSwitches = pre.agentSwitches[targetId] ?? []
        if (targetSwitches.some((sw) => sw.newSessionId === targetId)) {
          void logFrontendError({
            level: 'info',
            source: 'acp.switchAgent.splice',
            message: `Live switch splice for session ${targetId} already applied; skipping re-entry`
          })
          return
        }
        // Never grow transcript maps for a dead/missing session — the
        // dispatch-failure re-apply can run after the target record was
        // dropped mid-switch, and resurrecting an orphan band for a ghost id
        // violates the no-orphan-state invariant every other writer honors.
        // A host that ever answers createSession with the SOURCE id would
        // self-splice into a feedback loop — refuse that too.
        const skipReason =
          targetId === sessionId
            ? 'equals source session'
            : !pre.sessions[targetId]
              ? 'no longer exists'
              : !(targetId in pre.messages)
                ? 'transcript was torn down'
                : null
        if (skipReason) {
          void logFrontendError({
            level: 'warn',
            source: 'acp.switchAgent.splice',
            message: `Live switch splice skipped: target ${targetId} ${skipReason}`
          })
          return
        }
        // Normalize the live band to the shape the reopen path installs:
        // durable records never stream and never hold mid-flight tool
        // statuses (`structuralToolCall` forces those to 'failed'). The
        // copies outlive their source's event routing (`_onMessageChunk`/
        // `_onToolCall` key the OLD session id), so a copied streaming flag
        // or spinner would freeze forever.
        const sourceMessages = (pre.messages[sessionId] ?? []).map((m) =>
          m.streaming ? { ...m, streaming: false } : m
        )
        const sourceToolCalls = (pre.toolCalls[sessionId] ?? []).map((t) =>
          t.status === 'completed' || t.status === 'failed' ? t : { ...t, status: 'failed' }
        )
        const sourceSwitches = pre.agentSwitches[sessionId] ?? []
        const marker: SwitchMarkerFacts = {
          fromConfigId: oldConfigId ?? '',
          toConfigId,
          newSessionId: targetId,
          summaryText: handoff.summaryText,
          timestamp: Date.now()
        }
        const band = withSwitchMarker(
          { messages: sourceMessages, toolCalls: sourceToolCalls, switches: sourceSwitches },
          marker
        )
        const spliced = spliceSwitchTranscript(
          sessionId,
          band,
          pre.messages[targetId] ?? [],
          pre.toolCalls[targetId] ?? [],
          targetSwitches
        )
        // Same trims the reopen path applies: a merged live list must
        // still fit the live window (the durable store owns the rest).
        set((s) => ({
          messages: {
            ...s.messages,
            [targetId]: trimLiveWindow(spliced.messages, targetId)
          },
          toolCalls: {
            ...s.toolCalls,
            [targetId]: trimLiveToolCalls(spliced.toolCalls)
          },
          agentSwitches: { ...s.agentSwitches, [targetId]: spliced.switches },
          // The conversation's sticky plan belongs to the merged view too —
          // after the remap the plan panel reads `plans[targetId]` and would
          // otherwise blank even though the plan fence renders in the copied
          // transcript bubble.
          plans: s.plans[sessionId] ? { ...s.plans, [targetId]: s.plans[sessionId] } : s.plans
        }))
        // Record the target→source link so an in-session wholesale reinstall
        // on the target (crash retry, direct history open, resume) can
        // re-splice the band — see `respliceLiveSwitchTarget`.
        liveSwitchSources.set(targetId, { sourceId: sessionId, marker })
        void logFrontendError({
          level: 'info',
          source: 'acp.switchAgent.splice',
          message: `Spliced pre-switch transcript of session ${sessionId} into ${targetId}: ${sourceMessages.length} message(s), ${sourceToolCalls.length} tool call(s), ${band.switches === sourceSwitches ? 'real switch marker' : 'fabricated switch marker'}`
        })
      }

      let newAgentId: AgentId | null = null
      let carrierAgentId: AgentId | null = null
      let newSessionId: SessionId | null = null
      let switchCommitted = false
      try {
        // 1. Ensure a live agent for the target config (fresh spawn on a NEW
        //    configId; one-process-per-open-chat detaches same-config cases).
        //    The explicit routing account key scopes the spawned process's
        //    credentials/provider overlay to the target slot.
        newAgentId = await ensureLiveAgent(get, set, toConfigId, cwd, {
          projectId: oldSession.projectId,
          sessionId: pending?.accountChatId,
          ...(pending?.accountKey ? { accountKey: pending.accountKey } : {})
        })
        if (!newAgentId) throw new Error(`failed to spawn agent for config ${toConfigId}`)

        // 2. Create the target as a backend-ephemeral temporary session on
        //    the new agent's process. It is NOT registered and does NOT claim
        //    the Bot's Home yet: only the atomic commit below makes it durable.
        //    Bot identity (botSlug / Bot cwd) is carried so the host accepts a
        //    Bot workspace cwd (not a registered Git project).
        const hotSwitchRoute =
          pending?.binding || pending?.accountKey || pending?.modelId || pending?.thinkingLevel
            ? {
                poolId: pending?.binding?.poolId ?? 'auto',
                ...(pending?.accountKey ? { accountKey: pending.accountKey } : {}),
                agentId: toConfigId,
                providerId: pending?.accountKey?.startsWith('provider:')
                  ? pending.accountKey.slice('provider:'.length)
                  : null,
                modelId: pending?.modelId ?? pending?.binding?.modelId ?? null,
                thinkingLevel: pending?.thinkingLevel ?? pending?.binding?.thinkingLevel ?? null
              }
            : null
        newSessionId = await get().createSession(newAgentId, cwd, undefined, oldSession.projectId, {
          ephemeral: true,
          backendEphemeral: true,
          promotable: true,
          worktreePath: oldSession.worktreePath,
          worktreeBranch: oldSession.worktreeBranch,
          ...(oldSession.botSlug ? { botSlug: oldSession.botSlug } : {}),
          ...(pending?.accountKey ? { accountKey: pending.accountKey } : {}),
          ...(pending?.modelId ? { modelId: pending.modelId } : {}),
          ...(hotSwitchRoute ? { initialRoute: hotSwitchRoute } : {})
        })
        // The host may answer session/new on a process other than the one we
        // spawned (a dedicated overlay / provider body). Every commit and
        // subsequent comparison must target the session's actual carrier.
        carrierAgentId = get().sessions[newSessionId]?.agentId ?? newAgentId

        // 2b. Composer picks made while the switch was armed belong to the NEW
        //     session — apply before the handoff prompt so the target agent
        //     sees the armed-time selections from its first turn. Option
        //     failures are isolated inside applyPendingLauncherOptions (warn +
        //     continue), so an unadvertised pick can never fail the switch.
        // Re-read at apply time: `oldSession` was snapshotted before the
        // spawn + session/new awaits, and a pick landing in that window must
        // still reach the new session (further picks are then gated by the
        // in-flight guard in setSwitchPendingOption).
        const armedOptions = get().sessions[sessionId]?.switching?.pendingOptions
        if (armedOptions) {
          await get().applyPendingLauncherOptions(newSessionId, armedOptions)
        }

        // 2c. Routing hot-switch target model + thinking level are applied
        //     STRICTLY and verified before anything is committed or the first
        //     handoff prompt is sent. A rejection rolls back cleanly.
        if (pending?.modelId || pending?.thinkingLevel) {
          await applyStrictHotSwitchTarget(get, newSessionId, {
            modelId: pending.modelId ?? null,
            thinkingLevel: pending.thinkingLevel ?? null
          })
        }

        // 2c-bis. Permission re-confirmation on the NEW agent. The old
        // agent's confirmation is invalid; the desired tier is re-issued
        // through the new agent's advertised modes (or host-managed tier)
        // and verified before commit / handoff. A failure rolls back.
        await reconfirmSwitchedAgentPermission({
          oldSession,
          sessionId: newSessionId,
          armedOptions,
          getSession: () => get().sessions[newSessionId as SessionId],
          setMode: (id, modeId) => get().setMode(id, modeId)
        })

        // 2d. Atomic host commit under the registration lock:
        //     Home (demote old only if this succeeds) + session binding +
        //     switch relation (marker + continued_from). Any failure leaves the
        //     old Home/binding untouched and the temporary session ephemeral.
        const targetBinding = pending?.binding
        const switchRecord = targetBinding
          ? {
              sessionId,
              fromConfigId: oldConfigId ?? '',
              toConfigId,
              newSessionId,
              summaryText: handoff.summaryText
            }
          : undefined
        const committedBinding = await acpApi.promoteSession(carrierAgentId, newSessionId, {
          ...(oldSession.botHomeTxn ? { botHomeTxn: oldSession.botHomeTxn } : {}),
          ...(oldSession.botHome ? { botHome: true } : {}),
          ...(targetBinding ? { binding: targetBinding } : {}),
          ...(switchRecord ? { switchRecord } : {})
        })
        switchCommitted = true
        const committedSessionId = newSessionId
        ephemeralSessionIds.delete(committedSessionId)
        if (oldSession.botHome) {
          set((s) => {
            const committed = s.sessions[committedSessionId]
            if (!committed) return {}
            return {
              sessions: {
                ...s.sessions,
                [committedSessionId]: {
                  ...committed,
                  botHome: true,
                  ...(oldSession.botHomeTxn ? { botHomeTxn: oldSession.botHomeTxn } : {})
                }
              }
            }
          })
        }
        // Mirror the binding the host actually committed (never a second
        // host write). Older hosts/tests that answer without a binding keep
        // the locally prepared target as the compatibility fallback.
        const mirroredBinding = committedBinding ?? targetBinding
        if (mirroredBinding) {
          useSessionBindingsStore.getState().applyHostBinding(newSessionId, mirroredBinding)
        }
        persistSession(get(), newSessionId, (entries) => set({ sessionIndex: entries }))

        // 3. Record the durable marker on the OLD session. A hot-switch with a
        //    binding already committed its switch relation atomically above;
        //    a plain in-chat switch records the marker here and keeps the
        //    historical non-blocking failure contract.
        let markerWarned = false
        if (!targetBinding) {
          try {
            await acpRecordAgentSwitch(sessionId, {
              fromConfigId: oldConfigId ?? '',
              toConfigId,
              newSessionId,
              summaryText: handoff.summaryText
            })
          } catch (err) {
            markerWarned = true
            toast.warning('Could not save the switch marker', {
              description:
                'The conversation continues on the new agent, but reopening this chat reconnects to the original agent.'
            })
            void logFrontendError({
              level: 'warn',
              source: 'acp.switchAgent.failure',
              message: `Marker write failed for session ${sessionId} → config ${toConfigId}, new session ${newSessionId} (continuing without it): ${err instanceof Error ? err.message : String(err)}`
            })
          }
        }
        // (markerWarned feeds only the success log below.)

        // 3b. Live merged transcript: splice the old session's live slices
        //     into the new session's BEFORE the remap paints, so the tab's
        //     first render under the new id already shows the whole
        //     conversation (old turns → switch separator → new turns). Same
        //     splice + trims as the reopen redirect — one ordering/id
        //     convention across live and reopened views.
        spliceLiveSwitchTranscript(newSessionId)

        // 4. Remap the tab old → new in its pane/workspace; the store no-ops
        //    when the old tab is gone (never adds an uninvited tab).
        useWorkspaceStore.getState().remapAgentChatSession(sessionId, newSessionId)

        // 5. Dispatch the handoff prompt to the NEW session. `skipUserAppend`
        //    keeps the user bubble to the pending draft only (the summary
        //    travels on the wire, never rendered as a user message). An EMPTY
        //    draft (summary-only switch) appends NO user bubble: the re-stamp
        //    path finds no trailing user message on the fresh new session, so
        //    it appends one carrying the (empty) display blocks — ChatMessage
        //    renders nothing for an empty-block user message (no bubble: the
        //    text guard at ChatMessage.tsx, media absent), leaving the turn's
        //    response as the visible tail.
        if (wireBlocks.length > 0) {
          const switchedSessionId = newSessionId
          const switchedWireBlocks = wireBlocks
          const handoffTextOnly =
            switchedWireBlocks.length === 1 &&
            switchedWireBlocks[0]?.type === 'text' &&
            typeof switchedWireBlocks[0].text === 'string'
          await runPromptTurn(
            set,
            get,
            switchedSessionId,
            switchedWireBlocks,
            (session, turnId) => {
              // Summary-only dispatch (no draft): register the client-minted
              // turn id so `_onUserPrompt` skips the echo — the summary wire
              // must never render as a user bubble (the draft-carrying case
              // dedups against the optimistic draft bubble by id already).
              if (displayBlocks.length === 0) handoffOnlyTurnIds.add(turnId)
              const only = switchedWireBlocks.length === 1 ? switchedWireBlocks[0] : null
              if (only?.type === 'text' && typeof only.text === 'string') {
                // displayContent: the durable user_prompt persists only the
                // pending draft — the handoff summary travels on the wire but
                // must never replay as a transcript bubble (annotation #2).
                // Empty draft → pass undefined so the wire framing persists
                // and the strip drops the row on every consumer (an empty
                // array would persist a zero-block row that replays as a
                // ghost bubble and hides the handoff turn's reply).
                return acpApi.sendPrompt(
                  session.agentId,
                  switchedSessionId,
                  only.text,
                  turnId,
                  displayBlocks.length > 0 ? displayBlocks : undefined
                )
              }
              return acpApi.sendPromptBlocks(
                session.agentId,
                switchedSessionId,
                switchedWireBlocks,
                turnId,
                displayBlocks.length > 0 ? displayBlocks : undefined
              )
            },
            undefined,
            {
              skipUserAppend: true,
              displayBlocks,
              handoff: true,
              ...(handoffTextOnly ? { stagedTextApi: 'prompt' as const } : {})
            }
          )
        }

        // 6. Detach the old agent's canonical reuse key (kill stays the idle
        //    reaper's decision — a live old session keeps its process). A
        //    same-config switch can land on the old session's own agent.
        if (oldConfigId && oldSession.agentId !== carrierAgentId) {
          detachOldAgentForSwitch(set, oldConfigId, cwd, oldSession.agentId)
        }

        // 7. Ordered-agent cache on the SOURCE entry (append, consecutive-
        //    dedup) + the projection chain edge on the TARGET entry — the
        //    fold's O(1) lookup until the host's own index stamp lands (the
        //    durable edge is the host's; when the marker write failed this
        //    local edge still keeps the chain folded for this session).
        set((s) => ({
          sessionIndex: stampSwitchContinuation(
            { sessionIndex: appendOrderedAgents(s, sessionId, oldConfigId, toConfigId) },
            newSessionId as SessionId,
            sessionId
          )
        }))

        // 8. Clear the armed switch on the old session (the launchConfigId
        //    lifetime pattern: replaced/cleared on completion).
        clearSwitching()

        void logFrontendError({
          level: 'info',
          source: 'acp.switchAgent.success',
          message: `Switched session ${sessionId} (config ${oldConfigId ?? '?'}) to config ${toConfigId}, new session ${newSessionId}${markerWarned ? ' (marker write failed — non-blocking)' : ''}`
        })
        return newSessionId
      } catch (err) {
        // Pre-commit failure (spawn / session-new / strict model application /
        // atomic host commit): roll back completely — dispose/delete the
        // ephemeral temporary session (the host never committed its Home or
        // binding), keep the original session live and stamp the rejection
        // banner on it. No handoff prompt is sent.
        if (newSessionId && !switchCommitted) {
          const orphanSession = newSessionId
          try {
            await reapOrphanPreparedSession(get, set, orphanSession)
          } catch {
            /* best-effort rollback */
          }
          clearSwitching()
          setSwitchRejection(set, sessionId, err instanceof Error ? err.message : String(err))
          const usedAgents = new Set(
            [newAgentId, carrierAgentId].filter((agentId): agentId is AgentId => Boolean(agentId))
          )
          for (const agentId of usedAgents) {
            await killSpawnedAgentIfUnused(get, agentId)
          }
          void logFrontendError({
            level: 'warn',
            source: 'acp.switchAgent.rollback',
            message: `Hot switch for session ${sessionId} rolled back before commit: ${err instanceof Error ? err.message : String(err)}`
          })
          return null
        }
        // Dispatch-phase failure (step 5 threw AFTER the marker was recorded
        // and the tab remapped): the switch DURABLY happened — the new session
        // exists and owns the conversation. This is NOT a rollback: banner the
        // NEW (visible) session, still run the teardown/cache/clear steps, and
        // warn instead of failure. True rollbacks (banner on the old session,
        // kill the orphaned spawn) are spawn/new-session failures only.
        const dispatchTarget = newSessionId
        if (dispatchTarget) {
          // The merged transcript must still hold: the switch is durable once
          // the session exists. The splice normally ran before the remap, so
          // this re-apply is a no-op — it exists to keep the invariant if the
          // step order above ever changes.
          spliceLiveSwitchTranscript(dispatchTarget)
          set((s) => {
            const session = s.sessions[dispatchTarget]
            if (!session) return {}
            return {
              sessions: {
                ...s.sessions,
                [dispatchTarget]: {
                  ...session,
                  activeTurn: false,
                  openTurnId: null,
                  ...plainLastError(
                    `Could not deliver the handoff prompt: ${err instanceof Error ? err.message : String(err)}`
                  )
                }
              }
            }
          })
          if (oldConfigId && oldSession.agentId !== (carrierAgentId ?? newAgentId)) {
            detachOldAgentForSwitch(set, oldConfigId, cwd, oldSession.agentId)
          }
          set((s) => ({
            sessionIndex: stampSwitchContinuation(
              { sessionIndex: appendOrderedAgents(s, sessionId, oldConfigId, toConfigId) },
              dispatchTarget,
              sessionId
            )
          }))
          clearSwitching()
          void logFrontendError({
            level: 'warn',
            source: 'acp.switchAgent.failure',
            message: `Handoff dispatch failed for session ${sessionId} → config ${toConfigId}, new session ${newSessionId} (switch already durable): ${err instanceof Error ? err.message : String(err)}`
          })
          return dispatchTarget
        }
        // Rollback: the ORIGINAL session stays live and usable (agent attached,
        // transcript intact, no marker recorded, `switching` cleared). Never
        // `status:'error'` on a live session — the banner carries the failure.
        clearSwitching()
        setSwitchRejection(set, sessionId, err instanceof Error ? err.message : String(err))
        // A spawn that produced no session/new left the freshly-spawned agent
        // orphaned — kill it only when it has no other sessions (it was
        // spawned for THIS switch).
        if (newAgentId && !newSessionId) {
          await killSpawnedAgentIfUnused(get, newAgentId)
        }
        void logFrontendError({
          source: 'acp.switchAgent.failure',
          message: `Switch failed for session ${sessionId} → config ${toConfigId}: ${err instanceof Error ? err.message : String(err)}`
        })
        return null
      }
    } finally {
      inFlightAgentSwitches.delete(sessionId)
    }
  },

  // CAP-2 (spec-in-chat-agent-switch): live `acp:agent_switch` marker. The
  // host emits it only AFTER the durable record is flushed; the watermark
  // guard drops replays the installed payload already covers. Two upsert
  // keys close the remaining reconnect hole: (a) the stable
  // `switch:seq-<seq>` id (same-seq re-emission), and (b) switch CONTENT
  // (toConfigId + newSessionId + summaryText) — a reload-resubscribed
  // client re-receives the live event at a NEW relay seq (assign_and_append
  // stamps every session-scoped emit; the durable record kept its own seq),
  // so the fabricated id differs from the payload-installed entry's id.
  // Content matching replaces that entry (keeping the installed id/seq —
  // the durable record is the timeline authority) instead of appending a
  // duplicate separator.
  _onAgentSwitch: (e, eventSeq) => {
    // Ordering boundary: land buffered text before the switch splice runs.
    flushCoalescedSync()
    if (isHistoryCoveredEvent(e.sessionId, eventSeq)) return
    set((s) => {
      if (!acceptsSessionTranscriptEvents(s.sessions[e.sessionId])) return {}
      const seq = typeof eventSeq === 'number' && Number.isFinite(eventSeq) ? eventSeq : nextSeq()
      const record: AgentSwitchRecord = {
        id: `switch:seq-${seq}`,
        fromConfigId: e.fromConfigId,
        toConfigId: e.toConfigId,
        newSessionId: e.newSessionId,
        summaryText: e.summaryText,
        timestamp: Date.now(),
        seq
      }
      const list = s.agentSwitches[e.sessionId] ?? []
      const idx = list.findIndex(
        (sw) =>
          sw.id === record.id ||
          (sw.toConfigId === record.toConfigId &&
            sw.newSessionId === record.newSessionId &&
            sw.summaryText === record.summaryText)
      )
      // Chain edge for the fold (CAP-8): the marker names its continuation.
      // A remote/shared-live client sees this event without having run
      // `switchAgent`, so the stamp lands here too — idempotent against the
      // orchestrating client's own stamp.
      const stampedIndex = stampSwitchContinuation(s, e.newSessionId, e.sessionId)
      if (idx !== -1) {
        // Idempotent upsert: the latest fields win, placement stays, and
        // the matched entry keeps its durable id/seq + arrival timestamp.
        const next = [...list]
        next[idx] = {
          ...list[idx],
          ...record,
          id: list[idx].id,
          timestamp: list[idx].timestamp,
          seq: list[idx].seq
        }
        return {
          agentSwitches: { ...s.agentSwitches, [e.sessionId]: next },
          sessionIndex: stampedIndex
        }
      }
      return {
        agentSwitches: {
          ...s.agentSwitches,
          [e.sessionId]: [...list, record].slice(-MAX_LIVE_TOOL_CALLS)
        },
        sessionIndex: stampedIndex
      }
    })
  }
})
