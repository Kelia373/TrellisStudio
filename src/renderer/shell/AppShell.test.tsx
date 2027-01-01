import { render } from '@testing-library/react'
import { createMemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppShell, type AppShellProps } from './AppShell'

const { mockUseSharedAppEffects, mockUseWhatsNew } = vi.hoisted(() => ({
  mockUseSharedAppEffects: vi.fn(() => undefined),
  mockUseWhatsNew: vi.fn(() => ({
    isOpen: false,
    version: '1.2.3',
    notes: 'Notes',
    htmlUrl: 'https://example.com/releases/1.2.3',
    close: vi.fn()
  }))
}))

vi.mock('./use-shared-app-effects', () => ({
  useSharedAppEffects: mockUseSharedAppEffects
}))

vi.mock('@/hooks/use-whats-new', () => ({
  useWhatsNew: mockUseWhatsNew
}))

vi.mock('@/components/agents/BrowserAuthDialog', () => ({
  BrowserAuthDialogHost: () => <div data-testid="browser-auth-host" />
}))
vi.mock('@/components/agents/BrowserConsentCardHost', () => ({
  BrowserConsentCardHost: () => <div data-testid="browser-consent-host" />
}))
vi.mock('@/components/agents/CodexCliAuthSync', () => ({
  CodexCliAuthSync: () => <div data-testid="codex-cli-auth-sync" />
}))
vi.mock('@/components/comu/ComuConsentCardHost', () => ({
  ComuConsentCardHost: () => <div data-testid="comu-consent-host" />
}))
vi.mock('@/components/external-link/ExternalLinkConfirm', () => ({
  ExternalLinkConfirmHost: () => <div data-testid="external-link-host" />
}))
vi.mock('@/components/settings/McpOAuthPasteDialog', () => ({
  McpOAuthPasteDialogHost: () => <div data-testid="mcp-oauth-paste-host" />
}))
vi.mock('@/components/GlobalContextMenu', () => ({
  GlobalContextMenu: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="global-context-menu">{children}</div>
  )
}))
vi.mock('@/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children, context }: { children: React.ReactNode; context?: string }) => (
    <div data-testid="error-boundary" data-context={context}>
      {children}
    </div>
  )
}))
vi.mock('@/components/ui/sonner', () => ({
  Toaster: () => <div data-testid="toaster" />
}))
vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tooltip-provider">{children}</div>
  )
}))
vi.mock('@/components/WhatsNewModal', () => ({
  WhatsNewModal: (props: { isOpen: boolean; version: string }) => (
    <div
      data-testid="whats-new-modal"
      data-open={String(props.isOpen)}
      data-version={props.version}
    />
  )
}))

function makeRouter() {
  return createMemoryRouter([{ path: '/', element: <div data-testid="route-body">home</div> }], {
    initialEntries: ['/']
  })
}

function renderShell(overrides: Partial<AppShellProps> = {}) {
  return render(
    <AppShell
      router={makeRouter()}
      whatsNewEnabled
      hostEffects={<div data-testid="host-effects" />}
      hostContent={<div data-testid="host-content" />}
      {...overrides}
    />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUseWhatsNew.mockReturnValue({
    isOpen: false,
    version: '1.2.3',
    notes: 'Notes',
    htmlUrl: 'https://example.com/releases/1.2.3',
    close: vi.fn()
  })
})

describe('AppShell shared wiring', () => {
  it('renders the shared provider/boundary/host/router/modal tree for both hosts', () => {
    const { getByTestId } = renderShell()

    expect(getByTestId('error-boundary').getAttribute('data-context')).toBe('App Root')
    expect(getByTestId('global-context-menu')).toBeTruthy()
    for (const id of [
      'external-link-host',
      'browser-auth-host',
      'codex-cli-auth-sync',
      'mcp-oauth-paste-host',
      'browser-consent-host',
      'comu-consent-host',
      'route-body',
      'whats-new-modal',
      'toaster',
      'host-effects',
      'host-content'
    ]) {
      expect(getByTestId(id)).toBeTruthy()
    }
    expect(mockUseSharedAppEffects).toHaveBeenCalledTimes(1)
    expect(mockUseWhatsNew).toHaveBeenCalledTimes(1)
  })

  it('does not mount shared or host effects until the host releases the startup gate', () => {
    const { queryByTestId, rerender } = renderShell({ effectsReady: false })

    expect(mockUseSharedAppEffects).not.toHaveBeenCalled()
    expect(queryByTestId('host-effects')).toBeNull()
    // Global hosts and router still mount before effects (desktop startup gate).
    expect(queryByTestId('route-body')).not.toBeNull()

    rerender(
      <AppShell
        router={makeRouter()}
        whatsNewEnabled
        effectsReady
        hostEffects={<div data-testid="host-effects" />}
      />
    )
    expect(mockUseSharedAppEffects).toHaveBeenCalledTimes(1)
    expect(queryByTestId('host-effects')).not.toBeNull()
  })

  it('lets the host gate replace effects, hosts and router while keeping Toaster outside', () => {
    const { queryByTestId } = renderShell({
      wrapContent: () => <div data-testid="setup-gate-swap" />
    })

    expect(queryByTestId('setup-gate-swap')).not.toBeNull()
    expect(mockUseSharedAppEffects).not.toHaveBeenCalled()
    expect(queryByTestId('host-effects')).toBeNull()
    expect(queryByTestId('host-content')).toBeNull()
    expect(queryByTestId('route-body')).toBeNull()
    // Setup-wizard errors still toast.
    expect(queryByTestId('toaster')).not.toBeNull()
    // What's New state still respects hook-order stability outside the gate.
    expect(mockUseWhatsNew).toHaveBeenCalledTimes(1)
  })

  it('gates the What’s New modal through the host capability prop', () => {
    mockUseWhatsNew.mockReturnValue({
      isOpen: true,
      version: '9.9.9',
      notes: null,
      htmlUrl: null,
      close: vi.fn()
    })

    const closed = renderShell({ whatsNewEnabled: false })
    const closedModal = closed.getByTestId('whats-new-modal')
    expect(closedModal.getAttribute('data-open')).toBe('false')
    expect(closedModal.getAttribute('data-version')).toBe('9.9.9')
    closed.unmount()

    const open = renderShell({ whatsNewEnabled: true })
    expect(open.getByTestId('whats-new-modal').getAttribute('data-open')).toBe('true')
  })

  it('preserves host provider wrappers and error boundary context', () => {
    const { getByTestId } = renderShell()
    expect(getByTestId('tooltip-provider')).toBeTruthy()
    expect(getByTestId('error-boundary').getAttribute('data-context')).toBe('App Root')
  })
})
