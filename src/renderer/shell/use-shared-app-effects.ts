import { useEffect } from 'react'
import { useAntigravityLimitActions } from '@/components/chat/antigravity-account/limit-actions'
import { useAntigravityLimitProbe } from '@/components/chat/antigravity-account/limit-probe'
import { useClaudeLimitActions } from '@/components/chat/claude-account/limit-actions'
import { useCodexLimitActions } from '@/components/chat/codex-account/limit-actions'
import { useCodexLimitProbe } from '@/components/chat/codex-account/limit-probe'
import { useUpdateToast } from '@/components/UpdateAvailableToast'
import { useAcpAgents } from '@/hooks/use-acp-agents'
import { useAcpHistory } from '@/hooks/use-acp-history'
import { useAcpListeners } from '@/hooks/use-acp-listeners'
import { useAcpMcp } from '@/hooks/use-acp-mcp'
import { useAcpSessionResume } from '@/hooks/use-acp-session-resume'
import { useAcpUpdateChecks } from '@/hooks/use-acp-update-checks'
import { useAgentChatNotification } from '@/hooks/use-agent-chat-notification'
import { useAgentOverlayLoader } from '@/hooks/use-agent-overlay'
import { useAppSettingsLoader } from '@/hooks/use-app-settings'
import { useAutomationProposals } from '@/hooks/use-automation-proposals'
import { useChatNotifications } from '@/hooks/use-chat-notifications'
import { useAppliedColorThemeSync } from '@/hooks/use-color-theme'
import { useCrashRecovery } from '@/hooks/use-crash-recovery'
import { useCwd } from '@/hooks/use-cwd'
import { useExitCode } from '@/hooks/use-exit-code'
import { useGitBranch } from '@/hooks/use-git-branch'
import { useGitStatus } from '@/hooks/use-git-status'
import { useGitStatusRefresh } from '@/hooks/use-git-status-refresh'
import { useKeyboardShortcutsLoader } from '@/hooks/use-keyboard-shortcuts'
import { useAppliedLanguageSync } from '@/hooks/use-language'
import { useMenuUpdaterListener } from '@/hooks/use-menu-updater-listener'
import { usePersistenceErrorToasts } from '@/hooks/use-persistence-error-toasts'
import { usePreventFileDropNavigation } from '@/hooks/use-prevent-file-drop-navigation'
import { usePreventNativeContextMenu } from '@/hooks/use-prevent-native-context-menu'
import { useProjectGitBranch } from '@/hooks/use-project-git-branch'
import { useProjectIcon } from '@/hooks/use-project-icon'
import { useProjectRegistry } from '@/hooks/use-project-registry'
import { useQuotaProbeScheduler } from '@/hooks/use-quota-probe-scheduler'
import { useRemoteProjects } from '@/hooks/use-remote-projects'
import { useRenameNotice } from '@/hooks/use-rename-notice'
import { useShellLayoutHydration } from '@/hooks/use-shell-layout-hydration'
import { useSmoothWheelScroll } from '@/hooks/use-smooth-wheel-scroll'
import { useSSHSessionEvents } from '@/hooks/use-ssh-session-events'
import { useTerminalDetachedOutput } from '@/hooks/use-terminal-detached-output'
import { useTerminalExitNotification } from '@/hooks/use-terminal-exit-notification'
import { useTerminalIdleNotification } from '@/hooks/use-terminal-idle-notification'
import { useTerminalRestore } from '@/hooks/use-terminal-restore'
import { useTranslucentRailSync } from '@/hooks/use-translucent-rail'
import { useAppliedUiZoomSync } from '@/hooks/use-ui-zoom'
import { useUpdateCheck } from '@/hooks/use-updater'
import { useVisibilityState } from '@/hooks/use-visibility-state'
import { useWorktreeBranchRenamed } from '@/hooks/use-worktree-branch-renamed'
import { useTerminalAutoSave } from '@/hooks/useTerminalAutoSave'
import { primeServerCapability } from '@/lib/tauri-runtime'
import { ensureClientIdentity } from '@/lib/web-client-identity'

