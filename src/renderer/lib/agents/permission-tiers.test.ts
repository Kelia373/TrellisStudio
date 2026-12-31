import { describe, expect, it } from 'vitest'
import {
  HOST_ACCEPT_EDITS_MODE_ID,
  HOST_ASK_MODE_ID,
  HOST_FULL_ACCESS_MODE_ID,
  isPlanRawMode,
  PERMISSION_TIERS,
  PLAN_MODE_LABEL,
  type RawPermissionMode,
  rawModeIdForTier,
  resolvePermissionSelection,
  resolvePermissionTierOptions,
  resolvePlanModeOption,
  tierFromRawMode
} from './permission-tiers'

function mode(id: string, name = id, description?: string): RawPermissionMode {
  return { id, name, description }
}

describe('tierFromRawMode', () => {
  it('maps every known raw engine mode id onto the fixed three tiers', () => {
    for (const id of ['default', 'ask', 'standard', 'read-only', 'manual']) {
      expect(tierFromRawMode(id), id).toBe('ask')
    }
    for (const id of ['acceptEdits', 'accept-edits', 'auto-edit', 'workspace-write', 'agent']) {
      expect(tierFromRawMode(id), id).toBe('accept-edits')
    }
    for (const id of [
      'bypassPermissions',
      'dontAsk',
      'full-access',
      'yolo',
      'agent-full-access'
    ]) {
      expect(tierFromRawMode(id), id).toBe('full-access')
    }
    // Unverified aliases must never be guessed as highest permission.
    for (const id of ['auto', 'turbo', 'build', 'something-new', '']) {
      expect(tierFromRawMode(id), id).not.toBe('full-access')
    }
  })

  it('keeps plan and unknown ids out of the three core tiers', () => {
    expect(tierFromRawMode('plan')).toBeNull()
    expect(isPlanRawMode('plan')).toBe(true)
    expect(isPlanRawMode('planning')).toBe(true)
    expect(tierFromRawMode('something-new')).toBeNull()
    expect(tierFromRawMode('')).toBeNull()
    expect(tierFromRawMode(undefined)).toBeNull()
    expect(tierFromRawMode('auto')).toBeNull()
    expect(tierFromRawMode('turbo')).toBeNull()
  })
})

