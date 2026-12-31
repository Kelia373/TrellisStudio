/**
 * Multi-component integration for the OpenCode Build/Plan permission flow:
 * real permission-tiers + real acp-store + real ModeChip (no state mocking).
 * Only the Tauri IPC / persistence boundary is stubbed.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn()
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn()
}))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))
vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => false
}))
vi.mock('@/lib/acp-agents-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-agents-persistence')>()
  return {
    ...actual,
    loadAgentConfigs: vi.fn(async () => []),
    saveAgentConfigs: vi.fn(async () => {})
  }
})
vi.mock('@/lib/acp-history-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-history-persistence')>()
  return {
    ...actual,
    loadSessionIndex: vi.fn(async () => []),
    saveSessionIndex: vi.fn(async () => {}),
    saveSessionPayload: vi.fn(async () => {}),
    queueSessionPayloadSave: vi.fn(async () => {}),
    queueSessionPayloadDelete: vi.fn(async () => {}),
    loadSessionPayload: vi.fn(async () => null),
    loadSessionPayloadTail: vi.fn(async () => null)
  }
})
vi.mock('@/lib/acp-mcp-persistence', async (orig) => {
  const actual = await orig<typeof import('@/lib/acp-mcp-persistence')>()
  return {
    ...actual,
    loadMcpServers: vi.fn(async () => []),
    saveMcpServers: vi.fn(async () => {})
  }
})
vi.mock('@/lib/api', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/api')>()
  return {
    ...actual,
    persistenceApi: {
      read: vi.fn(async () => ({ success: false })),
      write: vi.fn(),
      writeDebounced: vi.fn(async () => ({ success: true })),
      delete: vi.fn(async () => ({ success: true }))
    }
  }
})
vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return { ...actual, useReducedMotion: () => true }
})

import { invoke } from '@tauri-apps/api/core'
import { _resetAcpTransportForTests } from '@/lib/acp-transport'
import { HOST_FULL_ACCESS_MODE_ID } from '@/lib/agents/permission-tiers'
import type { AcpSession } from '@/stores/acp-store'
import { agentReuseKey, useAcpStore } from '@/stores/acp-store'
import { FRESH, seedSession } from '@/stores/acp-store/testkit'
import { ModeChip } from './AgentHeader'

function OpenCodeModeChip(): React.JSX.Element | null {
  const session = useAcpStore((s) => s.sessions['sess-opencode'] as AcpSession | undefined)
  if (!session) return null
  return (
    <ModeChip
      session={session}
      disabled={false}
      onSelect={(modeId) => useAcpStore.getState().setMode('sess-opencode', modeId)}
    />
  )
}

function trigger(name: RegExp): HTMLElement {
  const match = screen
    .getAllByRole('button', { name })
    .find((button) => button.getAttribute('aria-haspopup') === 'dialog')
  if (!match) throw new Error(`No mode chip trigger named ${name}`)
  return match
}

function clickOption(name: string): void {
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByText(name))
}

describe('OpenCode build/plan permission flow (integration)', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    ;(invoke as ReturnType<typeof vi.fn>).mockReset()
    _resetAcpTransportForTests(null)
    useAcpStore.setState(FRESH)
    await useAcpStore
      .getState()
      .saveAgentConfig({ id: 'cfg-1', name: 'OpenCode', command: 'opencode', args: [], env: {} })
    seedSession('sess-opencode', 'agent-9', false)
    useAcpStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        'sess-opencode': {
          ...s.sessions['sess-opencode'],
          modes: {
            currentModeId: 'build',
            availableModes: [
              { id: 'build', name: 'Build' },
              { id: 'plan', name: 'Plan' }
            ]
          }
        }
      },
      configToLiveAgent: { ...s.configToLiveAgent, [agentReuseKey('cfg-1', '/work')]: 'agent-9' }
    }))
  })

  it('shows Ask initially, sends full access through the host, and confirms downgrade', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (command: string, args: Record<string, unknown>) => {
        calls.push({ command, args })
        return undefined
      }
    )

    render(<OpenCodeModeChip />)

    // 1. Initial build mode is conservative Ask: no dangerous warning pill.
    const initial = trigger(/^Ask for approval$/)
    expect(initial).not.toHaveAttribute('data-mode-risk')
    expect(initial).toHaveAttribute('data-permission-tier', 'ask')

    // 2. The menu offers full access through the host-managed tier.
    fireEvent.click(initial)
    const fullRow = screen
      .getByTestId('mode-chip-options')
      .querySelector<HTMLButtonElement>('[data-tier="full-access"]')
    expect(fullRow).not.toBeNull()
    expect(fullRow).not.toBeDisabled()
    expect(fullRow?.getAttribute('data-host-full-access')).toBe('true')
    clickOption('Full access')

    await waitFor(() =>
      expect(calls.map((call) => call.command)).toContain('acp_set_session_full_access')
    )
    expect(calls.map((call) => call.command)).not.toContain('acp_set_mode')
    const fullCall = calls.find((call) => call.command === 'acp_set_session_full_access')
    expect(fullCall?.args).toMatchObject({ sessionId: 'sess-opencode', enabled: true })
    await waitFor(() =>
      expect(trigger(/^Full access$/)).toHaveAttribute('data-mode-risk', 'danger')
    )
    const state = useAcpStore.getState().sessions['sess-opencode']
    expect(state.hostFullAccess).toBe(true)
    expect(state.hostPermissionTier).toBe('full-access')
    expect(state.modes?.currentModeId).toBe('build')

    // 3. Switching back to Ask confirms the downgrade and drops the danger pill.
    calls.length = 0
    fireEvent.click(trigger(/^Full access$/))
    clickOption('Ask for approval')
    await waitFor(() => {
      const commands = calls.map((call) => call.command)
      expect(commands).toContain('acp_set_session_full_access')
      expect(commands).toContain('acp_set_mode')
    })
    expect(
      calls.find((call) => call.command === 'acp_set_session_full_access')?.args
    ).toMatchObject({ sessionId: 'sess-opencode', enabled: false })
    expect(calls.find((call) => call.command === 'acp_set_mode')?.args).toMatchObject({
      modeId: 'build'
    })
    await waitFor(() => expect(trigger(/^Ask for approval$/)).not.toHaveAttribute('data-mode-risk'))
    const after = useAcpStore.getState().sessions['sess-opencode']
    expect(after.hostFullAccess).toBe(false)
    expect(after.modes?.currentModeId).toBe('build')
    // Full access is never sent as a raw native mode to this engine.
    expect(calls.some((call) => call.args.modeId === HOST_FULL_ACCESS_MODE_ID)).toBe(false)
  })

  it('keeps the confirmed permission unchanged when the model changes', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    ;(invoke as ReturnType<typeof vi.fn>).mockImplementation(
      async (command: string, args: Record<string, unknown>) => {
        calls.push({ command, args })
        return undefined
      }
    )

    render(<OpenCodeModeChip />)
    fireEvent.click(trigger(/^Ask for approval$/))
    clickOption('Full access')
    await waitFor(() =>
      expect(trigger(/^Full access$/)).toHaveAttribute('data-mode-risk', 'danger')
    )
    expect(calls.map((call) => call.command)).toContain('acp_set_session_full_access')

    // Add a model catalog and switch models inside the same agent/session.
    useAcpStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        'sess-opencode': {
          ...s.sessions['sess-opencode'],
          models: {
            currentModelId: 'model-a',
            availableModels: [
              { modelId: 'model-a', name: 'Model A' },
              { modelId: 'model-b', name: 'Model B' }
            ]
          }
        }
      },
      configToLiveAgent: { ...s.configToLiveAgent, [agentReuseKey('cfg-1', '/work')]: 'agent-9' }
    }))
    calls.length = 0
    await act(async () => {
      await useAcpStore.getState().setModel('sess-opencode', 'model-b')
    })
    expect(calls.map((call) => call.command)).toContain('acp_set_model')
    expect(calls.map((call) => call.command)).not.toContain('acp_set_mode')
    expect(calls.map((call) => call.command)).not.toContain('acp_set_session_full_access')

    const after = useAcpStore.getState().sessions['sess-opencode']
    expect(after.models?.currentModelId).toBe('model-b')
    expect(after.hostFullAccess).toBe(true)
    expect(after.hostPermissionTier).toBe('full-access')
    expect(after.permission?.effectiveTier ?? 'full-access').toBe('full-access')
    expect(trigger(/^Full access$/)).toHaveAttribute('data-mode-risk', 'danger')
  })
})
