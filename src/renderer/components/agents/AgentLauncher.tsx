import { PersistenceKeys } from '@shared/types/persistence.types'
import type { Editor } from '@tiptap/core'
import { useIsPresent, useReducedMotion } from 'framer-motion'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BotProjectSelect } from '@/components/agents/launcher/bot-project-select'
import { EMPTY_COMMANDS, EMPTY_WORKTREES } from '@/components/agents/launcher/constants'
import { LauncherContextStrip } from '@/components/agents/launcher/context-strip'
import { type LaunchCheckout, launchChat } from '@/components/agents/launcher/launch-chat'
import { PHONE_CONTEXT_ROW_CLASS } from '@/components/agents/launcher/launcher-classes'
import {
  LAUNCHER_DISMISS_MS,
  LAUNCHER_DOCK_SLIDE_MS,
  LAUNCHER_EXIT_FADE_DELAY_MS,
  LAUNCHER_EXIT_FADE_MS
} from '@/components/agents/launcher/launcher-motion'
import { type LauncherTarget, useLauncherPlace } from '@/components/agents/launcher/launcher-target'
import { LauncherOverlayChrome } from '@/components/agents/launcher/overlay-chrome'
import {
  persistedIsolationMode,
  prepareLaunchWorktree
} from '@/components/agents/launcher/prepare-launch-worktree'
import { LauncherStatusBanners } from '@/components/agents/launcher/status-banners'
import { LauncherToolbar } from '@/components/agents/launcher/toolbar'
import { useAgentSignIn } from '@/components/agents/launcher/use-agent-sign-in'
import { useBaseBranchChoices } from '@/components/agents/launcher/use-base-branch-choices'
import { useLaunchWorkspace } from '@/components/agents/launcher/use-launch-workspace'
import { useLauncherExitAnim } from '@/components/agents/launcher/use-launcher-exit-anim'
import { useLauncherSelectorSource } from '@/components/agents/launcher/use-launcher-selector-source'
import {
  emptyPendingLauncherOptions,
  hasPendingLauncherOptions,
  type LauncherModelPick,
  launchPending,
  mergeRestoredPending,
  OPTIMISTIC_THOUGHT_LEVEL_ID,
  optimisticLauncherDisplay,
  optionsToPending,
  overlayPendingLauncherOptions,
  type PendingLauncherOptions,
  pendingWithModel,
  restoredLauncherOptions,
  restoredPermissionSelection
} from '@/components/agents/pending-launcher-options'
import { AttachmentPreviewGroup } from '@/components/chat/AttachmentPreviewGroup'
import { AsciiGlow } from '@/components/chat/ascii-glow/AsciiGlow'
import { appOwnedTempPaths, dedupeAttachmentBlocks } from '@/components/chat/chat-attachments'
import { composerOptionControls } from '@/components/chat/chat-input-bar-config'
import {
  COMPOSER_PHONE_CARD_CLASS,
  COMPOSER_PHONE_INPUT_MAX_HEIGHT,
  COMPOSER_PHONE_INPUT_MIN_HEIGHT,
  COMPOSER_PHONE_INPUT_ROW_CLASS,
  COMPOSER_PHONE_PLACEHOLDER,
  COMPOSER_TRAY_CLASS,
  useComposerToolbarMode
} from '@/components/chat/chat-layout'
import {
  CHAT_START_COLUMN_CLASS,
  CHAT_START_INPUT_MAX_HEIGHT,
  CHAT_START_INPUT_MIN_HEIGHT,
  CHAT_START_INPUT_ROW_CLASS,
  CHAT_START_PHONE_HERO_CLASS,
  CHAT_START_TOP_CLASS,
  ChatStartBottomSpacer,
  ChatStartHero
} from '@/components/chat/chat-start'
import {
  ChatComposerEditor,
  focusComposerFromRowPress
} from '@/components/chat/composer/ChatComposerEditor'
import {
  ComposerConnectorsButton,
  ComposerFootRow,
  ComposerRaised
} from '@/components/chat/composer/ComposerFoot'
import {
  blurComposerEditor,
  insertComposerTrigger
} from '@/components/chat/composer/insert-composer-trigger'
import { insertComposerTool } from '@/components/chat/composer/insert-pill'
import { useComposerConnectors } from '@/components/chat/composer/use-chat-connectors'
import { textWithAttachmentBlocks } from '@/components/chat/composer-send-blocks'
import { FileMentionMenu } from '@/components/chat/FileMentionMenu'
import { openNewChat } from '@/components/chat/new-chat/open-new-chat'
import { SlashCommandMenu, type SlashMenuHandle } from '@/components/chat/SlashCommandMenu'
import { SkillFilesProvider } from '@/components/chat/skill-file-links'
import { useChatComposer } from '@/components/chat/use-chat-composer'
import { useComposerAttachments } from '@/components/chat/use-composer-attachments'
import {
  useComposerCaretRestore,
  useComposerMentionSelect
} from '@/components/chat/use-composer-caret-restore'
import { useComposerMentions } from '@/components/chat/use-composer-mentions'
import { useComposerSendLock } from '@/components/chat/use-composer-send-lock'
import { Paperclip } from '@/components/icons'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import { useAcpRegistryCatalog } from '@/hooks/use-acp-registry-catalog'
import { useAgentSkills } from '@/hooks/use-agent-skills'
import { useAttachmentDropZone } from '@/hooks/use-attachment-drop-zone'
import { useDockClearance } from '@/hooks/use-dock-clearance'
import { useMentionRecents } from '@/hooks/use-mention-recents'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { useOskViewport } from '@/hooks/use-osk-viewport'
import { useResolvedSupportedAcpAgents } from '@/hooks/use-resolved-supported-acp-agents'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { engineBindingAvailability } from '@/lib/account-availability'
import type { ContentBlock, SessionConfigOption } from '@/lib/acp-api'
import { installSupportedAgent, isInstallable } from '@/lib/agents/agent-setup'
import { deriveAgentUpdates, deriveSpawnBasis } from '@/lib/agents/agent-update-utils'
import {
  cachedLastSelectedAgentId,
  holdLastSelectedAgentId,
  readLastSelectedAgentId,
  rememberLastSelectedAgent
} from '@/lib/agents/last-selected-agent'
import {
  hostPermissionModeId,
  type PermissionTierId,
  resolvePermissionSelection
} from '@/lib/agents/permission-tiers'
import {
  entryServesConfigId,
  findEntryForSavedId,
  manualBinaryConfig,
  pickDefaultConfiguredAgent,
  pickDefaultSupportedAgent,
  type SupportedAcpAgentEntry,
  type SupportedAcpAgentManualInstall
} from '@/lib/agents/supported-acp-agents'
import { dialogApi, persistenceApi } from '@/lib/api'
import { registerSessionTempFiles } from '@/lib/attachment-temp-cleanup'
import { agentForBot } from '@/lib/bot-agent'
import { pendingOptionsForBinding } from '@/lib/bot-model-binding'
import type { BotProjectChoice } from '@/lib/bot-placement'
import { type BotView, type EngineBinding, listBots } from '@/lib/bots-api'
import type { TermulToolId } from '@/lib/composer/termul-tools'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { type InitialRouteDecision, resolveInitialRoute } from '@/lib/model-pools-api'
import { isAutoPoolId } from '@/lib/routing-model'
import { platform as osPlatform } from '@/lib/tauri-os'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import { READ_ONLY_SERVER_REASON } from '@/lib/write-gate'
import { QUICK_CHAT_AGENT_CWD } from '@/stores/acp-reuse-keys'
import {
  type AcpSession,
  hasModelRelevantOptionsCache,
  persistComposerOptions,
  prepareChatKey,
  useAcpSession,
  useAcpStore
} from '@/stores/acp-store'
import { forgetBotProject, rememberBotProject } from '@/stores/bot-project-memory-store'
import { useProjectStore } from '@/stores/project-store'

/** Radix Select reserves the empty string: "no bot" needs a value. */
const NO_BOT = '__no_bot__'

/**
 * The bot's bound agent for the first frame: prefer its saved id before configs load.
 * A custom-pool bot has no static agent — its slot is resolved by the host route
 * decision — so it never falls back to the last-selected chat agent.
 */
function botConfigIdForLauncher(
  binding: EngineBinding,
  configs:
    | readonly { id: string; name: string; templateId?: string; command?: string }[]
    | undefined,
  lastSelected: string | null
): string {
  if (!isAutoPoolId(binding.poolId)) return ''
  const bound = binding.agentId?.trim()
  const list = configs ?? []
  if (bound && (list.length === 0 || list.some((config) => config.id === bound))) {
    return bound
  }
  return agentForBot(binding, list, lastSelected) ?? ''
}

interface BotRoutePreviewState {
  key: string
  status: 'ready' | 'error'
  decision?: InitialRouteDecision
  message?: string
  code?: string
}

/** Stable identity of the route-managed bot binding the preview resolved for. */
function botRoutePreviewKey(slug: string, binding: EngineBinding): string {
  return [
    slug,
    binding.kind,
    binding.poolId ?? '',
    binding.agentId ?? '',
    binding.providerId ?? '',
    binding.model ?? '',
    binding.thoughtLevel ?? '',
    binding.accountId ?? ''
  ].join('\u0000')
}

/** Project the host's route decision into the binding shape the preview uses. */
function initialRoutePreviewBinding(decision: InitialRouteDecision): EngineBinding {
  const providerId = decision.providerId?.trim() || null
  return {
    kind: providerId ? 'opencode-api' : 'acp',
    agentId: decision.agentId?.trim() || null,
    providerId,
    model: decision.modelId?.trim() || null,
    thoughtLevel: decision.thinkingLevel?.trim() || null,
    poolId: decision.poolId,
    accountId: decision.accountKey ?? null
  }
}

/**
 * A route-managed launch takes its model and thinking level from the host's
 * initial-route decision, never from the launcher's displayed option snapshot
 * (which may still belong to another slot/agent). Only user-owned non-route
 * options ride the pending payload.
 */
function routeManagedLaunchPending(
  pending: PendingLauncherOptions,
  configOptions: readonly { id: string; category?: string | null }[]
): PendingLauncherOptions {
  const routeOwnedOptionIds = new Set(
    configOptions
      .filter(
        (option) =>
          option.category === 'model' ||
          option.category === 'thought_level' ||
          option.id === 'model' ||
          option.id === 'thought_level'
      )
      .map((option) => option.id)
  )
  const configValues = Object.fromEntries(
    Object.entries(pending.configValues).filter(
      ([optionId]) => optionId !== OPTIMISTIC_THOUGHT_LEVEL_ID && !routeOwnedOptionIds.has(optionId)
    )
  )
  return {
    ...(pending.modeId ? { modeId: pending.modeId } : {}),
    ...(pending.permissionTier ? { permissionTier: pending.permissionTier } : {}),
    configValues
  }
}

import {
  modelValuesPatch,
  type OptionValues,
  peekComposerOptions,
  readComposerOptions,
  savedModelValues
} from '@/stores/acp-store/composer-options'
import { quickLauncherOnScreen } from '@/stores/quick-chat-store'
import { useWorktreePick } from '@/stores/shell-layout-store'
import { findPaneById, useWorkspaceStore } from '@/stores/workspace-store'

interface AgentLauncherProps {
  target: LauncherTarget
  className?: string
  /** Custom hero content (a Bot workspace shows the bot's avatar, name and SOUL). */
  hero?: ReactNode
  /** External hero action (starter prompt) hoisted into the composer. */
  seedText?: string
  /** Bump to apply `seedText` again even when the text is unchanged. */
  seedNonce?: number
}

/**
 * Agent launcher surface — hero + launch composer. Rendered as empty-pane
 * content, as the Ctrl+T overlay, or in the quick chat view for a new quick
 * chat; when a launch hands off to the chat it morphs its composer onto the
 * live ChatInputBar card, and when dismissed without a launch it fades in
 * place. No session exists until Send.
 */
