import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountAvailabilitySnapshot } from '@/lib/account-availability'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { useQuotaStore } from '@/stores/quota-store'

const availabilityMock = vi.hoisted(() => ({
  outcome: {
    ok: true,
    data: {
      generatedAt: 1,
      accounts: [],
      currentAccounts: {}
    } as AccountAvailabilitySnapshot
  } as { ok: boolean; data?: AccountAvailabilitySnapshot; message?: string }
}))

vi.mock('@/lib/account-availability', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/account-availability')>()
  return {
    ...actual,
    getAccountAvailability: vi.fn(async () => availabilityMock.outcome)
  }
})

import {
  type ActivatedAgents,
  filterActivatedAgentEntries,
  useActivatedAgents
} from './use-activated-agents'

function config(id: string, name: string): StoredAgentConfig {
  return {
    id: `acp-registry:${id}`,
    configId: `acp-registry:${id}`,
    name,
    command: id,
    args: [],
    env: {},
    allowTerminal: false,
    templateId: id
  }
}

function entry(id: string, name: string): SupportedAcpAgentEntry {
  const c = config(id, name)
  return {
    id,
    configId: c.configId ?? c.id,
    agent: { id, name, version: '', description: '', distribution: {} },
    config: c,
    status: 'ready',
    installed: true,
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

const ENTRIES = [
  entry('command-code-acp', 'Command Code'),
  entry('opencode', 'OpenCode'),
  entry('gemini', 'Gemini CLI'),
  entry('codex-acp', 'Codex'),
  entry('antigravity-acp', 'Antigravity')
]

function snapshot(accounts: AccountAvailabilitySnapshot['accounts']): AccountAvailabilitySnapshot {
  return { generatedAt: 1, accounts, currentAccounts: {} }
}

function account(
  over: Partial<AccountAvailabilitySnapshot['accounts'][number]> & {
    accountKey: string
    accountId: string
    provider: string
    agentId: string
  }
): AccountAvailabilitySnapshot['accounts'][number] {
  return {
    displayName: over.accountId,
    status: 'signed_in',
    isDefault: true,
    canCreateSession: true,
    canRoute: true,
    models: [],
    legacyAccountKeys: [],
    ...over
  }
}

beforeEach(() => {
  useQuotaStore.getState().resetForTests()
  availabilityMock.outcome = { ok: true, data: snapshot([]) }
})

describe('activated agent selector filter', () => {
  const ACTIVATED: ActivatedAgents = {
    loaded: true,
    oauthActiveAgentIds: new Set(['command-code-acp']),
    apiActiveAgentIds: new Set(['opencode'])
  }

  it('only admits agents backed by an activated OAuth or API account', () => {
    expect(
      filterActivatedAgentEntries(ENTRIES, ACTIVATED, null, {
        purpose: 'default-config'
      }).map((e) => e.id)
    ).toEqual(['command-code-acp', 'opencode'])
  })

  it('keeps a current historical binding read-only with a reason, never as a default choice', () => {
    const history = filterActivatedAgentEntries(ENTRIES, ACTIVATED, 'acp-registry:gemini', {
      purpose: 'history'
    })
    expect(history.map((e) => e.id)).toEqual(['command-code-acp', 'opencode', 'gemini'])
    const gemini = history.find((e) => e.id === 'gemini')
    expect(gemini?.selectionReadOnly).toBe(true)
    expect(gemini?.selectionUnavailableReason).toBeTruthy()

    expect(
      filterActivatedAgentEntries(ENTRIES, ACTIVATED, 'acp-registry:gemini', {
        purpose: 'default-config',
        strict: true
      }).map((e) => e.id)
    ).toEqual(['command-code-acp', 'opencode'])
  })

  it('projects the unified snapshot into OAuth and API activation sets', async () => {
    availabilityMock.outcome = {
      ok: true,
      data: snapshot([
        account({
          accountKey: 'commandcode:work',
          accountId: 'work',
          provider: 'commandcode',
          agentId: 'command-code-acp'
        }),
        account({
          accountKey: 'claude:default',
          accountId: 'default',
          provider: 'claude',
          agentId: 'claude-acp',
          status: 'signed_out',
          canCreateSession: false,
          canRoute: false,
          unavailableReason: 'signed out'
        }),
        account({
          accountKey: 'provider:apip-ok',
          accountId: 'apip-ok',
          provider: 'api',
          agentId: 'opencode'
        }),
        account({
          accountKey: 'provider:apip-nokey',
          accountId: 'apip-nokey',
          provider: 'api',
          agentId: 'codex-acp',
          status: 'missing_credentials',
          canCreateSession: false,
          canRoute: false,
          unavailableReason: 'no API key'
        })
      ])
    }
    const { result } = renderHook(() => useActivatedAgents())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect([...result.current.oauthActiveAgentIds]).toEqual(['command-code-acp'])
    expect([...result.current.apiActiveAgentIds]).toEqual(['opencode'])
  })

  it('keeps the catalogue unchanged while no account source has resolved (non-strict)', () => {
    const unknown: ActivatedAgents = {
      loaded: false,
      oauthActiveAgentIds: new Set(),
      apiActiveAgentIds: new Set()
    }
    expect(filterActivatedAgentEntries(ENTRIES, unknown, null)).toHaveLength(ENTRIES.length)
  })
})
