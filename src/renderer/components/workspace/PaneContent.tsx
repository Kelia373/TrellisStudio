import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
// Import useShallow for selective re-rendering
import { useShallow } from 'zustand/shallow'
import { AgentIcon } from '@/components/agents/AgentIcon'
import { AgentLauncher } from '@/components/agents/AgentLauncher'
import { launcherExitTransition as exitTransitionFor } from '@/components/agents/launcher/launcher-motion'
import { BotWorkspaceWelcome } from '@/components/bots/BotWorkspaceWelcome'
import { TopRowStartSlot, useTopRowStartSlotVisible } from '@/components/shell/TopRowStartSlot'
import { usePaneTopRow } from '@/components/shell/top-row-context'
import { Skeleton } from '@/components/ui/skeleton'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import { usePaneDnd } from '@/hooks/use-pane-dnd'
import { useProtectedAcpSessionIds } from '@/hooks/use-panel-protection'
import { useWindowLifecycleState, windowStateAllowsRender } from '@/hooks/use-visibility-state'
import { readChatScroll } from '@/lib/chat-scroll-memory'
import { OVERFLOW_CLIP } from '@/lib/overflow-clip'
import { type PanelTier, WARM_CHAT_LIMIT } from '@/lib/panel-tiers'
import { cn } from '@/lib/utils'
import { parseWorkspaceTarget } from '@/lib/workspace-target'
import { useAcpStore } from '@/stores/acp-store'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalActions, useTerminalStore } from '@/stores/terminal-store'
import type { WorkspaceTab } from '@/stores/workspace-store'
import { getAllLeafPanes, useWorkspaceStore } from '@/stores/workspace-store'
import {
  useIsPaneProjectActive,
  usePaneTree,
  useProjectPaneContext
} from '@/stores/workspace-store/pane-context'
import type { LeafNode } from '@/types/workspace.types'
import { DropZoneOverlay } from './DropZoneOverlay'
import { usePaneScrollLock } from './use-pane-scroll-lock'
import { WorkspaceTabBar } from './WorkspaceTabBar'

/** Warm inactive tabs stay mounted but must not intercept clicks on the active tab beneath. */
const INACTIVE_TAB_PANE_CLASS = 'w-full h-full absolute inset-0 invisible pointer-events-none'

// Memoized: warm chat tabs stay mounted and their props are primitives, so a
// tab switch re-renders only the two panels whose visibility flipped instead
// of every chat the pane holds; cold chats are unmounted by the tier gate below.
const AgentChatPanel = lazy(() =>
  import('@/components/chat/AgentChatPanel').then((m) => ({ default: memo(m.AgentChatPanel) }))
)
const BrowserPanel = lazy(() =>
  import('@/components/browser/BrowserPanel').then((m) => ({ default: m.BrowserPanel }))
)
const CanvasPanel = lazy(() =>
  import('@/components/canvas/CanvasPanel').then((m) => ({ default: m.CanvasPanel }))
)
const ConnectedTerminal = lazy(() =>
  import('@/components/terminal/ConnectedTerminal').then((m) => ({ default: m.ConnectedTerminal }))
)
const EditorPanel = lazy(() =>
  import('@/components/editor/EditorPanel').then((m) => ({ default: m.EditorPanel }))
)
const DiffTab = lazy(() => import('@/components/git/DiffTab').then((m) => ({ default: m.DiffTab })))
const CommitDiffTab = lazy(() =>
  import('@/components/git/CommitDiffTab').then((m) => ({ default: m.CommitDiffTab }))
)
const AutomationsPanel = lazy(() =>
  import('@/components/automations/AutomationsPanel').then((m) => ({
    default: m.AutomationsPanel
  }))
)
const GitHistoryPanel = lazy(() =>
  import('@/components/git/GitHistoryPanel').then((m) => ({ default: m.GitHistoryPanel }))
)
const GithubItemPanel = lazy(() =>
  import('@/components/github/GithubItemPanel').then((m) => ({ default: m.GithubItemPanel }))
)
const GitPanel = lazy(() =>
  import('@/components/git/GitPanel').then((m) => ({ default: m.GitPanel }))
)

/** Lightweight Suspense fallback for lazy-loaded panes (reuses Skeleton). */
function PaneSkeleton(): React.JSX.Element {
  return <Skeleton className="h-full w-full" />
}

