import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MotionConfig } from 'framer-motion'
import type { ReactNode } from 'react'
import { RouterProvider } from 'react-router-dom'
import { BrowserAuthDialogHost } from '@/components/agents/BrowserAuthDialog'
import { BrowserConsentCardHost } from '@/components/agents/BrowserConsentCardHost'
import { CodexCliAuthSync } from '@/components/agents/CodexCliAuthSync'
import { ComuConsentCardHost } from '@/components/comu/ComuConsentCardHost'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ExternalLinkConfirmHost } from '@/components/external-link/ExternalLinkConfirm'
import { GlobalContextMenu } from '@/components/GlobalContextMenu'
import { McpOAuthPasteDialogHost } from '@/components/settings/McpOAuthPasteDialog'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useWhatsNew } from '@/hooks/use-whats-new'
import { WhatsNewModal } from '../components/WhatsNewModal'
import type { AppRouter } from './app-router'
import { useSharedAppEffects } from './use-shared-app-effects'

// TODO(renderer-upgrade-adrs / ADR-xterm-renderer-upgrade): enforce the xterm 6.1
// production baseline and ensure the DOM renderer fallback path works correctly.
// A build/CI/runtime gate (e.g. checkRendererVersion helper) should verify the
// installed @xterm/xterm version is on the expected 6.1 line.
// initialization or a check-renderer-whitelist CI job). Do not rely on comments alone.

const queryClient = new QueryClient()

function SharedAppEffects(): null {
  useSharedAppEffects()
  return null
}

export interface AppShellProps {
  /** Router created once by the host root after its bootstrap prep. */
  router: AppRouter
  /** Host-gated What's New permission (web disables it; desktop enables it). */
  whatsNewEnabled: boolean
  /**
   * Whether the effect subtree may mount. Desktop flips this true only after
   * the hidden window has been shown; web always mounts it once past its
   * setup gate.
   */
  effectsReady?: boolean
  /** Host-only effect hooks (DOM/Tauri listeners), mounted with the effects. */
  hostEffects?: ReactNode
  /** Host-only rendered components inside the gate (e.g. web DirectoryPicker). */
  hostContent?: ReactNode
  /**
   * Host gate wrapper around the main tree. Web wraps in `ServerSetupGate` so
   * setup mode replaces effects, hosts and router; Toaster stays outside.
   */
  wrapContent?: (content: ReactNode) => ReactNode
}

/**
 * Shared application shell consumed by both renderer roots.
 *
 * Owns the provider stack, `ErrorBoundary context="App Root"`,
 * `<GlobalContextMenu>`, shared global hosts, the router provider, What's New
 * modal and Toaster. Host-specific capabilities are injected as props/nodes by
 * `App.tsx` (web) and `TauriApp.tsx` (desktop); this component never branches
 * on the runtime environment.
 */
export function AppShell({
  router,
  whatsNewEnabled,
  effectsReady = true,
  hostEffects,
  hostContent,
  wrapContent
}: AppShellProps): React.JSX.Element {
  const whatsNew = useWhatsNew()

  const content = (
    <>
      {effectsReady ? (
        <>
          <SharedAppEffects />
          {hostEffects}
        </>
      ) : null}
      <ExternalLinkConfirmHost />
      {hostContent}
      {/* Headless ACP auth: global host for the browser-open paste-back dialog. */}
      <BrowserAuthDialogHost />
      <CodexCliAuthSync />
      {/* Web MCP OAuth paste-back: renders nothing on desktop. */}
      <McpOAuthPasteDialogHost />
      {/* Agent browser-automation consent fallback (CAP-5). */}
      <BrowserConsentCardHost />
      <ComuConsentCardHost />
      <RouterProvider router={router} future={{ v7_startTransition: true }} />
      <WhatsNewModal
        isOpen={whatsNewEnabled && whatsNew.isOpen}
        version={whatsNew.version}
        notes={whatsNew.notes}
        htmlUrl={whatsNew.htmlUrl}
        onClose={whatsNew.close}
      />
    </>
  )

  const gatedContent = wrapContent ? wrapContent(content) : content

  return (
    <QueryClientProvider client={queryClient}>
      {/* framer-motion follows the OS "reduce motion" setting app-wide:
          transform and layout animations are skipped, opacity stays. */}
      <MotionConfig reducedMotion="user">
        <TooltipProvider delayDuration={80} skipDelayDuration={300}>
          <GlobalContextMenu>
            <ErrorBoundary context="App Root">
              {gatedContent}
              {/* Kept outside the host gate so setup-wizard errors can toast. */}
              <Toaster />
            </ErrorBoundary>
          </GlobalContextMenu>
        </TooltipProvider>
      </MotionConfig>
    </QueryClientProvider>
  )
}