/**
 * Initialization shared by both renderer roots (`App.tsx` and `TauriApp.tsx`).
 *
 * Host-only capabilities stay outside this hook, injected by the outer root:
 * - Web: Alt-menu suppression (`usePreventAltMenu`), Rune fallback notice,
 *   server setup probe/gate, in-app directory picker, web-gated What's New.
 * - Desktop: window geometry/show gate, devtools shortcut blocker, notification
 *   click router, eager notification permission init.
 *
 * This hook contains no environment branches. Every listener-owning hook below
 * cleans up in its effect return (or uses the ref-counted
 * `useVisibilityState` monitor), so a StrictMode double-mount or a host
 * remount registers each listener once and tears it down on unmount.
 */
export function useSharedAppEffects(): void {
  // Versioned handshake identity (AD-4, AD-15): mint `deviceId` (localStorage)
  // and `clientInstanceId` (sessionStorage) at boot, before the first WS
  // handshake.
  useEffect(() => {
    ensureClientIdentity()
  }, [])

  // One-shot: prime the server write-admission capability cache from
  // `GET /health` so write-gated web surfaces reflect the server's admission
  // policy. No-op on desktop (local writes are always admitted).
  useEffect(() => {
    primeServerCapability()
  }, [])

  // Background Update Check: advisory only, never auto-applies (Q8/Q10).
  useAcpUpdateChecks()
  // Agent names, logos and brand colours from Trellis's registry.
  useAgentOverlayLoader()
  // Toast when a store write fails (value too large, partition full, ...).
  usePersistenceErrorToasts()
  useTerminalAutoSave()
  useTerminalRestore()
  useCrashRecovery()
  useTerminalDetachedOutput()
  useSSHSessionEvents()
  useCwd()
  useGitBranch()
  useProjectGitBranch()
  useGitStatusRefresh()
  useProjectIcon()
  useGitStatus()
  useExitCode()
  useAppSettingsLoader()
  // Unified quota probe: probes every activated OAuth/API account at startup
  // and on the persisted cadence, sharing one cache across every surface.
  useQuotaProbeScheduler()
  useAppliedLanguageSync()
  useAppliedColorThemeSync()
  useAppliedUiZoomSync()
  useTranslucentRailSync()
  useKeyboardShortcutsLoader()
  useProjectRegistry()
  useShellLayoutHydration()
  useMenuUpdaterListener()
  useUpdateCheck(!import.meta.env.DEV)
  useUpdateToast()
  useRenameNotice()
  useVisibilityState()
  useTerminalExitNotification()
  useTerminalIdleNotification()
  useAgentChatNotification()
  useRemoteProjects()
  useAcpListeners()
  useAcpAgents()
  useAcpHistory()
  // Worktree branch rename reconciliation + refresh.
  useWorktreeBranchRenamed()
  useAcpSessionResume()
  // Chat notifications (turn finished / permission waiting / question waiting).
  useChatNotifications()
  // A Claude/Codex/Antigravity chat at its account's limit continues on
  // another account, even off screen.
  useClaudeLimitActions()
  useCodexLimitActions()
  useCodexLimitProbe()
  useAntigravityLimitActions()
  useAntigravityLimitProbe()
  // A chat agent's proposed automation opens for review.
  useAutomationProposals()
  useAcpMcp()
  usePreventFileDropNavigation()
  // Suppress the native context menu app-wide (bubble phase) so portaled
  // overlays outside <GlobalContextMenu>'s Radix trigger subtree don't show
  // the native menu. Mounted on both roots for parity.
  usePreventNativeContextMenu()
  // Smooth inertial wheel scrolling for DOM scroll areas (ref-counted).
  useSmoothWheelScroll()
}
