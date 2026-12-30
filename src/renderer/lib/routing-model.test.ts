import { describe, expect, it } from 'vitest'
import type { ModelPool, ModelPoolSlot, ProviderCooldown } from '@/lib/model-pools-api'
import {
  annotatePoolSlots,
  buildBreakpointAnchor,
  effectivePoolId,
  resolveEffectiveSlot,
  routeDisplayName
} from '@/lib/routing-model'

function slot(overrides: Partial<ModelPoolSlot> & { id: string }): ModelPoolSlot {
  return {
    accountId: `acct-${overrides.id}`,
    agentId: 'opencode',
    modelId: `model-${overrides.id}`,
    enabled: true,
    requireConfirm: false,
    ...overrides
  }
}

const pool: ModelPool = {
  id: 'pool_1',
  name: '团队主力',
  entries: [
    slot({ id: 's1', accountId: 'a' }),
    slot({ id: 's2', accountId: 'b', requireConfirm: true }),
    slot({ id: 's3', accountId: 'c' })
  ],
  retryPolicy: { transientRetries: 1, backoffMs: 500, cooldownSecs: 120 }
}

function cooldown(
  accountKey: string,
  status: ProviderCooldown['status'],
  untilTs?: number
): ProviderCooldown {
  return { accountKey, status, untilTs, updatedAt: 1 }
}

describe('routing-model naming and pool resolution', () => {
  it('uses only 自动路由 or the user pool name (never vendor/model names)', () => {
    expect(effectivePoolId(undefined)).toBe('auto')
    expect(effectivePoolId('  ')).toBe('auto')
    expect(routeDisplayName(undefined, [pool])).toBe('自动路由')
    expect(routeDisplayName('auto', [pool])).toBe('自动路由')
    expect(routeDisplayName('pool_1', [pool])).toBe('团队主力')
    expect(routeDisplayName('deleted_pool', [pool])).toBe('自动路由')
  })

  it('skips disabled, paused and unexpired cooldown slots in priority order', () => {
    const cooldowns = {
      a: cooldown('a', 'paused'),
      b: cooldown('b', 'cooldown', 10_000)
    }
    const annotated = annotatePoolSlots(pool, cooldowns, 5_000)
    expect(annotated.map((entry) => entry.availability)).toEqual([
      'paused',
      'cooldown',
      'available'
    ])
    expect(resolveEffectiveSlot(pool, cooldowns, 5_000)?.id).toBe('s3')
    // Once b's cooldown expires it becomes the first usable priority slot.
    expect(resolveEffectiveSlot(pool, cooldowns, 10_000)?.id).toBe('s2')
    expect(
      resolveEffectiveSlot(
        pool,
        { a: cooldown('a', 'paused'), b: cooldown('b', 'paused'), c: cooldown('c', 'paused') },
        5_000
      )
    ).toBeNull()
  })

  it('never resolves a fixed slot for the auto pool', () => {
    expect(resolveEffectiveSlot({ ...pool, id: 'auto' }, {}, 0)).toBeNull()
  })
})

describe('buildBreakpointAnchor', () => {
  it('carries worktree, diff stat, completed steps and unresolved errors', () => {
    const anchor = buildBreakpointAnchor({
      worktreePath: 'F:/worktrees/task',
      branch: 'feat/model-pool-routing',
      diffStat: '3 files changed\nsrc/a.ts | +10 -2',
      completedSteps: ['Added routing module'],
      pendingErrors: ['unit test failing'],
      fromLabel: '池 A',
      toLabel: '池 B'
    })
    expect(anchor).toContain('F:/worktrees/task')
    expect(anchor).toContain('feat/model-pool-routing')
    expect(anchor).toContain('src/a.ts | +10 -2')
    expect(anchor).toContain('Added routing module')
    expect(anchor).toContain('unit test failing')
    expect(anchor).toContain('池 A -> 池 B')
  })
})
