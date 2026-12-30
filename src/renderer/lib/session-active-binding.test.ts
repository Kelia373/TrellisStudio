import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelPool } from '@/lib/model-pools-api'
import {
  cachedSessionBinding,
  persistSessionActiveBinding,
  readBindingCache,
  resolveInitialSessionBinding,
  writeBindingCache
} from '@/lib/session-active-binding'

vi.mock('@/lib/model-pools-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/model-pools-api')>()
  return {
    ...actual,
    getSessionActiveBinding: vi.fn(async () => ({ ok: true, data: null })),
    setSessionActiveBinding: vi.fn(async (_id: string, binding: unknown) => ({
      ok: true,
      data: binding
    }))
  }
})

const pool: ModelPool = {
  id: 'pool_custom',
  name: '主力通道',
  entries: [
    {
      id: 's1',
      accountId: 'a',
      agentId: 'opencode',
      modelId: 'm1',
      enabled: true,
      requireConfirm: false
    },
    {
      id: 's2',
      accountId: 'b',
      agentId: 'codex',
      modelId: 'm2',
      thinkingLevel: 'high',
      enabled: true,
      requireConfirm: false
    }
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 500, cooldownSecs: 120 }
}

const configs = [
  { id: 'opencode', name: 'OpenCode' },
  { id: 'codex', name: 'Codex' }
]

afterEach(() => {
  globalThis.localStorage?.clear()
})

describe('session active binding decoupling (Item 221)', () => {
  it('keeps an existing session binding when the Bot defaults change', async () => {
    const oldBotBinding = {
      kind: 'acp' as const,
      agentId: 'opencode',
      model: 'old-model',
      thoughtLevel: 'medium'
    }
    const oldSession = resolveInitialSessionBinding({
      engineBinding: oldBotBinding,
      agentConfigs: configs,
      pools: [],
      cooldowns: {},
      nowMs: 1_000,
      lastSelectedAgentId: null
    })
    await persistSessionActiveBinding('s-old', oldSession)
    expect(cachedSessionBinding('s-old')).toEqual(oldSession)

    // The user edits the Bot's default agent/model: only new sessions change.
    const newBotBinding = {
      kind: 'acp' as const,
      agentId: 'codex',
      model: 'new-model',
      thoughtLevel: 'high'
    }
    const newSession = resolveInitialSessionBinding({
      engineBinding: newBotBinding,
      agentConfigs: configs,
      pools: [],
      cooldowns: {},
      nowMs: 2_000,
      lastSelectedAgentId: null
    })
    expect(newSession.agentId).toBe('codex')
    expect(newSession.modelId).toBe('new-model')

    // The old chat still resumes on its own snapshot (not Codex/new-model).
    expect(cachedSessionBinding('s-old')).toMatchObject({
      agentId: 'opencode',
      modelId: 'old-model',
      thinkingLevel: 'medium'
    })
  })

  it('picks the first usable custom-pool slot and honours shared cooldowns', () => {
    const binding = resolveInitialSessionBinding({
      engineBinding: { kind: 'acp', agentId: 'opencode', poolId: 'pool_custom' },
      agentConfigs: configs,
      pools: [pool],
      cooldowns: {
        a: { accountKey: 'a', status: 'paused', untilTs: null, updatedAt: 1 }
      },
      nowMs: 1_000,
      lastSelectedAgentId: null
    })
    expect(binding).toEqual({
      accountId: 'b',
      agentId: 'codex',
      modelId: 'm2',
      thinkingLevel: 'high',
      poolId: 'pool_custom'
    })
  })

  it('keeps the pool id when every slot is blocked, and defaults legacy bots to auto', () => {
    const exhausted = resolveInitialSessionBinding({
      engineBinding: { kind: 'acp', agentId: 'opencode', poolId: 'pool_custom' },
      agentConfigs: configs,
      pools: [pool],
      cooldowns: {
        a: { accountKey: 'a', status: 'paused', untilTs: null, updatedAt: 1 },
        b: { accountKey: 'b', status: 'cooldown', untilTs: 99_999, updatedAt: 1 }
      },
      nowMs: 1_000,
      lastSelectedAgentId: null
    })
    expect(exhausted.poolId).toBe('pool_custom')
    expect(exhausted.agentId).toBe('opencode')

    const legacy = resolveInitialSessionBinding({
      engineBinding: { kind: 'acp', agentId: 'opencode', model: 'gpt-5' },
      agentConfigs: configs,
      pools: [pool],
      cooldowns: {},
      nowMs: 1_000,
      lastSelectedAgentId: 'codex'
    })
    expect(legacy.agentId).toBe('opencode')
    expect(legacy.poolId).toBeUndefined()
    expect(legacy.modelId).toBe('gpt-5')
  })

  it('ignores malformed local cache entries', () => {
    writeBindingCache({})
    globalThis.localStorage?.setItem(
      'trellis.session-active-bindings.v1',
      JSON.stringify({ ok: { agentId: 'opencode' }, bad: { agentId: '' }, nope: 4 })
    )
    expect(Object.keys(readBindingCache())).toEqual(['ok'])
  })
})