describe('resolvePermissionTierOptions', () => {
  it('always returns the same three tiers with English labels and descriptions', () => {
    const tiers = resolvePermissionTierOptions([])
    expect(tiers.map((tier) => tier.id)).toEqual(['ask', 'accept-edits', 'full-access'])
    expect(tiers.map((tier) => tier.label)).toEqual(PERMISSION_TIERS.map((tier) => tier.label))
    expect(tiers.map((tier) => tier.label)).toEqual([
      'Ask for approval',
      'Accept edits',
      'Full access'
    ])
    expect(tiers.map((tier) => tier.description)).toEqual([
      'Ask before editing files or running commands.',
      'Auto-accept file edits; running commands and risky actions still ask.',
      'Run without asking (use with care).'
    ])
    expect(
      tiers.map((tier) => [tier.id, tier.enabled, tier.hostManaged, tier.hostFullAccess])
    ).toEqual([
      ['ask', true, true, false],
      ['accept-edits', true, true, false],
      ['full-access', true, true, true]
    ])
    expect(tiers.map((tier) => tier.rawModeId)).toEqual([null, null, null])
    expect(tiers[0]?.disabledReason).toBeUndefined()
    expect(tiers[1]?.disabledReason).toBeUndefined()
    expect(tiers[2]?.disabledReason).toBeUndefined()
    expect(rawModeIdForTier([], 'ask')).toBe(HOST_ASK_MODE_ID)
    expect(rawModeIdForTier([], 'accept-edits')).toBe(HOST_ACCEPT_EDITS_MODE_ID)
    expect(rawModeIdForTier([], 'full-access')).toBe(HOST_FULL_ACCESS_MODE_ID)
    expect(resolvePermissionSelection([], null, false)).toMatchObject({
      kind: 'tier',
      tier: 'ask',
      rawModeId: HOST_ASK_MODE_ID
    })
    expect(resolvePermissionSelection([], HOST_ACCEPT_EDITS_MODE_ID, false)).toMatchObject({
      kind: 'tier',
      tier: 'accept-edits',
      rawModeId: HOST_ACCEPT_EDITS_MODE_ID
    })
  })

  it('folds Command Code five modes down to three tiers plus a plan row', () => {
    const raw = [
      mode('standard', '标准'),
      mode('plan', '方案'),
      mode('acceptEdits', '接受编辑'),
      mode('dontAsk', '不再询问'),
      mode('bypassPermissions', '跳过权限确认')
    ]
    const tiers = resolvePermissionTierOptions(raw)
    expect(tiers).toHaveLength(3)
    expect(tiers.map((tier) => [tier.id, tier.enabled, tier.rawModeId])).toEqual([
      ['ask', true, 'standard'],
      ['accept-edits', true, 'acceptEdits'],
      ['full-access', true, 'bypassPermissions']
    ])
    expect(resolvePlanModeOption(raw)).toMatchObject({
      rawModeId: 'plan',
      label: PLAN_MODE_LABEL
    })
    expect(resolvePermissionSelection(raw, 'standard')).toMatchObject({ kind: 'tier', tier: 'ask' })
    expect(resolvePermissionSelection(raw, 'acceptEdits')).toMatchObject({
      kind: 'tier',
      tier: 'accept-edits'
    })
    expect(resolvePermissionSelection(raw, 'dontAsk')).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
    expect(resolvePermissionSelection(raw, 'bypassPermissions')).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
    expect(resolvePermissionSelection(raw, 'plan')).toMatchObject({ kind: 'plan' })
  })

  it('unlocks Antigravity three modes with host-managed full access', () => {
    const raw = [
      mode('default', '默认', 'Default permission prompt flow'),
      mode('plan', '方案', 'Plan carefully before executing a task.'),
      mode(
        'acceptEdits',
        'Accept edits',
        'Ask before edits and commands, per your permission settings.'
      )
    ]
    const tiers = resolvePermissionTierOptions(raw)
    expect(tiers.map((tier) => [tier.id, tier.enabled, tier.rawModeId])).toEqual([
      ['ask', true, 'default'],
      ['accept-edits', true, 'acceptEdits'],
      ['full-access', true, null]
    ])
    expect(tiers[2]).toMatchObject({
      enabled: true,
      rawModeId: null,
      fallback: false,
      hostManaged: true,
      hostFullAccess: true
    })
    expect(tiers[2]?.disabledReason).toBeUndefined()
    expect(resolvePlanModeOption(raw)?.rawModeId).toBe('plan')
    expect(resolvePermissionSelection(raw, 'default')).toMatchObject({ kind: 'tier', tier: 'ask' })
    expect(resolvePermissionSelection(raw, 'acceptEdits')).toMatchObject({
      kind: 'tier',
      tier: 'accept-edits'
    })
    expect(resolvePermissionSelection(raw, 'default', true)).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
    expect(resolvePermissionSelection(raw, 'plan')).toMatchObject({ kind: 'plan' })
  })

  it('matches Antigravity-style mode names when ids are opaque', () => {
    const raw = [
      mode('review', 'Review', 'Default permission prompt flow'),
      mode('draft', 'Draft', 'Plan carefully before executing a task.'),
      mode('edit', 'Edit', 'Auto Edit. Auto-approve file edit tools')
    ]
    const tiers = resolvePermissionTierOptions(raw)
    expect(
      tiers.map((tier) => [tier.id, tier.enabled, tier.rawModeId, tier.hostFullAccess])
    ).toEqual([
      ['ask', true, 'review', false],
      ['accept-edits', true, 'edit', false],
      ['full-access', true, null, true]
    ])
    expect(resolvePlanModeOption(raw)?.rawModeId).toBe('draft')
  })

  it('maps Claude modes and prefers the strongest verified full-access mode', () => {
    const claude = [
      mode('default', 'Manual'),
      mode('acceptEdits', 'Accept edits'),
      mode('plan', 'Plan'),
      mode('auto', 'Auto'),
      mode('bypassPermissions', 'Bypass permissions')
    ]
    const tiers = resolvePermissionTierOptions(claude)
    expect(tiers.map((tier) => [tier.id, tier.rawModeId])).toEqual([
      ['ask', 'default'],
      ['accept-edits', 'acceptEdits'],
      ['full-access', 'bypassPermissions']
    ])
    // `auto` is not a verified bypass alias: it stays an opaque mode, never
    // silently promoted to full access.
    expect(resolvePermissionSelection(claude, 'auto')).toBeNull()
    expect(resolvePermissionSelection(claude, 'bypassPermissions')).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
  })

  it('maps Codex read-only / workspace-write / agent / agent-full-access', () => {
    const codex = [
      mode('read-only', 'Read-only'),
      mode('workspace-write', 'Workspace access'),
      mode('agent', 'Agent'),
      mode('agent-full-access', 'Full access')
    ]
    expect(resolvePermissionTierOptions(codex).map((tier) => [tier.id, tier.rawModeId])).toEqual([
      ['ask', 'read-only'],
      ['accept-edits', 'workspace-write'],
      ['full-access', 'agent-full-access']
    ])
    expect(rawModeIdForTier(codex, 'full-access')).toBe('agent-full-access')
    expect(resolvePermissionSelection(codex, 'agent')).toMatchObject({
      kind: 'tier',
      tier: 'accept-edits'
    })
  })

  it('never infers full-access from an unknown native mode (turbo/auto/build)', () => {
    const raw = [
      mode('default', 'Default'),
      mode('acceptEdits', 'Accept edits'),
      mode('turbo', 'Turbo'),
      mode('auto', 'Auto'),
      mode('build', 'Build')
    ]
    const tiers = resolvePermissionTierOptions(raw)
    expect(tiers[2]).toMatchObject({
      id: 'full-access',
      enabled: true,
      rawModeId: null,
      fallback: false,
      hostManaged: true,
      hostFullAccess: true
    })
    for (const id of ['turbo', 'auto']) {
      expect(resolvePermissionSelection(raw, id), id).toBeNull()
    }
    expect(tiers.map((tier) => tier.rawModeId)).not.toContain('turbo')
    expect(tiers.map((tier) => tier.rawModeId)).not.toContain('auto')
  })

  it('treats OpenCode native build/plan conservatively and ignores mode order', () => {
    const opencode = [
      mode('build', 'Build', 'Build and edit code'),
      mode('plan', 'Plan', 'Plan before executing')
    ]
    const reversed = [...opencode].reverse()
    for (const raw of [opencode, reversed]) {
      const tiers = resolvePermissionTierOptions(raw)
      expect(tiers.map((tier) => [tier.id, tier.enabled, tier.rawModeId])).toEqual([
        ['ask', true, 'build'],
        ['accept-edits', true, null],
        ['full-access', true, null]
      ])
      expect(tiers[2]).toMatchObject({ hostManaged: true, hostFullAccess: true, fallback: false })
      const initial = resolvePermissionSelection(raw, 'build')
      expect(initial).toMatchObject({ kind: 'tier', tier: 'ask', rawModeId: 'build' })
      expect(initial?.kind === 'tier' && initial.tier).not.toBe('full-access')
      expect(resolvePermissionSelection(raw, 'plan')).toMatchObject({ kind: 'plan' })
      expect(resolvePermissionSelection(raw, 'build', true)).toMatchObject({
        kind: 'tier',
        tier: 'full-access'
      })
    }
  })

  it('keeps no-mode sessions on host-managed Ask unless full access was explicitly chosen', () => {
    expect(resolvePermissionSelection([], null, false)).toMatchObject({
      kind: 'tier',
      tier: 'ask'
    })
    expect(resolvePermissionSelection([], null, true)).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
    expect(resolvePermissionSelection([], HOST_FULL_ACCESS_MODE_ID, false)).toMatchObject({
      kind: 'tier',
      tier: 'full-access'
    })
  })

  it('is independent of availableModes ordering for every verified engine', () => {
    const samples: RawPermissionMode[][] = [
      [
        mode('standard', '标准'),
        mode('plan', '方案'),
        mode('acceptEdits', '接受编辑'),
        mode('dontAsk', '不再询问'),
        mode('bypassPermissions', '跳过权限确认')
      ],
      [
        mode('default', '默认', 'Default permission prompt flow'),
        mode('plan', '方案', 'Plan carefully before executing a task.'),
        mode('acceptEdits', 'Accept edits')
      ],
      [
        mode('default', 'Manual'),
        mode('acceptEdits', 'Accept edits'),
        mode('bypassPermissions', 'Bypass permissions')
      ],
      [
        mode('read-only', 'Read-only'),
        mode('workspace-write', 'Workspace access'),
        mode('agent', 'Agent'),
        mode('agent-full-access', 'Full access')
      ]
    ]
    for (const raw of samples) {
      const expected = resolvePermissionTierOptions(raw).map((tier) => [
        tier.id,
        tier.rawModeId,
        tier.hostFullAccess
      ])
      const reversed = resolvePermissionTierOptions([...raw].reverse()).map((tier) => [
        tier.id,
        tier.rawModeId,
        tier.hostFullAccess
      ])
      expect(reversed).toEqual(expected)
    }
  })

  it('sends a synthetic host full-access mode id when the engine has no bypass mode', () => {
    const raw = [mode('default', '默认'), mode('acceptEdits', '接受编辑')]
    expect(rawModeIdForTier(raw, 'full-access')).toBe(HOST_FULL_ACCESS_MODE_ID)
    expect(resolvePermissionSelection(raw, HOST_FULL_ACCESS_MODE_ID)).toMatchObject({
      kind: 'tier',
      tier: 'full-access',
      rawModeId: HOST_FULL_ACCESS_MODE_ID
    })
    expect(rawModeIdForTier(raw, 'ask')).toBe('default')
    expect(rawModeIdForTier(raw, 'accept-edits')).toBe('acceptEdits')
  })
})