interface PaneContentProps {
  pane: LeafNode
  onCloseTerminal?: (id: string, tabId: string) => void
  onRenameTerminal?: (id: string, name: string) => void
  onCloseEditorTab?: (filePath: string) => void
  onCloseTabs?: (tabs: WorkspaceTab[]) => void
  closingTerminalIds?: string[]
}

/** One pane: tab bar, every mounted tab's content, drop-zone, and the agent launcher surfaces (empty-pane + overlay) with their handoff keep-alive. */
export function PaneContent({
  pane,
  onCloseTerminal,
  onRenameTerminal,
  onCloseEditorTab,
  onCloseTabs,
  closingTerminalIds = []
}: PaneContentProps): React.JSX.Element {
  // CRITICAL FIX: Get terminal IDs from this pane's tabs
  const terminalIdsInPane = useMemo(
    () => new Set(pane.tabs.filter((t) => t.type === 'terminal').map((t) => t.terminalId)),
    [pane.tabs]
  )

  // CRITICAL FIX: Only subscribe to terminals' essential properties (not output!)
  // and ENSURE we only show terminals belonging to this tree's project to prevent "leaks".
  // Inside a ProjectTreeHost that is the host's project (a hidden tree keeps showing
  // its own terminals); without one it is the active project.
  const hostProjectId = useProjectPaneContext()?.projectId
  const hostTarget = parseWorkspaceTarget(hostProjectId)
  const hostBotSlug = hostTarget.kind === 'bot' ? hostTarget.slug : null
  const isActiveProject = useIsPaneProjectActive()
  const protectedSessionIds = useProtectedAcpSessionIds()
  const treeProjectId = useProjectStore((state) => hostProjectId || state.activeProjectId)
  const terminalsInPane = useTerminalStore(
    useShallow((state) =>
      state.terminals.filter((t) => terminalIdsInPane.has(t.id) && t.projectId === treeProjectId)
    )
  )

  // This tree's own pane state: the flat fields when its project is active, its
  // parked tree otherwise — a hidden tree never re-renders for the active one.
  const { activePaneId, fullscreenPaneId, agentLauncherPaneId } = usePaneTree(
    useShallow((tree) => ({
      activePaneId: tree.activePaneId,
      fullscreenPaneId: tree.fullscreenPaneId,
      agentLauncherPaneId: tree.agentLauncherPaneId
    }))
  )
  const setActivePane = useWorkspaceStore((state) => state.setActivePane)

  // Flagged shell only: this pane's part of the window top row (null otherwise).
  const topRow = usePaneTopRow(pane.id)
  const startSlotVisible = useTopRowStartSlotVisible()

  const hasMultiplePanes = usePaneTree((tree) => getAllLeafPanes(tree.root).length > 1)

  const { setTerminalPtyId } = useTerminalActions()
  const { isDragging, previewTarget, dragPayload } = usePaneDnd()
  const isMobileWebShell = useMobileWebShell()
  const reducedMotion = useReducedMotion() ?? false

  const isFullscreenPane = fullscreenPaneId === pane.id
  const isActivePane = activePaneId === pane.id
  const activeTab = pane.tabs.find((t) => t.id === pane.activeTabId)
  // The shared window lifecycle is the sole visibility source: a minimized or
  // hidden window pauses heavy panel rendering (isVisible=false) while the
  // transcript clock keeps receiving into its bounded buffer.
  const windowState = useWindowLifecycleState()
  const windowAllowsRender = windowStateAllowsRender(windowState)
  // Only the visible project has a visible tab: a hidden tree's panels stay
  // mounted but see `isVisible=false` (no focus, fit, stream renders or webview).
  const launcherCoversPane = agentLauncherPaneId === pane.id
  // The new-chat overlay covers the pane's old tab: it is no longer visible
  // (no focus, fit, stream visibility or read marker) while the overlay is up.
  const visibleTabId =
    isActiveProject && !launcherCoversPane && windowAllowsRender ? activeTab?.id : undefined
  const visibleBrowserTabId = visibleTabId

  // --- Tiered chat panel mounting (Item #269) ------------------------------
  // Hot: visible chat. Warm: the pane's active chat, the last 1-2 recently
  // viewed chats, and any protected chat (running task / approval / question /
  // subagent / launch handoff). Cold: every other background chat unmounts
  // its heavy DOM and lazy-hydrates history on return; drafts and scroll
  // position survive via composer persistence + bounded scroll memory.
  const chatTabEntries = useMemo(
    () =>
      pane.tabs
        .filter(
          (tab): tab is Extract<WorkspaceTab, { type: 'agent-chat' }> => tab.type === 'agent-chat'
        )
        .map((tab) => ({ tab, key: tab.mountKey ?? tab.id })),
    [pane.tabs]
  )
  const paneActiveChatKey =
    activeTab?.type === 'agent-chat' ? (activeTab.mountKey ?? activeTab.id) : null
  const visibleChatKey = visibleTabId
    ? (chatTabEntries.find((entry) => entry.tab.id === visibleTabId)?.key ?? null)
    : null
  const [recentChatKeys, setRecentChatKeys] = useState<string[]>(() => {
    const keys = chatTabEntries.map((entry) => entry.key)
    if (paneActiveChatKey && keys.includes(paneActiveChatKey)) {
      return [paneActiveChatKey, ...keys.filter((key) => key !== paneActiveChatKey)].slice(
        0,
        WARM_CHAT_LIMIT + 1
      )
    }
    return keys.slice(0, WARM_CHAT_LIMIT + 1)
  })
  useEffect(() => {
    if (!visibleChatKey) return
    setRecentChatKeys((previous) =>
      [visibleChatKey, ...previous.filter((key) => key !== visibleChatKey)].slice(
        0,
        WARM_CHAT_LIMIT + 1
      )
    )
  }, [visibleChatKey])
  const warmChatKeys = useMemo(() => {
    const recentWithoutVisible = visibleChatKey
      ? recentChatKeys.filter((key) => key !== visibleChatKey)
      : recentChatKeys
    return new Set(recentWithoutVisible.slice(0, WARM_CHAT_LIMIT))
  }, [recentChatKeys, visibleChatKey])
  const chatTiers = useMemo(
    () =>
      chatTabEntries.map(({ tab, key }) => {
        const isHot = visibleTabId === tab.id
        const isProtected = protectedSessionIds.has(tab.sessionId)
        const isPaneActiveTab = pane.activeTabId === tab.id
        const tier: PanelTier = isHot
          ? 'hot'
          : isProtected || isPaneActiveTab || warmChatKeys.has(key)
            ? 'warm'
            : 'cold'
        return { tab, key, tier, isVisible: isHot }
      }),
    [chatTabEntries, visibleTabId, protectedSessionIds, pane.activeTabId, warmChatKeys]
  )
  const coldChatSignature = chatTiers
    .filter((entry) => entry.tier === 'cold')
    .map((entry) => `${entry.tab.sessionId}:${entry.key}`)
    .join('\u0000')
  const coldChatsRef = useRef(chatTiers.filter((entry) => entry.tier === 'cold'))
  coldChatsRef.current = chatTiers.filter((entry) => entry.tier === 'cold')
  useEffect(() => {
    if (!coldChatSignature) return
    const state = typeof useAcpStore.getState === 'function' ? useAcpStore.getState() : null
    const suspend = state?.suspendColdSession
    if (typeof suspend !== 'function') return
    for (const entry of coldChatsRef.current) {
      suspend(entry.tab.sessionId, readChatScroll(entry.key) ?? undefined)
    }
  }, [coldChatSignature])
  const allChatsRef = useRef(chatTabEntries)
  allChatsRef.current = chatTabEntries
  // Unmounting this pane (its project tree went cold, or the workspace
  // surface left) cold-releases every non-protected chat it owned; protected
  // sessions are refused inside `suspendColdSession`.
  useEffect(
    () => () => {
      const state = typeof useAcpStore.getState === 'function' ? useAcpStore.getState() : null
      const suspend = state?.suspendColdSession
      if (typeof suspend !== 'function') return
      for (const entry of allChatsRef.current) {
        suspend(entry.tab.sessionId, readChatScroll(entry.key) ?? undefined)
      }
    },
    []
  )
  // File drags from Explorer onto a chat surface belong to the composer drop
  // zone (attach as resource_link), not the pane-split editor drop overlay.
  const fileDragOnChatSurface =
    dragPayload?.type === 'file' &&
    (activeTab?.type === 'agent-chat' || (pane.tabs.length === 0 && isActiveProject))
  const activeTerminalIdInPane = activeTab?.type === 'terminal' ? activeTab.terminalId : null
  const panePreviewPosition =
    previewTarget?.paneId === pane.id && !isFullscreenPane ? previewTarget.position : null

  // The pane body clips every tab and must never hold a scroll offset (#2324).
  const paneBodyRef = useRef<HTMLDivElement>(null)
  usePaneScrollLock(paneBodyRef, () => `pane=${pane.id} tab=${activeTab?.type ?? 'none'}`)

  // Launcher→chat handoff keep-alive: hold an unmounting launcher for the
  // handoff window instead of hard-cutting. The wrapper only supplies the
  // presence window — all exit visuals (composer morph, in-place dismiss,
  // backdrop reveal, root fade) are owned inside AgentLauncher so timing
  // can branch on launch vs dismiss.
  const launcherExitTransition = exitTransitionFor(reducedMotion)

  // Agent loading: show pulsing icon for a minimum duration after the terminal
  // is first seen. The xterm renderer attaches almost instantly (same frame),
  // so rendererAttachmentCount alone isn't enough for a visible loading state.
  const [agentLoadingIds, setAgentLoadingIds] = useState<Set<string>>(new Set())
  const agentLoadingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const prevAgentTerminalIdsRef = useRef<string[]>([])
  const AGENT_LOADING_MS = 1500

  // Detect newly appeared agent terminals and start loading timers.
  // This runs after every render where terminalsInPane changes (useShallow).
  useEffect(() => {
    const currentIds = terminalsInPane
      .filter((t) => t.kind === 'agent' && t.agentId && t.ptyId)
      .map((t) => t.id)
    const prevIds = prevAgentTerminalIdsRef.current
    prevAgentTerminalIdsRef.current = currentIds

    for (const id of currentIds) {
      if (!prevIds.includes(id) && !agentLoadingTimers.current.has(id)) {
        // New agent terminal — add to loading set with a minimum duration.
        setAgentLoadingIds((prev) => new Set(prev).add(id))
        agentLoadingTimers.current.set(
          id,
          setTimeout(() => {
            setAgentLoadingIds((prev) => {
              const next = new Set(prev)
              next.delete(id)
              return next
            })
            agentLoadingTimers.current.delete(id)
          }, AGENT_LOADING_MS)
        )
      }
    }
  }, [terminalsInPane])

  const handleFocus = useCallback(() => {
    // A hidden tree is inert; never let a stray event move the visible tree's focus.
    if (!isActiveProject) return
    if (!isActivePane) {
      setActivePane(pane.id)
    }
    // Clicking into the pane is an explicit acknowledgment of its visible terminal:
    // clear the finished-terminal highlight. This is the ONLY clear path — we do not
    // auto-clear on tab-switch or remount, so a flagged background tab keeps its border
    // until the user actually looks at it.
    if (activeTerminalIdInPane) {
      const store = useTerminalStore.getState()
      const term = store.terminals.find((t) => t.id === activeTerminalIdInPane)
      if (term?.needsAttention) {
        store.setTerminalNeedsAttention(activeTerminalIdInPane, false)
      }
    }
  }, [isActiveProject, isActivePane, setActivePane, pane.id, activeTerminalIdInPane])

  // Keyboard parity for the mouse acknowledgment above: a keystroke directed at this
  // pane's visible terminal is an explicit "I'm looking at it" signal, so clear the
  // highlight. Capture phase + a real key event means this never fires on a passive
  // tab-switch (which only auto-focuses the terminal, no keypress), avoiding the
  // flash-and-vanish that auto-clear-on-visibility caused.
  const handleKeyDownCapture = useCallback(() => {
    if (!activeTerminalIdInPane) return
    const store = useTerminalStore.getState()
    const term = store.terminals.find((t) => t.id === activeTerminalIdInPane)
    if (term?.needsAttention) {
      store.setTerminalNeedsAttention(activeTerminalIdInPane, false)
    }
  }, [activeTerminalIdInPane])

  const previewSpaceClass =
    panePreviewPosition === 'left'
      ? 'pl-6'
      : panePreviewPosition === 'right'
        ? 'pr-6'
        : panePreviewPosition === 'top'
          ? 'pt-6'
          : panePreviewPosition === 'bottom'
            ? 'pb-6'
            : ''

  const previewTranslateClass =
    panePreviewPosition === 'left'
      ? 'translate-x-2'
      : panePreviewPosition === 'right'
        ? '-translate-x-2'
        : panePreviewPosition === 'top'
          ? 'translate-y-2'
          : panePreviewPosition === 'bottom'
            ? '-translate-y-2'
            : ''

  return (
    <div
      data-pane-content={pane.id}
      className={cn(
        'flex flex-col h-full relative',
        // The mobile shell collapses a split to the active leaf, so the leaf
        // must read as a single-leaf workspace: no active-pane or fullscreen
        // ring (desktop rings unchanged).
        !isMobileWebShell &&
          isActivePane &&
          hasMultiplePanes &&
          !isFullscreenPane &&
          'ring-1 ring-primary/30',
        !isMobileWebShell &&
          isFullscreenPane &&
          `ring-1 ring-primary/30 rounded-xl ${OVERFLOW_CLIP}`
      )}
      onMouseDown={handleFocus}
      onKeyDownCapture={handleKeyDownCapture}
    >
      {!isMobileWebShell && (
        <WorkspaceTabBar
          paneId={pane.id}
          tabs={pane.tabs}
          activeTabId={pane.activeTabId}
          closingTerminalIds={closingTerminalIds}
          onCloseTerminal={onCloseTerminal}
          onRenameTerminal={onRenameTerminal}
          onCloseEditorTab={onCloseEditorTab}
          onCloseTabs={onCloseTabs}
          topRow={topRow ?? undefined}
          leading={topRow?.leftEdge && startSlotVisible ? <TopRowStartSlot /> : undefined}
        />
      )}

      {/* overflow-clip, not overflow-hidden: a hidden box is still a scroll
          container, so focus, scrollIntoView and the composer's caret reveal
          could leave an offset here that shifted every tab up above an empty
          band (#2324). A clip box cannot be scrolled at all. It is not a
          scroll container either, so its flex min-height is its content:
          min-h-0 lets it shrink under the tab bar in a short split. */}
      <div
        ref={paneBodyRef}
        data-pane-body=""
        className={`flex-1 min-h-0 ${OVERFLOW_CLIP} bg-terminal-bg relative h-full`}
      >
        <div
          className={cn(
            'w-full h-full relative transition-[padding] duration-150 ease-out motion-reduce:transition-none',
            previewSpaceClass
          )}
        >
          {(panePreviewPosition === 'left' || panePreviewPosition === 'right') && (
            <div
              className={cn(
                'absolute top-0 bottom-0 w-5 rounded-sm border border-primary/40 bg-primary/10 pointer-events-none',
                panePreviewPosition === 'left' ? 'left-0' : 'right-0'
              )}
            />
          )}
          {(panePreviewPosition === 'top' || panePreviewPosition === 'bottom') && (
            <div
              className={cn(
                'absolute left-0 right-0 h-5 rounded-sm border border-primary/40 bg-primary/10 pointer-events-none',
                panePreviewPosition === 'top' ? 'top-0' : 'bottom-0'
              )}
            />
          )}

          <div
            className={cn(
              'w-full h-full relative transition-transform duration-150 ease-out',
              previewTranslateClass
            )}
          >
            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'terminal' } => t.type === 'terminal')
              .map((tab) => {
                const terminal = terminalsInPane.find((t) => t.id === tab.terminalId)
                if (!terminal) {
                  return null
                }
                // CRITICAL: Only skip rendering if terminal doesn't have a PTY
                // ID yet — this prevents spawn loops when workspace tabs aren't
                // fully synced. For agent terminals with a ptyId, ConnectedTerminal
                // MUST mount so it can attach the renderer (which sets
                // rendererAttachmentCount to 1). Instead of blocking the mount,
                // we overlay the agent loading icon on top until the renderer
                // attaches — see the overlay div after ConnectedTerminal.
                if (!terminal.ptyId) {
                  const isVisible = visibleTabId === tab.id
                  const isAgent = terminal.kind === 'agent' && !!terminal.agentId
                  return (
                    <div
                      key={tab.id}
                      className={
                        isVisible
                          ? 'w-full h-full flex flex-col items-center justify-center gap-3'
                          : 'hidden'
                      }
                    >
                      {isAgent ? (
                        <>
                          <span className="animate-pulse motion-reduce:animate-none">
                            <AgentIcon agentId={terminal.agentId!} className="h-16 w-16" />
                          </span>
                          <span className="text-sm text-muted-foreground">
                            Starting {terminal.agentName ?? terminal.name}…
                          </span>
                        </>
                      ) : (
                        <span className="text-sm text-muted-foreground">Connecting…</span>
                      )}
                    </div>
                  )
                }
                const isVisible = visibleTabId === tab.id
                const isAgentLoading =
                  terminal.kind === 'agent' &&
                  !!terminal.agentId &&
                  agentLoadingIds.has(terminal.id)
                const connectedTerminalSpawnOptions = {
                  projectId: terminal.projectId,
                  shell: terminal.shell,
                  cwd: terminal.cwd
                }
                return (
                  <div
                    key={tab.id}
                    className={cn(
                      isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS,
                      // In-app highlight: ring the whole terminal content when its
                      // process finished while unfocused. Distinct amber accent,
                      // inset so it stays inside the pane and clear of the
                      // active-pane primary ring and drop overlays. Pulse is
                      // disabled under prefers-reduced-motion.
                      terminal.needsAttention &&
                        'rounded-sm ring-2 ring-inset ring-warning/70 animate-pulse motion-reduce:animate-none'
                    )}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <ConnectedTerminal
                        terminalId={terminal.ptyId}
                        storeTerminalId={terminal.id}
                        autoSpawn={false}
                        spawnOptions={connectedTerminalSpawnOptions}
                        onBoundToStoreTerminal={(ptyId) => {
                          if (terminal.ptyId !== ptyId) {
                            setTerminalPtyId(terminal.id, ptyId)
                          }
                        }}
                        initialScrollback={terminal.pendingScrollback}
                        initialModes={terminal.pendingModes}
                        className="w-full h-full"
                        isVisible={isVisible}
                        isActivePane={isActivePane}
                      />
                    </Suspense>
                    {/* Agent loading overlay: shown until ConnectedTerminal attaches
											the renderer (rendererAttachmentCount flips to 1). Covers the
											xterm div with a centered pulsing icon so the user sees feedback. */}
                    {isAgentLoading && (
                      <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-background/95">
                        <span className="animate-pulse motion-reduce:animate-none">
                          <AgentIcon
                            agentId={terminal.agentId!}
                            name={terminal.agentName}
                            className="h-16 w-16"
                          />
                        </span>
                        <span className="text-sm text-muted-foreground">
                          Starting {terminal.agentName ?? terminal.name}…
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}

            {/* The editor store is one global store swapped per project, so a
                hidden tree's editor tabs would show another project's files:
                render them only while this project is on screen. */}
            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'editor' } => t.type === 'editor')
              .filter(() => isActiveProject)
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <EditorPanel filePath={tab.filePath} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'browser' } => t.type === 'browser')
              .map((tab) => {
                const isVisible = visibleBrowserTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <BrowserPanel browserTabId={tab.browserTabId} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'canvas' } => t.type === 'canvas')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <CanvasPanel
                        projectId={tab.projectId}
                        docPath={tab.docPath}
                        isVisible={isVisible}
                      />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'git' } => t.type === 'git')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <GitPanel cwd={tab.cwd} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'git-history' } => t.type === 'git-history')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <GitHistoryPanel cwd={tab.cwd} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'automations' } => t.type === 'automations')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <AutomationsPanel projectId={tab.projectId} isVisible={isVisible} />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'github-item' } => t.type === 'github-item')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <GithubItemPanel
                        cwd={tab.cwd}
                        repo={tab.repo}
                        kind={tab.kind}
                        number={tab.number}
                        isVisible={isVisible}
                      />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'diff' } => t.type === 'diff')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <DiffTab
                        cwd={tab.cwd}
                        path={tab.path}
                        staged={tab.staged}
                        isVisible={isVisible}
                      />
                    </Suspense>
                  </div>
                )
              })}

            {pane.tabs
              .filter((t): t is WorkspaceTab & { type: 'commit-diff' } => t.type === 'commit-diff')
              .map((tab) => {
                const isVisible = visibleTabId === tab.id
                return (
                  <div
                    key={tab.id}
                    className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  >
                    <Suspense fallback={<PaneSkeleton />}>
                      <CommitDiffTab
                        cwd={tab.cwd}
                        commit={tab.commit}
                        path={tab.path}
                        oldPath={tab.oldPath}
                        isVisible={isVisible}
                      />
                    </Suspense>
                  </div>
                )
              })}

            {chatTiers.map(({ tab, key, tier, isVisible }) => {
              if (tier === 'cold') {
                // Cold: no heavy panel DOM or store subscription is mounted.
                // The acp store keeps the minimal session/index record, the
                // composer draft persists, and scroll memory restores lazily.
                return null
              }
              return (
                // Mount fade: a chat tab that appears while the launcher
                // exits reveals its content gradually — the text doesn't
                // pop in behind the morphing composer.
                // mountKey (not tab.id): remapAgentChatSession swaps the
                // tab id placeholder→real session, and keying on id would
                // unmount the whole chat panel — a blank flash + fade
                // replay. The stable key turns it into a sessionId prop
                // change on the same mounted AgentChatPanel.
                <motion.div
                  key={key}
                  className={isVisible ? 'w-full h-full' : INACTIVE_TAB_PANE_CLASS}
                  data-chat-tab-state={isVisible ? 'visible' : 'hidden'}
                  data-chat-tab-tier={tier}
                  data-chat-tab-session={tab.sessionId}
                  initial={reducedMotion ? false : { opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ duration: 0.22, ease: 'easeOut' }}
                >
                  <Suspense fallback={<PaneSkeleton />}>
                    <AgentChatPanel
                      sessionId={tab.sessionId}
                      isVisible={isVisible}
                      memoryKey={key}
                    />
                  </Suspense>
                </motion.div>
              )
            })}

            {/* Launcher→chat handoff boundary: the launcher unmounts through
                AnimatePresence so its exit choreography (composer morph /
                in-place dismiss) can play instead of a hard cut. The wrapper
                stays pointer-events-none — the launcher root re-enables them
                while present — so the fresh tab is interactive mid-exit. */}
            <AnimatePresence initial={false}>
              {isActiveProject && pane.tabs.length === 0 ? (
                <motion.div
                  key={`agent-launcher-${pane.id}`}
                  className="pointer-events-none absolute inset-0"
                  initial={false}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={launcherExitTransition}
                >
                  {hostBotSlug ? (
                    <BotWorkspaceWelcome botSlug={hostBotSlug} paneId={pane.id} />
                  ) : (
                    /* ADR-004.5: agent launch + plain terminal picker */
                    <AgentLauncher target={{ kind: 'pane', paneId: pane.id }} />
                  )}
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>
        </div>

        {/* AnimatePresence lets the overlay's exit fade play on drop/dragend
            instead of vanishing the moment isDragging flips off. */}
        <AnimatePresence initial={false}>
          {isDragging && !isFullscreenPane && !fileDragOnChatSurface && (
            <DropZoneOverlay key={`drop-zones-${pane.id}`} paneId={pane.id} />
          )}
        </AnimatePresence>
      </div>

      {/* ADR-004.5 overlay: pane-level so Ctrl+T covers tab bar + content. Same
          handoff boundary as the empty-pane launcher — launch/dismiss plays
          the launcher's own exit choreography instead of cutting away. The
          visual backdrop + close control live inside AgentLauncher so their
          fades can branch on launch vs dismiss; the wrapper stays
          pointer-events-none (the launcher root re-enables hits while
          present) so the pane is interactive mid-exit. */}
      <AnimatePresence initial={false}>
        {isActiveProject && agentLauncherPaneId === pane.id && pane.tabs.length > 0 ? (
          <motion.div
            key={`agent-launcher-overlay-${pane.id}`}
            className={cn(
              'pointer-events-none absolute z-30 flex flex-col',
              // A top-edge pane keeps its whole top row (tabs, drag space,
              // window controls) uncovered.
              topRow?.topEdge ? 'inset-x-0 bottom-0 top-11' : 'inset-0'
            )}
            role="dialog"
            aria-modal="true"
            aria-label="Agent launcher"
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={launcherExitTransition}
            onKeyDown={(e) => {
              // An Esc that bubbles out of a portaled selector (Radix prevents the
              // Esc it consumes; any other React-tree portal sits outside this
              // wrapper) belongs to that layer, not to the launcher.
              if (
                e.key === 'Escape' &&
                !e.defaultPrevented &&
                e.currentTarget.contains(e.target as Node)
              ) {
                useWorkspaceStore.getState().hideAgentLauncher()
              }
            }}
          >
            {hostBotSlug ? (
              <BotWorkspaceWelcome botSlug={hostBotSlug} paneId={pane.id} />
            ) : (
              <AgentLauncher target={{ kind: 'pane', paneId: pane.id }} />
            )}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}