export function AgentLauncher({
  target,
  className,
  hero,
  seedText,
  seedNonce
}: AgentLauncherProps): React.JSX.Element {
  const t = useT()
  const projects = useProjectStore((s) => s.projects)
  const [botProjectChoice, setBotProjectChoice] = useState<BotProjectChoice | null>(null)
  // Project, folder, pane and chat surface of this launcher, resolved once.
  const place = useLauncherPlace(target, botProjectChoice)
  const { paneId } = place
  const botLauncher = place.bot
  const [prompt, setPrompt] = useState('')
  const lastSeedNonceRef = useRef<number | undefined>(seedNonce)
  /** The bot this launch runs as; empty means a plain chat. */
  const [botSlug, setBotSlug] = useState('')
  const [bots, setBots] = useState<BotView[]>([])
  const [selectedConfigId, setSelectedConfigId] = useState(() => {
    // A Bot workspace launcher starts on the bot's bound agent, synchronously.
    // A stale binding stays empty (no first-item / last-chat fallback).
    if (target.kind === 'bot') {
      return (
        botConfigIdForLauncher(
          target.binding,
          useAcpStore.getState().agentConfigs,
          cachedLastSelectedAgentId()
        ) || ''
      )
    }
    return cachedLastSelectedAgentId() ?? ''
  })
  /**
   * Issue #907 (F1): the configId of the last EXPLICIT user pick
   * (`handleSelectAgent`), vs a restore/default at mount. Only an explicit
   * pick may persist a catalog-derived config and prewarm on web — the
   * discriminator the #840 no-auto-spawn guard needs. Cleared on unmount
   * with the component (never persisted; `rememberLastSelectedAgent` owns durable
   * selection).
   */
  const [userPickedConfigId, setUserPickedConfigId] = useState<string | null>(null)
  const [installingConfigId, setInstallingConfigId] = useState<string | null>(null)
  const [manualPath, setManualPath] = useState('')
  const [savingManualPath, setSavingManualPath] = useState(false)
  const [manualInstallOverride, setManualInstallOverride] =
    useState<SupportedAcpAgentManualInstall | null>(null)
  const [pendingOptions, setPendingOptions] = useState<PendingLauncherOptions>(() => {
    if (target.kind === 'bot') return emptyPendingLauncherOptions()
    // A cached last pick paints the first frame without waiting for storage.
    const saved = peekComposerOptions(selectedConfigId)
    if (!saved) return emptyPendingLauncherOptions()
    const restoredMode = restoredPermissionSelection({
      savedModeId: saved.modeId,
      modes: null
    })
    return {
      ...(saved.modelId ? { modelId: saved.modelId } : {}),
      ...(restoredMode.modeId ? { modeId: restoredMode.modeId } : {}),
      ...(restoredMode.permissionTier ? { permissionTier: restoredMode.permissionTier } : {}),
      configValues: { ...(saved.configValues ?? {}) }
    }
  })
  // Custom-pool bot preview: the host's current initial-route decision (the
  // same service launch uses) drives the first frame's agent/model/effort.
  const [botRoutePreview, setBotRoutePreview] = useState<BotRoutePreviewState | null>(null)
  // Bot workspace: once the user picks an agent or option here, the bot's
  // saved binding stops re-seeding the composer. Keyed by bot slug so switching
  // bots starts from the new bot's binding on the first frame.
  const botUserPickedAgentForRef = useRef<string | null>(null)
  const botUserPickedOptionsForRef = useRef<string | null>(null)
  const launchInFlightRef = useRef(false)
  // Which launch owns the in-flight flag: a launch releases it only while it
  // is still the latest, so an earlier launch finishing late cannot clear a
  // newer one's guard.
  const launchGenerationRef = useRef(0)
  // Set once the latest launch reset the composer and opened its chat tab.
  const launchHandedOffRef = useRef(false)
  const menuRef = useRef<SlashMenuHandle>(null)
  const editorRef = useRef<Editor | null>(null)
  // Set when an agent pick happens INSIDE the open selector popover (the only
  // place picks originate): the editor must not take focus while that popover
  // is open — Radix dismisses a popover the moment focus moves outside its
  // content, which would close the menu on every provider switch. The intent
  // is consumed by `handleSelectorCloseAutoFocus` once the popover finishes
  // closing.
  const deferEditorFocusRef = useRef(false)
  // A model chosen together with its agent in the model selector. The restore
  // effect for the new agent applies it over the saved options, so a saved
  // model does not replace the user's pick.
  const pendingPickRef = useRef<(LauncherModelPick & { configId: string }) | null>(null)
  const composerInputRef = useRef<HTMLElement | null>(null)
  const { scheduleRestoreCaret } = useComposerCaretRestore(editorRef)

  // Launcher→chat handoff: while the AnimatePresence boundary in PaneContent
  // holds this unmounting launcher for the exit window, the hero dissolves
  // upward and the composer card FLIP-morphs onto the real ChatInputBar card
  // that just mounted in this pane (measured by rect, not by constants) — the
  // launcher's own delayed root fade then crossfades the dove card into the
  // live composer. When the launcher is dismissed WITHOUT a launch (Escape /
  // close, or a non-chat tab taking over the pane) nothing morphs: it fades
  // in place. Outside a presence boundary `useIsPresent` stays true, so none
  // of this runs.
  const isPresent = useIsPresent()
  const isExiting = !isPresent
  const reducedMotion = useReducedMotion() ?? false
  const rootRef = useRef<HTMLDivElement | null>(null)
  const composerCardRef = useRef<HTMLDivElement | null>(null)

  // Warm the lazily-loaded chat chunk so the real ChatInputBar exists by the
  // time a launch handoff measures it — otherwise the Suspense skeleton
  // stands in and the morph falls back to the constant dock estimate.
  useEffect(() => {
    void import('@/components/chat/AgentChatPanel')
  }, [])

  // Exit classification needs the pane's active tab BEFORE vs AT the exit:
  // a fresh agent-chat tab becoming active means launch.
  const paneLeaf = useWorkspaceStore((s) => {
    const node = paneId ? findPaneById(s.root, paneId) : null
    return node?.type === 'leaf' ? node : null
  })
  const isOverlayLauncher = useWorkspaceStore(
    (s) => paneId !== undefined && s.agentLauncherPaneId === paneId
  )
  const prevActiveTabIdRef = useRef<string | null | undefined>(paneLeaf?.activeTabId)
  // `hideAgentLauncher` clears agentLauncherPaneId in the same commit the
  // exit starts, so `isOverlayLauncher` already reads false in the exiting
  // render — keep the overlay chrome (backdrop + close) this instance was
  // mounted with through the whole exit.
  const overlayVariantRef = useRef(isOverlayLauncher)
  useEffect(() => {
    if (isPresent) {
      prevActiveTabIdRef.current = paneLeaf?.activeTabId ?? null
      overlayVariantRef.current = isOverlayLauncher
    }
  }, [isPresent, paneLeaf, isOverlayLauncher])
  const showOverlayChrome = isOverlayLauncher || (isExiting && overlayVariantRef.current)

  const exitAnim = useLauncherExitAnim({
    isPresent,
    isExiting,
    reducedMotion,
    paneLeaf,
    rootRef,
    composerCardRef,
    launchInFlightRef,
    prevActiveTabIdRef,
    chatHostSelector: place.chatHostSelector
  })

  const acpConfigs = useAcpStore((s) => s.agentConfigs)
  const availability = useAccountAvailability()
  const accountSnapshot = availability.loaded ? availability.snapshot : null
  const botRouteManaged = Boolean(botLauncher && !isAutoPoolId(botLauncher.binding.poolId))
  const botRouteKey =
    botLauncher && botRouteManaged
      ? botRoutePreviewKey(botLauncher.slug, botLauncher.binding)
      : null
  const botRouteBinding = botLauncher?.binding
  useEffect(() => {
    if (!botRouteManaged || !botRouteBinding || !botRouteKey) {
      setBotRoutePreview(null)
      return
    }
    let alive = true
    const key = botRouteKey
    void resolveInitialRoute(botRouteBinding).then((outcome) => {
      if (!alive) return
      if (outcome.ok && outcome.data) {
        setBotRoutePreview({ key, status: 'ready', decision: outcome.data })
        return
      }
      setBotRoutePreview({
        key,
        status: 'error',
        message: outcome.message ?? 'Check the routing pool and its available accounts.',
        code: outcome.code
      })
    })
    return () => {
      alive = false
    }
  }, [botRouteManaged, botRouteBinding, botRouteKey])
  // A state from another binding/bot is stale on the first render after a
  // switch: treat it as still resolving, never paint the previous bot's slot.
  const botRoute = botRouteManaged && botRoutePreview?.key === botRouteKey ? botRoutePreview : null
  const botRouteStatus = botRouteManaged ? (botRoute?.status ?? 'resolving') : null
  const botRouteDecision = botRoute?.status === 'ready' ? botRoute.decision : undefined
  const botRouteBindingPreview = useMemo(
    () => (botRouteDecision ? initialRoutePreviewBinding(botRouteDecision) : null),
    [botRouteDecision]
  )
  const effectiveBotBinding = botLauncher
    ? botRouteManaged
      ? botRouteBindingPreview
      : botLauncher.binding
    : null
  // Bot mode follows the bound agent synchronously (derived, never an effect
  // swap): the first frame and a bot switch never flash the default engine.
  // A custom-pool bot has no static agent; it only shows the host-resolved one.
  const botBoundConfigId = botLauncher
    ? botRouteManaged
      ? (botRouteBindingPreview?.agentId?.trim() ?? '')
      : botConfigIdForLauncher(botLauncher.binding, acpConfigs, cachedLastSelectedAgentId())
    : ''
  const effectiveSelectedConfigId = botLauncher
    ? botRouteManaged
      ? botBoundConfigId
      : botUserPickedAgentForRef.current === botLauncher.slug
        ? selectedConfigId
        : botBoundConfigId
    : selectedConfigId
  const botRouteUnavailable = botRouteManaged && botRouteStatus === 'error'
  const botBindingUnavailable = Boolean(
    botLauncher &&
      (botRouteUnavailable ||
        (!botRouteManaged &&
          !engineBindingAvailability(botLauncher.binding, accountSnapshot, acpConfigs).available))
  )
  const saveAgentConfig = useAcpStore((s) => s.saveAgentConfig)
  const { projectId: activeProjectId, project: activeProject, projectRoot } = place
  const projectLabel = activeProject?.name ?? 'this folder'
  const projectIsGitRepo = Boolean(activeProject?.isGitRepo)
  const projectGitBranch = activeProject?.gitBranch ?? null
  // CAP-2: isolation mode + base-branch picker. Worktree mode requires a git
  // repo; the selector is hidden on non-repo projects. CAP — Web worktree
  // parity: the worktree mutation routes ship over HTTP (`web/worktree_api.rs`)
  // so the launcher's worktree mode picker is no longer gated on `isTauriContext()`
  // alone. The write routes (`/worktree/create` etc.) are loopback-guarded
  // (`check_local_only`), so the picker is gated on the server's advertised
  // write-admission (`useServerAdmitsRemoteWrites`, primed from `GET /health`)
  // — the desktop (always local) and a web client whose server admits its
  // writes (e.g. standalone `termul-server --allow-remote-writes` behind a
  // Cloudflare tunnel, or a loopback browser) see it; a web client whose
  // server denies writes (desktop shared-live, or a non-loopback peer without
  // the opt-in) does not, avoiding a picker that would fail `FORBIDDEN` at
  // launch. The hook subscribes to the cache so the picker re-renders when the
  // boot fetch resolves.
  // CAP-15 / AD-9: the picker itself is no longer hidden on such a server —
  // the strip stays mounted for any git project and shows "New worktree"
  // disabled with the read-only reason. `canUseWorktree` still gates every
  // functional path, so a read-only server can never enter worktree mode.
  const serverAdmitsWrites = useServerAdmitsRemoteWrites()
  const canUseWorktree = projectIsGitRepo && serverAdmitsWrites
  // Workspace chip (Current checkout / Existing / New worktree); it only reads the pick.
  // A Bot placement starts on its resolved working copy (a session's worktree
  // or a project's workspace pick); a plain pane keeps its workspace pick.
  const worktreePick = useWorktreePick(activeProjectId ?? '')
  const launchPick = place.bot ? (place.botPlacement?.worktreePath ?? null) : worktreePick
  // A Bot session already verified by resolveBotSessionAssociation may live in
  // a registered external worktree; keep that result as the launch cwd source
  // instead of re-filtering it as a new placement pick.
  const verifiedSessionWorktreeId =
    place.bot && place.botPlacement?.source === 'session' && place.botPlacement.kind === 'worktree'
      ? (place.botPlacement.worktreeId ?? null)
      : null
  const workspace = useLaunchWorkspace(activeProject, launchPick, {
    verifiedSessionWorktreeId
  })
  const { isolationMode, setIsolationMode, existingWorktreeId } = workspace
  const [baseBranch, setBaseBranch] = useState<string | null>(null)
  const handleBotProjectSelect = useCallback(
    (projectId: string | null) => {
      const bot = place.bot
      if (!bot) return
      setBaseBranch(null)
      if (projectId === null) {
        setBotProjectChoice({ kind: 'bot-root' })
        forgetBotProject(bot.slug)
        return
      }
      const project = projects.find(
        (candidate) =>
          candidate.id === projectId &&
          candidate.isArchived !== true &&
          Boolean(candidate.path?.trim())
      )
      if (!project?.path) return
      setBotProjectChoice({ kind: 'project', projectId })
      rememberBotProject(bot.slug, { id: project.id, path: project.path.trim() })
    },
    [place.bot, projects]
  )
  // CAP-2 base-branch picker: default base, local branches, fallbacks.
  const { baseBranchInfo, branches, baseOptions } = useBaseBranchChoices({
    projectRoot,
    canUseWorktree,
    projectGitBranch,
    isolationMode,
    baseBranch,
    setBaseBranch
  })
  const [worktreeCreating, setWorktreeCreating] = useState(false)

  const botLauncherSlug = botLauncher?.slug
  const quickLauncher = place.quick
  useEffect(() => {
    if (botLauncherSlug || quickLauncher) {
      setBots([])
      setBotSlug('')
      return
    }
    let alive = true
    void listBots().then((outcome) => {
      if (alive && outcome.ok) setBots(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [botLauncherSlug, quickLauncher])
  // New chat inside the exit window restores this exiting instance. When its
  // last launch already handed off to a chat tab, that launch can still hold
  // the in-flight flag (a claimed warm session holds it until the first turn
  // ends) and its worktree progress, which would make the re-shown launcher
  // ignore Enter. Start a new generation so the old launch stops touching
  // either. A launch that has not handed off keeps its guard.
  const wasPresentRef = useRef(isPresent)
  useEffect(() => {
    if (isPresent && !wasPresentRef.current && launchHandedOffRef.current) {
      launchGenerationRef.current += 1
      launchHandedOffRef.current = false
      launchInFlightRef.current = false
      setWorktreeCreating(false)
    }
    wasPresentRef.current = isPresent
  }, [isPresent])
  // Skills live at {project.path}/.agents/skills/ which is gitignored and
  // excluded from worktree symlinks, so resolve against the main project root
  // — not the worktree CWD which has no .agents/skills/.
  const skillsRoot = place.skillsRoot
  const launcherBotSlug = place.quick ? undefined : (place.bot?.slug ?? (botSlug || undefined))
  const launcherSkillsRoot = place.bot ? undefined : skillsRoot
  const connectors = useComposerConnectors(launcherBotSlug ?? null)
  const { skills } = useAgentSkills(launcherSkillsRoot, launcherBotSlug)
  const supportedAgents = useResolvedSupportedAcpAgents(acpConfigs)
  const { usingRemoteRegistry, activeRegistry, remoteRegistry } = useAcpRegistryCatalog()

  // Per-agent Update Check (see CONTEXT.md): drift between each agent's spawn
  // version and the target registry — the applied registry when opted in,
  // otherwise the advisory Remote Snapshot. Badge count = version bumps only.
  const agentUpdates = useMemo(() => {
    const target = usingRemoteRegistry ? activeRegistry : remoteRegistry
    if (target.length === 0) return []
    return deriveAgentUpdates({
      registry: target,
      spawnBasis: deriveSpawnBasis(supportedAgents)
    })
  }, [usingRemoteRegistry, activeRegistry, remoteRegistry, supportedAgents])

  // Agent ids with drift, for the entrance picker's per-row marker.
  const updateAgentIds = useMemo(
    () => new Set(agentUpdates.map((update) => update.agentId)),
    [agentUpdates]
  )

  const selectedEntry = useMemo(() => {
    const chosen = effectiveSelectedConfigId
      ? findEntryForSavedId(supportedAgents, effectiveSelectedConfigId)
      : undefined
    if (botLauncher) return chosen ?? null
    return chosen ?? pickDefaultSupportedAgent(supportedAgents) ?? supportedAgents[0] ?? null
  }, [supportedAgents, effectiveSelectedConfigId, botLauncher])

  const manualInstallContext =
    selectedEntry?.manualInstall ??
    (selectedEntry?.status === 'install-required' ? manualInstallOverride : null)
  const selectedConfig = selectedEntry?.config ?? null
  const selectedInstall = selectedEntry?.install ?? null
  const activeConfigId = selectedConfig?.id ?? ''
  // A bot workspace launcher uses its own bot-scoped warm-pool key (the bot's
  // instructions live on the session, never on a shared project pool). A quick
  // chat prepares a quick draft under its fixed non-project key.
  const prepareCwd = place.quick ? QUICK_CHAT_AGENT_CWD : projectRoot
  const preparedKey =
    activeConfigId && prepareCwd
      ? prepareChatKey(activeConfigId, prepareCwd, undefined, place.bot?.slug)
      : null
  const preparedSessionId = useAcpStore((s) =>
    preparedKey ? (s.preparedSessions[preparedKey] ?? null) : null
  )
  const isPreparing = useAcpStore((s) =>
    preparedKey ? Boolean(s.preparingChatKeys[preparedKey]) : false
  )
  const prepareError = useAcpStore((s) =>
    preparedKey ? (s.prepareChatErrors[preparedKey] ?? null) : null
  )
  // Headless ACP auth (spec-acp-terminal-auth): the URL the live agent tried
  // to open via the host's browser-open shim is surfaced globally by
  // BrowserAuthDialogHost (mounted in both app roots) — the launcher no
  // longer owns the dialog.
  const cachedOptions = useAcpStore((s) =>
    activeConfigId ? (s.agentOptionsCache[activeConfigId] ?? null) : null
  )
  const draftSession = useAcpSession(preparedSessionId)
  const promptCaps = useAcpStore((s) =>
    draftSession?.agentId
      ? s.agents?.[draftSession.agentId]?.capabilities?.promptCapabilities
      : undefined
  )
  const imageCapable = Boolean(promptCaps?.image)
  const embedCapable = Boolean(promptCaps?.embeddedContext)
  const composerDisabled =
    Boolean(installingConfigId) ||
    savingManualPath ||
    (!botRouteManaged && selectedEntry?.status !== 'ready') ||
    botBindingUnavailable
  const { locked: launchLocked, hold: holdComposer } = useComposerSendLock()
  const composerLocked = composerDisabled || launchLocked
  const {
    attachments,
    addFiles,
    addPaths,
    pickFiles,
    handlePaste,
    removeAttachment,
    clearAttachments,
    canPick,
    canPickImages,
    canDropPaste
  } = useComposerAttachments({ imageCapable, embedCapable, disabled: composerLocked })
  const addHandle = useMemo(
    () => ({
      canPick,
      canPickImages,
      pickFiles,
      insertTrigger: (trigger: '@' | '/') => insertComposerTrigger(editorRef.current, trigger),
      blurEditor: () => blurComposerEditor(editorRef.current),
      focusEditor: () => editorRef.current?.commands.focus(undefined, { scrollIntoView: false }),
      insertTool: (id: TermulToolId) => insertComposerTool(editorRef.current, id)
    }),
    [canPick, canPickImages, pickFiles]
  )
  // Drag feedback for the attachment drop zone (shared with ChatInputBar):
  // depth-counted dragenter/dragleave pairs; the overlay render stays local.
  const { dragActive, dropProps } = useAttachmentDropZone({ canDropPaste, addFiles, addPaths })
  const { recents: mentionRecents, pushRecent: pushMentionRecent } = useMentionRecents(
    activeProjectId,
    projectRoot
  )
  const mentions = useComposerMentions({
    rootPath: projectRoot,
    projectId: activeProjectId,
    disabled: composerDisabled,
    recents: mentionRecents,
    onStageFileRef: (m) => {
      pushMentionRecent(m)
    }
  })
  const commands = useAcpStore((s) =>
    preparedSessionId ? (s.commands[preparedSessionId] ?? EMPTY_COMMANDS) : EMPTY_COMMANDS
  )

  // Live session wins; otherwise paint last-known options (stale-while-revalidate),
  // then overlay any launcher selections made before the session is live.
  const baseConfigOptions = draftSession?.configOptions ?? cachedOptions?.configOptions ?? []
  const baseModels = draftSession?.models ?? cachedOptions?.models ?? null
  const baseModes = draftSession?.modes ?? cachedOptions?.modes ?? null
  // Bot binding options are derived synchronously (never seeded by a delayed
  // effect) so the first frame already shows the bot's model and effort.
  const botOptionsPicked = Boolean(
    botLauncher && botUserPickedOptionsForRef.current === botLauncher.slug
  )
  const botBindingPending = useMemo(() => {
    if (!botLauncher || !effectiveBotBinding || botOptionsPicked) return null
    const pending = pendingOptionsForBinding(effectiveBotBinding, baseConfigOptions)
    return {
      ...(pending.modelId ? { modelId: pending.modelId } : {}),
      configValues: pending.configValues
    } satisfies PendingLauncherOptions
  }, [botLauncher, effectiveBotBinding, baseConfigOptions, botOptionsPicked])
  const effectivePendingOptions = useMemo<PendingLauncherOptions>(
    () => botBindingPending ?? pendingOptions,
    [botBindingPending, pendingOptions]
  )
  // The displayed permission tier: a pending pick wins over the live/cached
  // session state; a pending plan/native mode pick clears the host override.
  const effectiveHostPermissionTier: PermissionTierId | undefined =
    effectivePendingOptions.permissionTier ??
    (effectivePendingOptions.modeId ? undefined : draftSession?.hostPermissionTier)
  const effectiveHostFullAccess = effectiveHostPermissionTier === 'full-access'
  const optimisticThoughtLevel =
    (!botOptionsPicked && effectiveBotBinding
      ? effectiveBotBinding.thoughtLevel?.trim()
      : undefined) || effectivePendingOptions.configValues[OPTIMISTIC_THOUGHT_LEVEL_ID]
  const optimisticModelId = effectivePendingOptions.modelId
  // A route-managed bot has an authoritative model id from the host decision.
  // Paint it optimistically when the target agent's options cache is cold (or
  // lacks that model) so the preview never falls back to another agent's model.
  const routeDisplayConfigOptions = useMemo<SessionConfigOption[]>(() => {
    const routeModelId =
      botRouteManaged && !botOptionsPicked ? (effectiveBotBinding?.model?.trim() ?? '') : ''
    if (!routeModelId) return baseConfigOptions
    const hasModelOption = baseConfigOptions.some(
      (option) => option.category === 'model' || option.id === 'model'
    )
    if (hasModelOption) return baseConfigOptions
    const offeredByNativeModels =
      baseModels?.availableModels?.some((model) => model.modelId === routeModelId) ?? false
    if (offeredByNativeModels) return baseConfigOptions
    const label = baseModels?.availableModels?.find((model) => model.modelId === routeModelId)?.name
    return [
      ...baseConfigOptions,
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: routeModelId,
        options: [{ value: routeModelId, name: label ?? routeModelId }]
      }
    ]
  }, [botRouteManaged, baseConfigOptions, baseModels, botOptionsPicked, effectiveBotBinding])
  const displayBase = useMemo(
    () =>
      optimisticLauncherDisplay({
        models: baseModels,
        configOptions: routeDisplayConfigOptions,
        modelId: optimisticModelId,
        thoughtLevel: optimisticThoughtLevel
      }),
    [baseModels, routeDisplayConfigOptions, optimisticModelId, optimisticThoughtLevel]
  )
  const {
    models: effectiveModels,
    modes: effectiveModes,
    configOptions: effectiveConfigOptions
  } = useMemo(
    () =>
      overlayPendingLauncherOptions({
        models: displayBase.models,
        modes: baseModes,
        configOptions: displayBase.configOptions,
        pending: effectivePendingOptions
      }),
    [displayBase, baseModes, effectivePendingOptions]
  )
  const hasCachedModels = hasModelRelevantOptionsCache(cachedOptions)
  const hasCachedOptions = Boolean(cachedOptions)
  // Cached options and optimistic pending values are interactive immediately;
  // never show connecting chrome while the real options are still loading.
  const optionsInteractive = Boolean(
    draftSession || hasCachedOptions || hasPendingLauncherOptions(effectivePendingOptions)
  )

  const {
    modelOption,
    modelSource,
    thoughtLevel,
    fastMode,
    modelConfig,
    genericOptions: nonFastGenericOptions
  } = composerOptionControls({
    models: effectiveModels,
    modes: effectiveModes,
    configOptions: effectiveConfigOptions
  })
  const showModelLoading =
    !prepareError && isPreparing && !draftSession && !hasCachedModels && !modelOption
  const modePreviewSession = useMemo((): AcpSession | null => {
    const permission = {
      hostPermissionTier: effectiveHostPermissionTier,
      hostFullAccess: effectiveHostFullAccess
    }
    if (draftSession) {
      return {
        ...draftSession,
        modes: effectiveModes ?? draftSession.modes,
        models: effectiveModels,
        configOptions: effectiveConfigOptions,
        ...permission
      }
    }
    if (!effectiveModes) return null
    return {
      id: 'options-cache-preview',
      agentId: '',
      cwd: projectRoot ?? '',
      projectId: activeProjectId ?? '',
      status: 'initializing',
      title: null,
      activeTurn: false,
      openTurnId: null,
      modes: effectiveModes,
      models: effectiveModels,
      configOptions: effectiveConfigOptions,
      lastError: null,
      createdAt: cachedOptions?.updatedAt ?? 0,
      ...permission
    }
  }, [
    draftSession,
    effectiveModes,
    projectRoot,
    activeProjectId,
    effectiveModels,
    effectiveConfigOptions,
    cachedOptions?.updatedAt,
    effectiveHostPermissionTier,
    effectiveHostFullAccess
  ])
  // Persist the in-progress launch prompt per project (same lifecycle as the
  // chat composer's session draft, ChatInputBar): hydrate on mount/project
  // change, debounced write on change, delete when empty, flush on unmount.
  // An accidental Escape/backdrop dismiss must not cost the user their text.
  // The launch path clears `prompt` before unmount, so the persisted draft is
  // deleted by the empty-value branch — a sent launch never lingers. Restored
  // text is taken as-is: skill/file tokens it may carry are validated at
  // launch (buildPromptParts toasts on a missing path), matching the chat.
  const launchDraftKey = place.bot
    ? PersistenceKeys.lastLaunchDraft(`bot:${place.bot.slug}`)
    : activeProjectId
      ? PersistenceKeys.lastLaunchDraft(activeProjectId)
      : null
  const launchDraftHydratedRef = useRef(false)
  const launchDraftValueRef = useRef(prompt)
  launchDraftValueRef.current = prompt
  useEffect(() => {
    if (seedNonce === undefined || seedNonce === lastSeedNonceRef.current) return
    lastSeedNonceRef.current = seedNonce
    const next = seedText ?? ''
    launchDraftValueRef.current = next
    setPrompt(next)
  }, [seedNonce, seedText])
  const previousLaunchDraftKeyRef = useRef(launchDraftKey)
  useEffect(() => {
    const previousKey = previousLaunchDraftKeyRef.current
    previousLaunchDraftKeyRef.current = launchDraftKey
    if (!launchDraftKey) {
      launchDraftHydratedRef.current = true
      return
    }
    let cancelled = false
    const firstHydration = !launchDraftHydratedRef.current
    launchDraftHydratedRef.current = false
    // A switch from one project to another drops the old project's prompt
    // here (the unmount flush has already saved it under the old key). Left in
    // place, it would show in this project's composer, be saved under this
    // project's key, and its canvas pills would resolve against this canvas.
    if (previousKey !== null && previousKey !== launchDraftKey && launchDraftValueRef.current) {
      void logFrontendError({
        level: 'info',
        source: 'AgentLauncher.launchDraft',
        message: 'cleared the previous project launch prompt on a project switch'
      })
      launchDraftValueRef.current = ''
      setPrompt('')
    }
    void (async () => {
      try {
        const result = await persistenceApi.read<string>(launchDraftKey)
        if (cancelled) return
        const saved = result.success && typeof result.data === 'string' ? result.data : ''
        // First hydration only fills an untouched composer — a starter pick or
        // typing may land while the read is in flight. A project switch
        // replaces the prompt, like a chat session switch does.
        if (saved && (firstHydration || launchDraftValueRef.current === '')) {
          setPrompt(saved)
        }
      } catch {
        // Storage unavailable/corrupt — degrade to empty (no UI crash).
      } finally {
        if (!cancelled) launchDraftHydratedRef.current = true
      }
    })()
    return () => {
      cancelled = true
    }
  }, [launchDraftKey])
  useEffect(() => {
    if (!launchDraftKey) return
    if (!launchDraftHydratedRef.current) return
    if (!prompt) {
      void persistenceApi.delete(launchDraftKey).catch(() => {})
      return
    }
    const handle = setTimeout(() => {
      void persistenceApi.writeDebounced(launchDraftKey, prompt).catch(() => {})
    }, 400)
    return () => clearTimeout(handle)
  }, [prompt, launchDraftKey])
  useEffect(() => {
    return () => {
      if (!launchDraftKey) return
      const latest = launchDraftValueRef.current
      if (!latest) return
      void persistenceApi.write(launchDraftKey, latest).catch(() => {})
    }
  }, [launchDraftKey])

  // Composer-selection persistence is delegated to the store's
  // `persistComposerOptions` helper, which serializes per-key mutations so
  // concurrent calls (e.g. model + mode in the same tick) can't overwrite
  // each other. The launcher persists explicit choices even when they are
  // applied to a prepared warm session; store setters skip persistence for
  // implicit warm-session defaults.
  // The three ACP setters below are declared before `useChatComposer` so the
  // shared hook can pass them as `onSetConfig`/`onSetMode`/`onSetModel` without
  // a temporal-dead-zone reference (the hook captures them at call time).
  // The newest pre-session model pick and the agent it was made on: a pick
  // whose saved-record read finishes after a newer pick or an agent change
  // is dropped.
  const modelPickSeqRef = useRef(0)
  const activeConfigIdRef = useRef(activeConfigId)
  activeConfigIdRef.current = activeConfigId
  // A model pick: the model, then its values (`values`: a favorite's
  // snapshot, else the values saved for that model).
  const handleSetModel = useCallback(
    async (valueId: string, values?: OptionValues) => {
      if (modelSource !== 'models' && !modelOption) {
        throw new Error('No model option is available for this session')
      }
      const modelConfigId = modelSource === 'config' ? (modelOption?.id ?? null) : null
      const remember = (): void => {
        if (!activeConfigId || botLauncher) return
        persistComposerOptions(activeConfigId, {
          modelId: valueId,
          ...(modelConfigId ? { configValues: { [modelConfigId]: valueId } } : {}),
          ...(values ? modelValuesPatch(valueId, values, effectiveConfigOptions) : {})
        })
      }
      // Every pick, pre-session or not, outdates a pre-session read in flight.
      const seq = ++modelPickSeqRef.current
      if (!preparedSessionId) {
        const restore =
          values ??
          savedModelValues(
            activeConfigId ? await readComposerOptions(activeConfigId) : null,
            valueId
          )
        if (seq !== modelPickSeqRef.current || activeConfigIdRef.current !== activeConfigId) return
        if (botLauncher) botUserPickedOptionsForRef.current = botLauncher.slug
        setPendingOptions(
          pendingWithModel(
            effectivePendingOptions,
            valueId,
            restore,
            modelConfigId,
            effectiveConfigOptions
          )
        )
        remember()
        return
      }
      try {
        await useAcpStore.getState().pickModel(preparedSessionId, valueId, values)
      } catch (err) {
        toast.error(`Failed to set model: ${String(err)}`)
        throw err
      }
      // The store skips persistence for warm-session defaults. An explicit
      // pick on the prepared session still has to be remembered for the next
      // new chat.
      remember()
    },
    [
      modelOption,
      modelSource,
      preparedSessionId,
      activeConfigId,
      effectiveConfigOptions,
      effectivePendingOptions,
      botLauncher
    ]
  )

  const handleSetConfig = useCallback(
    async (configId: string, valueId: string | boolean) => {
      if (modelSource === 'config' && configId === modelOption?.id && typeof valueId === 'string') {
        await handleSetModel(valueId)
        return
      }
      const stored = typeof valueId === 'boolean' ? (valueId ? 'true' : 'false') : valueId
      // A value belongs to the model on screen: that model brings it back.
      const remember = (): void => {
        if (!activeConfigId || botLauncher) return
        const shownModel =
          typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : null
        persistComposerOptions(activeConfigId, {
          configValues: { [configId]: stored },
          ...modelValuesPatch(shownModel, { [configId]: stored }, effectiveConfigOptions)
        })
      }
      if (!preparedSessionId) {
        if (botLauncher) botUserPickedOptionsForRef.current = botLauncher.slug
        setPendingOptions({
          ...effectivePendingOptions,
          configValues: { ...effectivePendingOptions.configValues, [configId]: stored }
        })
        remember()
        return
      }
      try {
        await useAcpStore.getState().setConfigOption(preparedSessionId, configId, valueId)
      } catch (err) {
        toast.error(`Failed to set option: ${String(err)}`)
        throw err
      }
      remember()
    },
    [
      preparedSessionId,
      activeConfigId,
      modelOption,
      modelSource,
      handleSetModel,
      effectiveConfigOptions,
      effectivePendingOptions,
      botLauncher
    ]
  )

  const handleSetMode = useCallback(
    async (modeId: string) => {
      if (!preparedSessionId) {
        if (botLauncher) botUserPickedOptionsForRef.current = botLauncher.slug
        const selection = resolvePermissionSelection(effectiveModes?.availableModes ?? [], modeId)
        const permissionTier = selection?.kind === 'tier' ? selection.tier : undefined
        const nativeModeId =
          selection?.kind === 'tier'
            ? undefined
            : selection?.kind === 'plan'
              ? selection.rawModeId
              : modeId
        setPendingOptions({
          ...effectivePendingOptions,
          permissionTier,
          modeId: nativeModeId
        })
        if (activeConfigId && !botLauncher) {
          persistComposerOptions(activeConfigId, {
            modeId: permissionTier ? hostPermissionModeId(permissionTier) : nativeModeId
          })
        }
        return
      }
      try {
        await useAcpStore.getState().setMode(preparedSessionId, modeId)
      } catch (err) {
        toast.error(`Failed to set agent: ${String(err)}`)
        throw err
      }
    },
    [preparedSessionId, activeConfigId, effectivePendingOptions, effectiveModes, botLauncher]
  )

  // Mention-menu wiring (was in `useComposerTextarea`, now inlined — the
  // textarea is gone; the editor's `onCaretChange` feeds `mentions.update` on
  // natural typing, and `handleSelect`/`onMentionSelect` feed it on
  // programmatic splices).
  const mentionMenuRef = mentions.menuRef
  const resetMentions = mentions.reset
  const onMentionSelect = useComposerMentionSelect({
    value: prompt,
    setValue: setPrompt,
    editorRef,
    mentions,
    scheduleRestoreCaret
  })

  const {
    slashOpen,
    slashSections,
    skillPathsRef,
    hasCommandToken,
    handleSelect,
    onSlashOrMentionKeyDown,
    buildPromptParts,
    conversationContexts
  } = useChatComposer({
    value: prompt,
    setValue: setPrompt,
    editorRef,
    slashMenuRef: menuRef,
    commands,
    configOptions: optionsInteractive ? effectiveConfigOptions : [],
    modes: optionsInteractive ? effectiveModes : null,
    skills,
    disabled: composerDisabled,
    onSetConfig: handleSetConfig,
    onSetMode: handleSetMode,
    onSetModel: handleSetModel,
    modelOption,
    modelSource: modelSource ?? undefined,
    mentions,
    projectId: activeProjectId,
    scheduleRestoreCaret
  })
  const mentionMenuOpen = mentions.menuOpen && !composerLocked && !slashOpen

  // Bot workspace launcher: reset the local override when switching to another
  // bot, so the new bot starts clean on its own binding before any pick.
  const previousBotLauncherSlugRef = useRef<string | undefined>(botLauncherSlug)
  useEffect(() => {
    const previous = previousBotLauncherSlugRef.current
    previousBotLauncherSlugRef.current = botLauncherSlug
    if (previous === botLauncherSlug) return
    botUserPickedAgentForRef.current = null
    botUserPickedOptionsForRef.current = null
    setPendingOptions(emptyPendingLauncherOptions())
    setBotProjectChoice(null)
  }, [botLauncherSlug])

  // Restore persisted composer selections for the current agent on mount and
  // on agent change. Seeds `pendingOptions` (the model, then that model's
  // values, then the mode) + `isolationMode`/`baseBranch` (worktree) so the
  // next chat starts with the user's last pick. Fallbacks: drop selections no
  // longer advertised by the agent; fall back to 'current' when worktree is no
  // longer available; fall back to defaultBase when baseBranch is no longer in
  // the branch list. Options may not be loaded yet on first run (cache miss +
  // prepareChat in flight): saved values are then kept, and the live session
  // skips what it does not advertise (`applyPendingLauncherOptions`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run on agent change only; options/branches are read at run time, re-running on every options change would re-seed and fight user edits.
  useEffect(() => {
    if (!activeConfigId) return
    // A bot workspace launcher is seeded from the bot binding above, never
    // from this device's generic last-picked composer record.
    if (botLauncher) return
    let cancelled = false
    void (async () => {
      try {
        const saved = await readComposerOptions(activeConfigId)
        if (cancelled) return
        const pick =
          pendingPickRef.current?.configId === activeConfigId ? pendingPickRef.current : null
        if (pick) pendingPickRef.current = null
        if (!saved) return
        const restored = restoredLauncherOptions({
          saved,
          pick,
          models: effectiveModels,
          modes: effectiveModes,
          configOptions: effectiveConfigOptions,
          onDrop: (what) =>
            void logFrontendError({
              level: 'warn',
              source: 'agentLauncher.restoreComposerOptions',
              message: `dropping persisted ${what}: no longer advertised`
            })
        })
        if (hasPendingLauncherOptions(restored)) {
          setPendingOptions((prev) =>
            mergeRestoredPending(prev, restored, saved, effectiveConfigOptions)
          )
        }
        // A restored `worktree` mode applies only when the pick is the project folder.
        if (
          saved.isolationMode === 'worktree' &&
          canUseWorktree &&
          saved.baseBranch &&
          workspace.pickIsProjectFolder
        ) {
          setIsolationMode('worktree')
          if (
            branches.length > 0 &&
            !branches.includes(saved.baseBranch) &&
            baseBranchInfo?.defaultBase
          ) {
            setBaseBranch(baseBranchInfo.defaultBase)
          } else {
            setBaseBranch(saved.baseBranch)
          }
        }
      } catch {
        // Best-effort — silent failure, launcher shows agent defaults.
      }
    })()
    return () => {
      cancelled = true
    }
    // Re-run on agent change only. Options/branches are read at run time;
    // re-running on every options change would re-seed and fight user edits.
  }, [activeConfigId])

  // Restore the last-selected agent on mount if no agent is selected yet.
  useEffect(() => {
    if (botLauncher) return
    if (selectedConfigId || supportedAgents.length === 0) return
    let cancelled = false
    // Issue #840: on web the fallback default must be a CONFIGURED agent —
    // the catalog-derived preferred default (Codex via `npx`) would
    // auto-persist here and seed a warm process before the user picked
    // anything. Desktop keeps the preferred default.
    const defaultAgent = isTauriContext()
      ? pickDefaultSupportedAgent(supportedAgents)
      : pickDefaultConfiguredAgent(supportedAgents, new Set(acpConfigs.map((config) => config.id)))
    void (async () => {
      try {
        const savedId = await readLastSelectedAgentId()
        if (cancelled) return
        const restored = savedId ? findEntryForSavedId(supportedAgents, savedId) : null
        // Issue #840 core: a persisted-but-unconfigured agent must not
        // auto-persist an `npx` config nobody chose on web. Issue #907
        // narrows that: a `ready` entry WITH a derivable `config` (same
        // predicate as the `useAcpAgents` boot selection) CAN restore the
        // selection — a reload must keep the agent the user picked, not
        // silently swap to the only persisted config. Selection only: the
        // prewarm effect still refuses to persist/spawn an unpicked entry,
        // so web boot stays no-spawn (#840).
        // `ready` gates BOTH branches (matches `useAcpAgents`): a
        // persisted-but-pending-migration entry (not ready, config null in
        // the projection) must not restore as a non-launchable selection.
        const restoredOk = !isTauriContext()
          ? Boolean(
              restored &&
                restored.status === 'ready' &&
                (restored.config != null ||
                  acpConfigs.some((config) => config.id === restored.configId))
            )
          : Boolean(restored)
        // Desktop: a saved agent missing from the list may be a custom agent
        // whose config has not loaded yet. Keep its id as the selection and
        // leave the saved value alone; the list shows the default meanwhile,
        // and the prewarm effect only warms the selection once it resolves.
        if (isTauriContext() && !restored && savedId) {
          setSelectedConfigId(savedId)
          // The next launcher starts from this cache; without it, it opens on
          // the default and a quick send launches that agent instead.
          holdLastSelectedAgentId(savedId)
          return
        }
        const next = (restoredOk ? restored : null) ?? defaultAgent ?? supportedAgents[0]
        if (next) {
          setSelectedConfigId(next.configId)
          rememberLastSelectedAgent(next.configId)
        }
      } catch {
        const next = defaultAgent ?? supportedAgents[0]
        if (next) setSelectedConfigId(next.configId)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [acpConfigs, selectedConfigId, supportedAgents, botLauncher])

  // Persist worktree isolation mode + base branch changes for the current
  // agent so the next chat starts with the same worktree preference. Only
  // persists when worktree mode is available (`canUseWorktree`) — a non-git
  // project falls back to 'current' and does not overwrite the persisted pick.
  useEffect(() => {
    if (!activeConfigId) return
    if (!canUseWorktree) return
    persistComposerOptions(activeConfigId, {
      isolationMode: persistedIsolationMode(isolationMode),
      baseBranch: isolationMode === 'worktree' ? baseBranch : null
    })
  }, [activeConfigId, isolationMode, baseBranch, canUseWorktree])

  // Configs whose persist was started here. A failed save rolls `agentConfigs`
  // back to a new array, which re-runs the prewarm effect, so without this
  // record a save that keeps failing retries in a tight loop until the renderer
  // dies. Recorded before awaiting so a concurrent re-render cannot start a
  // second save while the first one is still in flight.
  const failedPersistRef = useRef(new Set<string>())

  // A legacy saved id resolves to the canonical entry. An empty selection
  // stays false, so the placeholder default is not warmed. A custom-pool bot
  // warms only the host-resolved target agent, never the cached last pick.
  const warmSelectionId = botRouteManaged
    ? botRouteStatus === 'ready'
      ? effectiveSelectedConfigId
      : ''
    : selectedConfigId
  const warmSavedSelection =
    selectedEntry != null &&
    warmSelectionId !== '' &&
    entryServesConfigId(selectedEntry, warmSelectionId)
  const routeWarm = useMemo(
    () =>
      botRouteManaged && botRouteDecision
        ? {
            accountKey: botRouteDecision.accountKey ?? undefined,
            initialRoute: botRouteDecision
          }
        : undefined,
    [botRouteManaged, botRouteDecision]
  )

  const warm = place.warm
  useEffect(() => {
    if (!activeConfigId || !warm || selectedEntry?.status !== 'ready' || !selectedConfig) return
    // A launch is already taking over (its placeholder can briefly change the
    // bot's home flag while this launcher is still mounted): never retarget the
    // warm pool with the post-placeholder identity and cancel the in-flight
    // prepare the launch is about to claim.
    if (launchInFlightRef.current) return
    // Until the saved selection is read, `selectedEntry` shows the default as
    // a placeholder. Warming it would spawn an agent the user may never use.
    if (!warmSavedSelection) return
    // Issue #840: on web the launcher is the FIRST prewarm path, and it may
    // only ever prewarm a CONFIGURED agent. A merely preselected default
    // (e.g. the catalog-derived Codex `npx` entry shown in the picker before
    // the user picked anything) must not be auto-persisted here and must not
    // seed a warm process — otherwise every page load leaves an `npm exec`
    // tree nobody asked for. Web waits for an explicit user pick (which
    // persists the config first). Desktop keeps the eager persist + warm.
    const hasPersistedConfig = acpConfigs.some((config) => config.id === selectedConfig.id)
    // Issue #907 (F1): an explicit pick of a `ready` entry may persist +
    // prewarm on web too — the user asked for THIS agent, so the #840
    // no-auto-spawn guard only covers non-picked selections (restore /
    // default). Everything else stays exactly as #840 shaped it.
    const picked = userPickedConfigId === activeConfigId
    if (!isTauriContext() && !hasPersistedConfig && !picked) return
    if (!hasPersistedConfig && failedPersistRef.current.has(selectedConfig.id)) return
    let cancelled = false
    void (async () => {
      try {
        // Persist a registry-derived config only when no persisted config
        // exists yet. `supportedAgents` refreshes asynchronously after an
        // Update Application, so the selected entry can briefly still carry
        // the old launch args while the store already has the new pin. Never
        // let that stale snapshot overwrite the user's persisted config.
        if (!hasPersistedConfig) {
          failedPersistRef.current.add(selectedConfig.id)
          try {
            await saveAgentConfig(selectedConfig)
          } catch (err) {
            void logFrontendError({
              level: 'warn',
              source: 'agentLauncher.prewarm',
              message: `Could not save ${selectedConfig.name}, so it was not prepared: ${err instanceof Error ? err.message : String(err)}`
            })
            return
          }
          failedPersistRef.current.delete(selectedConfig.id)
          if (cancelled) return
        }
        // A pane retargets the warm pool (a prepared session); a quick chat
        // prepares its quick draft session so its real models load before Send.
        // A quick launcher cancels its draft on close/agent switch below. A
        // pane keeps warm work ready for the next chat.
        warm(activeConfigId, routeWarm)
      } catch (err) {
        console.warn('[acp] failed to warm', activeConfigId, err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    activeConfigId,
    acpConfigs,
    warm,
    saveAgentConfig,
    selectedConfig,
    warmSavedSelection,
    selectedEntry?.status,
    userPickedConfigId,
    routeWarm
  ])

  // A quick launcher owns its temporary quick draft: selecting another agent
  // or leaving the launcher drops it. A launch handoff keeps it for Send to
  // claim (see `startQuickChat`), so the cleanup must not fire mid-handoff.
  useEffect(() => {
    if (!place.quick || !preparedKey) return
    return () => {
      if (launchHandedOffRef.current) return
      const store = useAcpStore.getState()
      if (
        store.preparedSessions?.[preparedKey] ||
        store.preparingChatKeys?.[preparedKey] ||
        store.prepareChatErrors?.[preparedKey]
      ) {
        store.cancelPreparedChat(preparedKey)
      }
    }
  }, [place.quick, preparedKey])

  const handleInstallAgent = useCallback(
    async (entry: SupportedAcpAgentEntry) => {
      if (!isInstallable(entry) || installingConfigId) return
      setSelectedConfigId(entry.configId)
      rememberLastSelectedAgent(entry.configId)
      setInstallingConfigId(entry.configId)
      try {
        const config = await installSupportedAgent(entry)
        setSelectedConfigId(config.id)
        rememberLastSelectedAgent(config.id)
        toast.success(`${entry.agent.name} installed`)
      } catch (err) {
        toast.error(`Failed to install ${entry.agent.name}: ${String(err)}`)
        if (entry.install.kind === 'archive') {
          setManualInstallOverride({
            cmd: entry.install.cmd,
            args: entry.install.args,
            env: entry.install.env
          })
        }
      } finally {
        setInstallingConfigId(null)
      }
    },
    [installingConfigId]
  )

  const handleBrowseManualPath = useCallback(async () => {
    if (!isTauriContext()) return
    const result = await dialogApi.selectFile({
      title: 'Select ACP agent executable',
      filters:
        osPlatform() === 'windows' ? [{ name: 'Executable', extensions: ['exe'] }] : undefined
    })
    if (result.success && result.data) {
      setManualPath(result.data)
    }
  }, [])

  const handleSaveManualPath = useCallback(
    async (entry: SupportedAcpAgentEntry, manual: SupportedAcpAgentManualInstall) => {
      if (savingManualPath) return
      const command = manualPath.trim()
      if (!command) {
        toast.error('Enter the path to the installed ACP binary.')
        return
      }
      setSelectedConfigId(entry.configId)
      rememberLastSelectedAgent(entry.configId)
      setSavingManualPath(true)
      try {
        const config = manualBinaryConfig(entry.agent, command, manual)
        await saveAgentConfig(config)
        setSelectedConfigId(config.id)
        rememberLastSelectedAgent(config.id)
        toast.success(`${entry.agent.name} configured`)
      } catch (err) {
        toast.error(`Failed to save ${entry.agent.name}: ${String(err)}`)
      } finally {
        setSavingManualPath(false)
      }
    },
    [manualPath, saveAgentConfig, savingManualPath]
  )

  const handleRetryPrepare = useCallback(() => {
    if (!activeConfigId || !prepareCwd || !preparedKey) return
    const store = useAcpStore.getState()
    store.cancelPreparedChat(preparedKey)
    if (place.quick) {
      store.prepareChat(activeConfigId, prepareCwd, undefined, '', { quick: true })
    } else if (place.bot) {
      const explicitBias =
        place.bot.permissionBias && place.bot.permissionBias !== 'same-as-chat'
          ? place.bot.permissionBias
          : undefined
      store.prepareChat(activeConfigId, prepareCwd, undefined, activeProjectId, {
        botSlug: place.bot.slug,
        botHome: place.bot.home,
        ...(place.bot.homeTxn ? { botHomeTxn: place.bot.homeTxn } : {}),
        ...(routeWarm?.accountKey ? { accountKey: routeWarm.accountKey } : {}),
        ...(routeWarm?.initialRoute ? { initialRoute: routeWarm.initialRoute } : {}),
        ...(explicitBias ? { botPermissionBias: explicitBias } : {})
      })
    } else {
      store.prepareChat(activeConfigId, prepareCwd, undefined, activeProjectId)
    }
  }, [activeConfigId, preparedKey, prepareCwd, place.quick, place.bot, activeProjectId, routeWarm])

  // Factory inline-key auth (AgentAuthPolicy.inlineKeyFormMethodId): the key
  // is stored on the host and the chat re-prepares on save. The special case
  // inside `handleAuthMethod` collapses to this hook's exposed callback.
  const {
    authMethods,
    signInMethod,
    signingInMethodId,
    factoryKeyAuth,
    inlineKeyMethodId,
    handleAuthMethod,
    runAuthenticate,
    handleSignIn
  } = useAgentSignIn({
    registryAgentId: selectedEntry?.id ?? null,
    config: selectedConfig,
    cwd: place.agentScope.cwd,
    projectId: place.agentScope.projectId,
    projectEnvVars: activeProject?.envVars,
    // A quick chat opens no login terminal: it has no project (useAgentSignIn).
    paneId: paneId ?? '',
    onSignedIn: handleRetryPrepare
  })

  const handleSelectAgent = useCallback(
    (entry: SupportedAcpAgentEntry) => {
      // Issue #907 (F1): mark the pick EXPLICIT — this is the user-intent
      // signal that lets the prewarm effect persist + prewarm this entry on
      // web (see the guard above). Set BEFORE the same-agent early return:
      // re-picking the just-restored unconfigured agent is also an explicit
      // expression of intent and must unlock persist+prewarm.
      setUserPickedConfigId(entry.configId)
      if (botLauncher) botUserPickedAgentForRef.current = botLauncher.slug
      // No-op when re-selecting the same agent — avoids resetting
      // worktree/pending state and overwriting the persisted record.
      if (entry.configId === effectiveSelectedConfigId) {
        deferEditorFocusRef.current = true
        return
      }
      setManualPath('')
      setManualInstallOverride(null)
      factoryKeyAuth.cancel()
      setPendingOptions(emptyPendingLauncherOptions())
      // Reset worktree isolation + base branch; the restore effect on
      // `[activeConfigId]` will re-seed them from the persisted record for
      // the new agent (or leave them at 'current'/null if no record exists).
      workspace.resetWorkspace()
      setBaseBranch(null)
      setSelectedConfigId(entry.configId)
      if (!botLauncher) rememberLastSelectedAgent(entry.configId)
      deferEditorFocusRef.current = true
    },
    [effectiveSelectedConfigId, factoryKeyAuth, workspace.resetWorkspace, botLauncher]
  )

  // Focus the composer when the selector popover finishes closing, but only
  // when an agent pick deferred it (see `handleSelectAgent`). Radix fires
  // `onCloseAutoFocus` after the close animation, when the picker content has
  // fully unmounted; `preventDefault` takes over its default refocus of the
  // trigger pill so the caret lands in the editor instead. A close without a
  // pick keeps the default (trigger) focus.
  const handleSelectorCloseAutoFocus = useCallback((event: Event) => {
    if (!deferEditorFocusRef.current) return
    event.preventDefault()
    deferEditorFocusRef.current = false
    editorRef.current?.commands.focus(undefined, { scrollIntoView: false })
  }, [])

  // Model selector: a model on another agent's tab selects that agent with
  // that model (as pending options, applied when the chat starts).
  const handleSelectAgentWithModel = useCallback(
    (entry: SupportedAcpAgentEntry, pick: LauncherModelPick) => {
      const configId = entry.config?.id ?? null
      pendingPickRef.current = configId ? { configId, ...pick } : null
      handleSelectAgent(entry)
      const configValues = pick.modelConfigId ? { [pick.modelConfigId]: pick.modelId } : {}
      setPendingOptions({
        modelId: pick.modelId,
        configValues: { ...pick.values, ...configValues }
      })
      if (botLauncher) botUserPickedOptionsForRef.current = botLauncher.slug
      if (configId && !botLauncher) {
        persistComposerOptions(configId, {
          modelId: pick.modelId,
          configValues,
          ...modelValuesPatch(
            pick.modelId,
            pick.values ?? {},
            useAcpStore.getState().agentOptionsCache[configId]?.configOptions ?? []
          )
        })
      }
    },
    [handleSelectAgent, botLauncher]
  )

  // If prepare finishes while the launcher is still open, flush queued selections.
  useEffect(() => {
    const pendingForWarmSession = botRouteManaged
      ? routeManagedLaunchPending(effectivePendingOptions, effectiveConfigOptions)
      : effectivePendingOptions
    if (!preparedSessionId || !hasPendingLauncherOptions(pendingForWarmSession)) return
    let cancelled = false
    const snapshot = pendingForWarmSession
    void (async () => {
      try {
        await useAcpStore.getState().applyPendingLauncherOptions(preparedSessionId, snapshot)
        if (!cancelled) setPendingOptions(emptyPendingLauncherOptions())
      } catch (err) {
        if (!cancelled) {
          toast.error(`Failed to apply options: ${String(err)}`)
        }
      }
    })()
    return () => {
      cancelled = true
    }
    // Flush once when a prepared session appears; pending is snapshotted above.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional
  }, [preparedSessionId, effectivePendingOptions, botRouteManaged, effectiveConfigOptions])

  const launch = useCallback(async () => {
    if ((!activeProjectId && !place.bot) || place.launchCwd === null) {
      toast.error('No active project')
      return
    }
    if (botRouteManaged && botRouteStatus !== 'ready') {
      if (botRouteStatus === 'error') {
        toast.error('Could not resolve the bot route', {
          description: botRoute?.message ?? 'Check the routing pool and its available accounts.'
        })
      }
      return
    }
    if ((!selectedConfig && !place.bot) || launchInFlightRef.current) return
    if (!place.bot && selectedEntry?.status !== 'ready') return

    launchInFlightRef.current = true
    const generation = ++launchGenerationRef.current
    launchHandedOffRef.current = false
    const isCurrentLaunch = (): boolean => launchGenerationRef.current === generation
    const releaseLaunch = (): void => {
      if (isCurrentLaunch()) launchInFlightRef.current = false
    }
    // A bot launch consumes the host's unified initial-route decision first:
    // the selected slot decides the agent config, account key, model and
    // thinking level, and the same decision is persisted as the session
    // binding by the host.
    let botInitialRoute: Awaited<ReturnType<typeof resolveInitialRoute>>['data'] | null = null
    let configSnapshot = selectedConfig
    if (place.bot) {
      const routeOutcome = await resolveInitialRoute(place.bot.binding)
      if (!routeOutcome.ok || !routeOutcome.data) {
        toast.error('Could not resolve the bot route', {
          description: routeOutcome.message ?? 'Check the routing pool and its available accounts.'
        })
        releaseLaunch()
        return
      }
      botInitialRoute = routeOutcome.data
      const targetId = botInitialRoute.agentId?.trim()
      if (targetId) {
        const stored = (useAcpStore.getState().agentConfigs ?? []).find(
          (config) => config.id === targetId
        )
        if (stored) {
          configSnapshot = stored
        } else if (!configSnapshot || targetId !== configSnapshot.id) {
          toast.error('The routed agent is not configured on this host', {
            description: `Configure ${targetId} or update the bot routing pool.`
          })
          releaseLaunch()
          return
        }
      }
      if (!configSnapshot) {
        toast.error('Choose an agent for this bot first')
        releaseLaunch()
        return
      }
    }
    if (!configSnapshot) {
      releaseLaunch()
      return
    }
    const attachmentsSnapshot = [...attachments]
    const appOwnedPaths = appOwnedTempPaths(attachmentsSnapshot)
    const modelsSnapshot = effectiveModels
    const modesSnapshot = effectiveModes
    const configOptionsSnapshot = effectiveConfigOptions
    // The launch payload is the EFFECTIVE DISPLAYED option snapshot, not the
    // unflushed `pendingOptions` queue — that queue drains once picks were
    // applied live to a warm session, and a worktree launch always binds a
    // fresh session. Deriving from the display snapshot keeps the invariant
    // "what you see is what the session gets" independent of which session
    // object ends up owning the chat (or when the flush ran).
    const pendingSnapshot = optionsToPending({
      models: modelsSnapshot,
      modes: modesSnapshot,
      configOptions: configOptionsSnapshot,
      hostPermissionTier: effectiveHostPermissionTier,
      hostFullAccess: effectiveHostFullAccess
    })
    // The model the shown options came from, before launcher picks paint over them.
    const baseModelId = optionsToPending({
      models: baseModels,
      modes: baseModes,
      configOptions: baseConfigOptions
    }).modelId
    const displayedLaunchSnapshot = launchPending(pendingSnapshot, effectivePendingOptions, {
      modelId: baseModelId,
      options: configOptionsSnapshot
    })
    const routeManagedBotLaunch = Boolean(place.bot && !isAutoPoolId(place.bot.binding.poolId))
    const launchSnapshot = routeManagedBotLaunch
      ? routeManagedLaunchPending(displayedLaunchSnapshot, configOptionsSnapshot)
      : displayedLaunchSnapshot
    const preparedKeySnapshot = preparedKey
    const paneSnapshot = paneId
    const surfaceSnapshot = place.surface
    const quickLauncherSnapshot = surfaceSnapshot.kind === 'quick' ? quickLauncherOnScreen() : null
    const projectIdSnapshot = activeProjectId
    // Worktree creation and Current checkout start from the project root (or
    // the Bot folder); the initial checkout follows the resolved placement.
    const projectRootSnapshot = place.projectRoot || place.launchCwd || ''
    const needsSave = !acpConfigs.some((config) => config.id === configSnapshot.id)

    // Build the wire text (skills framed by path under `# Agent Skills`, then
    // the user text with tokens replaced by `(name)`) and the display text (the
    // raw token value, so the chat timeline re-renders inline chips). A command
    // token becomes `/name` where the user typed it. Shared with `ChatInputBar.submit` via
    // `useChatComposer.buildPromptParts` so the two surfaces cannot drift. A
    // skill surfaced without a path (web parity gap) blocks the launch —
    // `buildPromptParts` throws and the catch toasts + releases the in-flight
    // flag before any session is claimed/created.
    let parts: ReturnType<typeof buildPromptParts>
    try {
      const contexts = conversationContexts()
      parts = buildPromptParts(contexts ? await holdComposer(() => contexts) : undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start agent chat')
      releaseLaunch()
      return
    }
    const { wireWithCommand, displayWithCommand, fileBlocks, contextBlocks } = parts
    const syncBlocks = textWithAttachmentBlocks(displayWithCommand, attachmentsSnapshot)
    const resetComposer = (): void => {
      useWorkspaceStore.getState().hideAgentLauncher()
      setPendingOptions(emptyPendingLauncherOptions())
      skillPathsRef.current = {}
      clearAttachments(attachmentsSnapshot)
      resetMentions()
      setPrompt('')
      if (isCurrentLaunch()) launchHandedOffRef.current = true
    }
    // CAP-3 ordering: the chat placeholder opens BEFORE the worktree prepare
    // (`launchChat`) so `git worktree add`'s stderr lines stream into the
    // in-timeline progress card while the checkout runs. The agent's cwd is
    // still the worktree path from the first turn.
    const makeWorktree = isolationMode === 'worktree' && canUseWorktree
    let checkout: LaunchCheckout = { launchCwd: projectRootSnapshot }

    // Existing worktree is a read: resolve it BEFORE the placeholder exists, so
    // a stale worktree toasts and returns with nothing to roll back.
    if (isolationMode === 'existing') {
      try {
        checkout = await holdComposer(() =>
          prepareLaunchWorktree({
            isolationMode,
            projectRoot: projectRootSnapshot,
            projectId: projectIdSnapshot,
            existingWorktreeId,
            verifiedSessionWorktreeId
          })
        )
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'That worktree is no longer available.')
        releaseLaunch()
        return
      }
    }

    // Sync first-turn content so the chat can paint like a normal send. The
    // optimistic syncBlocks carry the DISPLAY (token) text so the timeline
    // renders inline chips; the real send dispatches the WIRE text.
    // Runs once the checkout is ready: persist the picks, then build the wire
    // turn (path-framed skills, command-prefixed) so the agent receives paths,
    // not tokens.
    const prepareFirstTurn = async (): Promise<{
      wireBlocks: ContentBlock[]
      pendingPayload: ReturnType<typeof optionsToPending> | null
    }> => {
      if (needsSave) {
        await saveAgentConfig(configSnapshot)
      }
      // A bot chat's model/effort come from the bot binding; do not overwrite
      // this device's generic last-picked agent/composer record with them.
      if (!place.bot) {
        rememberLastSelectedAgent(configSnapshot.id)
        // Persist only the user's PICKED values (the not-yet-flushed pending
        // queue), never the displayed snapshot: picks that already flushed to
        // a warm session were persisted at pick time, and persisting
        // untouched agent defaults would pin them as "last picks" forever,
        // masking any future agent-side default change.
        persistComposerOptions(configSnapshot.id, {
          modelId: effectivePendingOptions.modelId,
          modeId: effectivePendingOptions.permissionTier
            ? hostPermissionModeId(effectivePendingOptions.permissionTier)
            : effectivePendingOptions.modeId,
          configValues:
            Object.keys(effectivePendingOptions.configValues).length > 0
              ? effectivePendingOptions.configValues
              : undefined,
          ...modelValuesPatch(
            launchSnapshot.modelId,
            effectivePendingOptions.configValues,
            configOptionsSnapshot
          ),
          // A quick chat has no workspace pick: it keeps the project's.
          ...(place.quick
            ? {}
            : {
                isolationMode: persistedIsolationMode(isolationMode),
                baseBranch: isolationMode === 'worktree' ? baseBranch : null
              })
        })
      }
      const blocks = textWithAttachmentBlocks(wireWithCommand, attachmentsSnapshot)
      // File-mention `resource_link` blocks append to the wire only — the
      // display keeps the raw token text so the timeline renders inline
      // file pills. Dedupe by path (matching `dedupeAttachmentBlocks`).
      blocks.push(...fileBlocks, ...contextBlocks)
      return {
        wireBlocks: dedupeAttachmentBlocks(blocks),
        pendingPayload: hasPendingLauncherOptions(launchSnapshot) ? launchSnapshot : null
      }
    }

    // The user left this quick launcher (picked a project, or closed it and
    // opened a new one) while the launch waited above: opening the quick chat
    // now would pull them back, or send this prompt from the new launcher.
    if (
      surfaceSnapshot.kind === 'quick' &&
      (quickLauncherSnapshot === null || quickLauncherOnScreen() !== quickLauncherSnapshot)
    ) {
      void logFrontendError({
        level: 'info',
        source: 'agentLauncher.launch',
        message: `Quick chat launch for agent ${configSnapshot.id} called off: the quick chat launcher closed before it started`
      })
      releaseLaunch()
      return
    }

    // Record the real project this Bot chat launched into (or forget it when
    // the chat explicitly starts in the Bot root).
    if (place.bot) {
      const placement = place.botPlacement
      if (placement?.project && placement.projectId && placement.project.path?.trim()) {
        rememberBotProject(place.bot.slug, {
          id: placement.projectId,
          path: placement.project.path
        })
      } else if (placement?.kind === 'bot-root') {
        forgetBotProject(place.bot.slug)
      }
    }

    // Open the chat immediately; worktree prepare + ACP spawn/session/send
    // continue in the chat view.
    const launchBotSlug = place.quick ? undefined : (place.bot?.slug ?? (botSlug || undefined))
    const claimedId =
      !place.quick && !launchBotSlug && preparedKeySnapshot != null && isolationMode === 'current'
        ? useAcpStore.getState().claimPreparedChat(preparedKeySnapshot, projectIdSnapshot)
        : null

    if (!claimedId) {
      let worktreeFailed = false
      const { placeholderId: launchedPlaceholderId, started } = launchChat({
        configId: configSnapshot.id,
        projectId: projectIdSnapshot,
        surface: surfaceSnapshot,
        checkout,
        newWorktree: makeWorktree
          ? { projectRoot: projectRootSnapshot, baseBranch: baseBranch ?? null }
          : undefined,
        placeholder: {
          models: modelsSnapshot,
          modes: modesSnapshot,
          configOptions: configOptionsSnapshot,
          initialUserBlocks: syncBlocks.length > 0 ? syncBlocks : undefined
        },
        onOpened: resetComposer,
        onWorktreeCreating: (creating) => {
          if (isCurrentLaunch()) setWorktreeCreating(creating)
        },
        // Fall back to a new empty chat only when this launch is still
        // current. launch-chat always rolls back the placeholder; a stale
        // failure must not open a chat over a newer one.
        onWorktreeFailed: () => {
          worktreeFailed = true
          if (isCurrentLaunch()) {
            void openNewChat({
              paneId: paneSnapshot,
              projectId: projectIdSnapshot,
              reason: 'worktree-failed'
            })
          }
        },
        ...(launchBotSlug ? { botSlug: launchBotSlug } : {}),
        ...(place.bot?.home ? { botHome: true } : {}),
        ...(place.bot?.home && place.bot.homeTxn ? { botHomeTxn: place.bot.homeTxn } : {}),
        ...(() => {
          const thoughtLevel =
            botInitialRoute?.thinkingLevel ?? place.bot?.binding.thoughtLevel ?? undefined
          return thoughtLevel ? { botThoughtLevel: thoughtLevel } : {}
        })(),
        ...(place.bot?.permissionBias ? { botPermissionBias: place.bot.permissionBias } : {}),
        ...(botInitialRoute?.accountKey
          ? { botAccountKey: botInitialRoute.accountKey ?? undefined }
          : {}),
        ...(botInitialRoute ? { botInitialRoute } : {}),
        beforeStart: async () => {
          const { wireBlocks, pendingPayload } = await prepareFirstTurn()
          return { blocks: wireBlocks, pending: pendingPayload }
        }
      })
      void started
        .then((realId) => registerSessionTempFiles(realId, appOwnedPaths))
        .catch((err: unknown) => {
          const fallback = worktreeFailed
            ? 'Failed to create worktree'
            : 'Failed to start agent chat'
          // A finalize failure already stamps one actionable error on the
          // launched chat (the in-chat banner + New chat recovery button);
          // do not stack a second toast for the same failure.
          const recordedOnChat =
            !worktreeFailed &&
            useAcpStore.getState().sessions?.[launchedPlaceholderId]?.status === 'error'
          if (!recordedOnChat) toast.error(err instanceof Error ? err.message : fallback)
        })
        .finally(() => {
          releaseLaunch()
        })
      return
    }

    const seededOptimistic = syncBlocks.length > 0
    if (seededOptimistic) useAcpStore.getState().seedLaunchUserMessage(claimedId, syncBlocks)
    useWorkspaceStore.getState().addAgentChatTab(claimedId, paneSnapshot)
    resetComposer()

    void (async () => {
      try {
        const { wireBlocks, pendingPayload } = await prepareFirstTurn()
        const liveStore = useAcpStore.getState()
        try {
          await liveStore.applyPendingLauncherOptions(claimedId, pendingPayload)
          if (wireBlocks.length > 0) {
            await liveStore.sendPromptBlocks(claimedId, wireBlocks, {
              skipUserAppend: seededOptimistic
            })
          }
        } finally {
          // The launch marker armed by seedLaunchUserMessage must clear on
          // failure too — `session/prompt` resolves at turn END, so an
          // agent that dies mid-first-turn rejects here, and an armed
          // marker counts as busy evidence forever (unclosable tab).
          liveStore.clearLaunchingSession(claimedId)
        }
        registerSessionTempFiles(claimedId, appOwnedPaths)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Failed to start agent chat')
      } finally {
        releaseLaunch()
      }
    })()
  }, [
    activeProjectId,
    place.launchCwd,
    place.projectRoot,
    place.botPlacement,
    place.surface,
    place.quick,
    selectedConfig,
    selectedEntry?.status,
    botRouteManaged,
    botRouteStatus,
    botRoute?.message,
    acpConfigs,
    saveAgentConfig,
    paneId,
    attachments,
    clearAttachments,
    holdComposer,
    resetMentions,
    effectivePendingOptions,
    effectiveHostPermissionTier,
    effectiveHostFullAccess,
    preparedKey,
    effectiveModels,
    effectiveModes,
    effectiveConfigOptions,
    baseModels,
    baseModes,
    baseConfigOptions,
    buildPromptParts,
    conversationContexts,
    skillPathsRef,
    isolationMode,
    canUseWorktree,
    baseBranch,
    existingWorktreeId,
    verifiedSessionWorktreeId,
    botSlug,
    place.bot
  ])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent): boolean | undefined => {
      // Editor-first keymap: the slash/mention menu keys + Enter→launch /
      // Escape→hide run BEFORE the editor's own keymap (Backspace-pill removal
      // is editor-owned). `onSlashOrMentionKeyDown` consumes the slash/mention
      // menu arrows/Tab/Enter/Escape when their menus are open; Enter→launch
      // and Escape→hide are surface-specific (the launcher dispatches a chat
      // launch, not a running-turn send).
      if (onSlashOrMentionKeyDown(event) === true) return true
      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.isComposing
      ) {
        event.preventDefault()
        void launch()
        return true
      }
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault()
        void launch()
        return true
      }
      if (event.key === 'Escape') {
        place.dismiss()
        return true
      }
      return undefined
    },
    [onSlashOrMentionKeyDown, launch, place.dismiss]
  )

  const canLaunch =
    Boolean(
      (!botRouteManaged && selectedConfig && selectedEntry?.status === 'ready') ||
        (botRouteManaged && botRouteStatus === 'ready')
    ) &&
    (prompt.trim().length > 0 || attachments.length > 0) &&
    // CAP-2: worktree mode requires an explicit base branch before launch —
    // covers detached HEAD (no current) and any case where the picker has
    // not settled on a value.
    !(isolationMode === 'worktree' && !baseBranch) &&
    !(isolationMode === 'existing' && !existingWorktreeId) &&
    !worktreeCreating
  // Story 11 (QA F9): on the mobile web shell the centered launcher floats
  // mid-screen with dead space below — the composer is unreachable without a
  // stretch. Bottom-anchor the whole column (justify-end) so the composer box
  // sits in the thumb zone; the hero shrinks (smaller mark + tighter margins)
  // so the column still fits above the fold. Desktop keeps the centered
  // layout byte-identical.
  const isMobileShell = useMobileWebShell()
  // Toasts raised here clear the composer column (`useDockClearance`).
  const dockRef = useDockClearance(isMobileShell)
  const handleInstallFromSelector = useCallback(
    (entry: SupportedAcpAgentEntry) => void handleInstallAgent(entry),
    [handleInstallAgent]
  )
  const handleSignInFromSelector = useCallback(() => void handleSignIn(), [handleSignIn])
  const selectorSource = useLauncherSelectorSource({
    paneKey: place.key,
    supportedAgents,
    agentConfigs: acpConfigs,
    selectedEntry,
    installingConfigId,
    cwd: prepareCwd ?? '',
    projectId: activeProjectId ?? '',
    quick: place.quick,
    onSelectAgent: handleSelectAgent,
    onSelectAgentWithModel: handleSelectAgentWithModel,
    onInstall: handleInstallFromSelector,
    showModelLoading,
    prepareError,
    hasCachedModels,
    canSignIn: Boolean(signInMethod),
    onSignIn: handleSignInFromSelector,
    onRetry: handleRetryPrepare,
    updateAgentIds
  })
  // Keyboard-aware bottom anchor: when the OSK opens, the visual viewport
  // shrinks but (iOS) the layout viewport does not — inset the bottom by the
  // live keyboard height so the composer stays visible above the keys. The
  // same --termul-keyboard-height CSS var mirrors this value document-wide.
  const osk = useOskViewport()
  // Same narrow/wide seam as the chat composer toolbar (#859), measured on
  // the composer card (the toolbar's width container): the chip row scrolls
  // horizontally instead of wrapping when the window is tight.
  const toolbarMode = useComposerToolbarMode(composerCardRef)
  // The overlay variant (agentLauncherPaneId set) renders a backdrop + a
  // close control — the empty-pane launcher IS the pane content, so it gets
  // neither. During exit the store value is already cleared, so
  // `showOverlayChrome` (captured above) drives the render instead of
  // reading `isOverlayLauncher` directly.
  const mobileBottomInset =
    isMobileShell && osk.isOskOpen && osk.keyboardHeight > 0
      ? `calc(${osk.keyboardHeight}px + 0.75rem)`
      : undefined

  // The worktree pick: in the Composer V2 foot row on desktop, under the
  // card on the phone.
  // A quick chat has none: it runs in a folder the host owns. A Bot launcher
  // always carries its project switch (Bot root or any registered project),
  // followed by the Git workspace controls only when the project is a Git repo.
  const placementNotice = place.botPlacement?.worktreeFallback
    ? t('Worktree removed · showing main project')
    : place.botPlacement?.explicitUnavailable
      ? t('That project folder is unavailable · choose another location')
      : place.botPlacement?.sessionUnavailable
        ? t('The previous session folder is unavailable · using the default placement')
        : null
  const botProjectSelect = place.bot ? (
    <>
      <BotProjectSelect
        botName={place.bot.name}
        botFolderPath={place.bot.folderPath}
        projectId={activeProjectId || null}
        defaultWorkingDir={place.bot.defaultWorkingDir}
        projects={projects}
        busy={worktreeCreating}
        onSelect={handleBotProjectSelect}
      />
      {placementNotice ? (
        <span
          role="status"
          data-testid="bot-placement-notice"
          title={placementNotice}
          className="min-w-0 max-w-40 truncate text-2xs text-muted-foreground"
        >
          {placementNotice}
        </span>
      ) : null}
    </>
  ) : undefined
  const contextStrip = (className?: string): React.JSX.Element | null =>
    place.quick ? null : (
      <LauncherContextStrip
        workspace={workspace}
        worktrees={activeProject?.worktrees ?? EMPTY_WORKTREES}
        baseBranch={baseBranch}
        setBaseBranch={setBaseBranch}
        baseBranchInfo={baseBranchInfo}
        baseOptions={baseOptions}
        interactive={projectIsGitRepo}
        newWorktreeDisabledReason={serverAdmitsWrites ? undefined : READ_ONLY_SERVER_REASON}
        gitBranch={projectGitBranch}
        isGitRepo={projectIsGitRepo}
        leading={botProjectSelect}
        allowNonGit={Boolean(place.bot)}
        className={className}
      />
    )

  return (
    <div
      ref={rootRef}
      aria-hidden={isExiting || undefined}
      className={cn(
        'absolute inset-0',
        // The keep-alive wrapper in PaneContent is pointer-events-none so the
        // fresh chat is interactive during the exit; re-enable hits only
        // while this copy is the live one.
        isExiting ? 'pointer-events-none' : 'pointer-events-auto',
        className
      )}
      style={
        isExiting && !reducedMotion && exitAnim !== null
          ? {
              opacity: 0,
              // Morph: hold the launcher's root (which occludes the incoming
              // chat surface) until the composer is about to land, then
              // crossfade into the live composer. Dismiss: fade immediately.
              transition:
                exitAnim.kind === 'morph'
                  ? `opacity ${LAUNCHER_EXIT_FADE_MS}ms ease-out ${LAUNCHER_EXIT_FADE_DELAY_MS}ms`
                  : `opacity ${LAUNCHER_DISMISS_MS}ms ease-out`
            }
          : undefined
      }
    >
      {showOverlayChrome && (
        <LauncherOverlayChrome
          isExiting={isExiting}
          exitAnim={exitAnim}
          isMobileShell={isMobileShell}
        />
      )}
      <AsciiGlow />
      {/* Scrollable content layer above the static backdrop — the backdrop
          stays pane-pinned at any scroll offset. */}
      <div
        className={cn(
          'absolute inset-0 flex flex-col items-center overflow-x-hidden overflow-y-auto overscroll-contain',
          // Desktop: the empty chat's start block rule (chat-start.tsx), so
          // the hero and the composer sit at the same y in both surfaces.
          // Phone/PWA: add visual breathing room ON TOP OF safe-area-inset-bottom
          // so standalone iOS PWAs (34px home indicator) never clip or crowd the composer.
          isMobileShell
            ? 'justify-end pt-4 pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] pb-[calc(1rem+env(safe-area-inset-bottom,0px))]'
            : 'px-5'
        )}
        style={mobileBottomInset ? { paddingBottom: mobileBottomInset } : undefined}
      >
        {isMobileShell ? (
          <div className={CHAT_START_PHONE_HERO_CLASS}>
            <ChatStartHero
              isMobileShell
              isExiting={isExiting}
              reducedMotion={reducedMotion}
              projectLabel={projectLabel}
              quick={place.quick}
            >
              {hero}
            </ChatStartHero>
          </div>
        ) : (
          <div className={CHAT_START_TOP_CLASS}>
            <ChatStartHero
              isExiting={isExiting}
              reducedMotion={reducedMotion}
              projectLabel={projectLabel}
              quick={place.quick}
            >
              {hero}
            </ChatStartHero>
          </div>
        )}

        <div
          ref={dockRef}
          className={cn('flex min-w-0 w-full shrink-0 flex-col', CHAT_START_COLUMN_CLASS)}
        >
          <div
            data-agent-launcher-composer-group="true"
            className={cn(
              'relative',
              // In-place dismiss: fade with a slight shrink — no dive toward
              // the dock, since no chat took over.
              isExiting &&
                exitAnim?.kind === 'dismiss' &&
                'opacity-0 scale-[0.98] transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none'
            )}
            style={
              isExiting && exitAnim?.kind === 'morph'
                ? {
                    transform: `translate(${exitAnim.tx}px, ${exitAnim.ty}px) scale(${exitAnim.sx}, ${exitAnim.sy})`,
                    transformOrigin: `${exitAnim.ox}px ${exitAnim.oy}px`,
                    transition: `transform ${LAUNCHER_DOCK_SLIDE_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                    willChange: 'transform'
                  }
                : undefined
            }
          >
            {slashOpen && !composerLocked && (
              <SlashCommandMenu
                ref={menuRef}
                sections={slashSections}
                onSelect={handleSelect}
                inputRef={composerInputRef}
              />
            )}
            {mentionMenuOpen && (
              <FileMentionMenu
                ref={mentionMenuRef}
                menu={mentions.view}
                onSelect={onMentionSelect}
                onBack={mentions.back}
                inputRef={composerInputRef}
              />
            )}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: drop zone for attachments; the file picker button is the accessible path */}
            <div
              ref={composerCardRef}
              data-agent-launcher-composer="true"
              className={cn(
                'relative z-10',
                // Desktop: Composer V2 tray (raised card + foot row), the
                // same surface as the chat composer. Phone: the compact card.
                isMobileShell ? COMPOSER_PHONE_CARD_CLASS : COMPOSER_TRAY_CLASS,
                dragActive && 'border-primary/70'
              )}
              onDragEnter={dropProps.onDragEnter}
              onDragLeave={dropProps.onDragLeave}
              onDragOver={dropProps.onDragOver}
              onDrop={dropProps.onDrop}
            >
              {dragActive && canDropPaste && (
                <div
                  className={cn(
                    'pointer-events-none absolute inset-0 z-10 flex items-center justify-center border-2 border-dashed border-primary/60 bg-background/80 text-sm font-medium text-foreground backdrop-blur-sm',
                    'rounded-[20px]'
                  )}
                >
                  <span className="flex items-center gap-2">
                    <Paperclip size={16} /> Drop files to attach
                  </span>
                </div>
              )}
              <ComposerRaised raised={!isMobileShell}>
                {botRouteUnavailable && (
                  <div
                    role="alert"
                    data-testid="bot-route-unavailable"
                    className="border-b border-border/60 px-5 py-3 text-xs text-muted-foreground"
                  >
                    <span className="font-medium text-foreground">路由池不可用</span>
                    <span className="ml-1.5">
                      {botRoute?.code ? `${botRoute.code}: ` : ''}
                      {botRoute?.message ?? '当前路由池没有可用槽位，请检查路由池与账号可用性。'}
                    </span>
                  </div>
                )}
                <LauncherStatusBanners
                  selectedEntry={selectedEntry}
                  manualInstallContext={manualInstallContext}
                  installingConfigId={installingConfigId}
                  handleInstallAgent={handleInstallAgent}
                  selectedInstall={selectedInstall}
                  setManualInstallOverride={setManualInstallOverride}
                  manualPath={manualPath}
                  savingManualPath={savingManualPath}
                  setManualPath={setManualPath}
                  handleBrowseManualPath={handleBrowseManualPath}
                  handleSaveManualPath={handleSaveManualPath}
                  prepareError={prepareError}
                  authMethods={authMethods}
                  signingInMethodId={signingInMethodId}
                  handleAuthMethod={handleAuthMethod}
                  handleAuthenticateWith={(method, input) => void runAuthenticate(method.id, input)}
                  handleRetryPrepare={handleRetryPrepare}
                  factoryKeyAuth={factoryKeyAuth}
                  inlineKeyMethodId={inlineKeyMethodId}
                />
                <AttachmentPreviewGroup
                  attachments={attachments}
                  onRemove={removeAttachment}
                  removeDisabled={composerLocked}
                />
                {/* Same input area as the empty chat's composer (chat-start.tsx);
                  toolbar px-2 pb-2 like ChatInputBar. */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer-only focus aid for the padding; the editor is the accessible target */}
                <div
                  data-composer-row
                  className={cn(
                    'flex items-start',
                    isMobileShell ? COMPOSER_PHONE_INPUT_ROW_CLASS : CHAT_START_INPUT_ROW_CLASS
                  )}
                  onMouseDown={(event) => focusComposerFromRowPress(event, editorRef.current)}
                >
                  {/* Tiptap rich-text editor — the skill "pill" is a real inline
                   DOM node, so the caret sits flush against the pill's right
                   edge by construction. No transparent textarea + mirror
                   overlay, no canvas padding. The `prompt` string (sentinel-token
                   format) is the shared model the wire builder + first-turn
                   sync + timeline consume (byte-identical wire payload). */}
                  <SkillFilesProvider projectRoot={launcherSkillsRoot} botSlug={launcherBotSlug}>
                    <ChatComposerEditor
                      value={prompt}
                      onValueChange={setPrompt}
                      onCaretChange={mentions.update}
                      onBeforeEditorKeyDown={handleKeyDown}
                      onPasteAttachments={handlePaste}
                      getSkillPaths={() => skillPathsRef.current}
                      editorRef={editorRef}
                      inputRef={composerInputRef}
                      disabled={composerLocked}
                      className="min-w-0 flex-1"
                      minHeight={
                        isMobileShell
                          ? COMPOSER_PHONE_INPUT_MIN_HEIGHT
                          : CHAT_START_INPUT_MIN_HEIGHT
                      }
                      maxHeight={
                        isMobileShell
                          ? COMPOSER_PHONE_INPUT_MAX_HEIGHT
                          : CHAT_START_INPUT_MAX_HEIGHT
                      }
                      placeholder={
                        composerDisabled
                          ? 'Composer unavailable'
                          : hasCommandToken
                            ? 'Add a message (optional)…'
                            : isMobileShell
                              ? COMPOSER_PHONE_PLACEHOLDER
                              : 'Ask anything… (/ for commands, @ for files and chats)'
                      }
                      ariaLabel="Agent prompt"
                      autoFocus
                    />
                  </SkillFilesProvider>
                </div>
                <LauncherToolbar
                  addHandle={addHandle}
                  isMobileShell={isMobileShell}
                  connectors={connectors}
                  activeConfigId={activeConfigId}
                  activeProjectId={activeProjectId}
                  selectedEntry={selectedEntry}
                  selectedConfig={selectedConfig}
                  installingConfigId={installingConfigId}
                  savingManualPath={savingManualPath}
                  selectorSource={selectorSource}
                  modelOption={modelOption}
                  modelSource={modelSource}
                  optionsInteractive={optionsInteractive}
                  handleSetModel={handleSetModel}
                  thoughtLevel={thoughtLevel}
                  modelConfig={modelConfig}
                  handleSetConfig={handleSetConfig}
                  fastMode={fastMode}
                  nonFastGenericOptions={nonFastGenericOptions}
                  modePreviewSession={modePreviewSession}
                  handleSetMode={handleSetMode}
                  canLaunch={canLaunch}
                  launch={launch}
                  onSelectorCloseAutoFocus={handleSelectorCloseAutoFocus}
                  toolbarMode={toolbarMode}
                />
              </ComposerRaised>
              {isMobileShell ? null : (
                <ComposerFootRow
                  start={
                    <>
                      {contextStrip('pl-0 pt-0')}
                      {!place.bot && !place.quick && bots.length > 0 ? (
                        <Select
                          value={botSlug || NO_BOT}
                          onValueChange={(value) => setBotSlug(value === NO_BOT ? '' : value)}
                        >
                          <SelectTrigger
                            aria-label="Run as bot"
                            className="ml-2 h-7 w-auto gap-1 border-0 bg-transparent px-2 text-xs text-muted-foreground"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_BOT}>No bot</SelectItem>
                            {bots.map((bot) => (
                              <SelectItem key={bot.slug} value={bot.slug}>
                                {bot.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}
                    </>
                  }
                  end={
                    <ComposerConnectorsButton
                      connectors={connectors}
                      connectorsHost="launcher"
                      onClosed={addHandle.focusEditor}
                    />
                  }
                />
              )}
            </div>
            {isMobileShell ? contextStrip(PHONE_CONTEXT_ROW_CLASS) : null}
          </div>
        </div>
        {isMobileShell ? null : <ChatStartBottomSpacer />}
      </div>
    </div>
  )
}
