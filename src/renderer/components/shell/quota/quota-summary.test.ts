import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage
} from '@shared/types/antigravity-accounts.types'
import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountUsage
} from '@shared/types/claude-accounts.types'
import type { CodexAccountsSnapshot, CodexAccountUsage } from '@shared/types/codex-accounts.types'
import type {
  CommandCodeAccountsSnapshot,
  CommandCodeAccountUsage
} from '@shared/types/commandcode-accounts.types'
import { describe, expect, it } from 'vitest'
import {
  barFillPercent,
  buildAntigravitySummary,
  buildApiProviderSummary,
  buildClaudeSummary,
  buildCodexSummary,
  buildCommandCodeSummary,
  displayPercent,
  overallQuotaTrigger,
  sentenceResetLabel
} from './quota-summary'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const IN_4H_42M = new Date(NOW + (4 * 60 + 42) * 60 * 1000).toISOString()
const IN_5D_19H = new Date(NOW + (5 * 24 + 19) * 60 * 60 * 1000).toISOString()

describe('quota-summary helpers', () => {
  it('builds activated API account rows for window plans and balances', () => {
    const provider = {
      id: 'apip-minimax',
      name: 'MiniMaxPlan',
      kind: 'anthropic' as const,
      baseUrl: 'https://api.minimax.cn/anthropic',
      models: ['DeepSeek-Flash'],
      enabled: true,
      hasApiKey: true,
      effectiveAgentId: 'opencode'
    }
    const windowed = buildApiProviderSummary(
      provider,
      {
        status: 'ok',
        kind: 'windows',
        planName: 'Coding Plan',
        windows: [
          {
            id: 'weekly',
            label: 'Weekly',
            percent: 70,
            resetsAt: IN_5D_19H
          },
          {
            id: '5h',
            label: '5-hour',
            percent: 25,
            resetsAt: IN_4H_42M
          }
        ],
        checkedAt: NOW - 10_000
      },
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(windowed.id).toBe('api:apip-minimax')
    expect(windowed.name).toBe('MiniMaxPlan')
    expect(windowed.activeAccount?.activated).toBe(true)
    expect(windowed.activeAccount?.plan).toBe('Coding Plan')
    expect(windowed.primaryWindow?.usedPercent).toBe(70)
    expect(windowed.nearestReset).toBe('Resets in 4h 42m')

    const balanced = buildApiProviderSummary(
      { ...provider, id: 'apip-deepseek', name: 'DeepSeek' },
      {
        status: 'ok',
        kind: 'balance',
        balance: { amount: 18.5, currency: 'CNY' },
        checkedAt: NOW - 5_000
      },
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(balanced.id).toBe('api:apip-deepseek')
    expect(balanced.activeAccount?.statusLabel).toBe('¥18.50')
    expect(balanced.primaryWindow).toBeNull()

    const disabled = buildApiProviderSummary(
      { ...provider, enabled: false },
      { status: 'ok', windows: [], checkedAt: NOW },
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(disabled.activeAccount?.activated).toBe(false)

    const missingKey = buildApiProviderSummary(
      { ...provider, hasApiKey: false },
      undefined,
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(missingKey.activeAccount?.activated).toBe(false)
    expect(missingKey.activeAccount?.statusLabel).toBe('待配置密钥')
    expect(missingKey.activeAccount?.usageStatus).toBe('unavailable')
    expect(missingKey.activeAccount?.primaryWindow).toBeNull()
  })

  it('converts used percent cleanly between Remaining and Used modes', () => {
    expect(displayPercent(23, 'remaining')).toBe(77)
    expect(displayPercent(23, 'used')).toBe(23)
    expect(displayPercent(100, 'remaining')).toBe(0)
    expect(displayPercent(0, 'remaining')).toBe(100)
    expect(displayPercent(-10, 'used')).toBe(0)
    expect(displayPercent(125, 'used')).toBe(100)
  })

  it('keeps a minimum visible sliver for non-zero bar fill', () => {
    expect(barFillPercent(100, 'remaining')).toBe(0)
    expect(barFillPercent(99, 'remaining')).toBe(2)
    expect(barFillPercent(23, 'remaining')).toBe(77)
    expect(barFillPercent(1, 'used')).toBe(2)
  })

  it('formats reset labels in sentence case', () => {
    expect(sentenceResetLabel(IN_4H_42M, NOW)).toBe('Resets in 4h 42m')
    expect(sentenceResetLabel(null, NOW)).toBeNull()
  })
})

describe('provider quota builders', () => {
  it('normalizes Antigravity active + saved accounts and selects tightest window', () => {
    const snapshot: AntigravityAccountsSnapshot = {
      defaultAccountId: 'ag-1',
      accounts: [
        {
          id: 'ag-1',
          name: 'primary@example.com',
          email: 'primary@example.com',
          isBuiltIn: false,
          signedIn: true,
          chatCount: 2
        },
        {
          id: 'ag-2',
          name: 'backup@example.com',
          email: 'backup@example.com',
          isBuiltIn: false,
          signedIn: true,
          chatCount: 0
        }
      ]
    }
    const usage: Record<string, AntigravityAccountUsage> = {
      'ag-1': {
        accountId: 'ag-1',
        status: 'ok',
        planType: 'pro',
        checkedAt: NOW - 120_000,
        windows: [
          {
            modelId: 'gemini-weekly',
            label: 'Gemini · Weekly Limit Remaining',
            percent: 23,
            resetsAt: IN_5D_19H
          },
          {
            modelId: 'gemini-5h',
            label: 'Gemini · 5-hour',
            percent: 6,
            resetsAt: IN_4H_42M
          }
        ]
      },
      'ag-2': {
        accountId: 'ag-2',
        status: 'not_checked',
        planType: null,
        checkedAt: 0,
        windows: []
      }
    }

    const summary = buildAntigravitySummary(
      snapshot,
      usage,
      { loading: false, refreshing: false, error: null },
      NOW
    )

    expect(summary.activeAccount?.name).toBe('primary@example.com')
    expect(summary.activeAccount?.plan).toBe('Pro')
    expect(summary.activeAccount?.windows).toHaveLength(2)
    expect(summary.activeAccount?.windows[0]?.shortLabel).toBe('Gemini Wk')
    expect(summary.primaryWindow?.usedPercent).toBe(23)
    expect(summary.nearestReset).toBe('Resets in 4h 42m')
    expect(summary.savedAccounts).toHaveLength(1)
    expect(summary.savedAccounts[0]?.usageStatus).toBe('not_checked')
    // A signed-in account is activated; a provider only lists accounts that are.
    expect(summary.activeAccount?.activated).toBe(true)
    expect(summary.savedAccounts[0]?.activated).toBe(true)
  })

  it('does not activate an account whose login is signed out or unconfirmed', () => {
    // The bug this pins: filtering on "not signed_out" kept a provider visible
    // whenever the usage read merely failed, so a signed-out Claude Code
    // account still took a row in the popover.
    const snapshot: ClaudeAccountsSnapshot = {
      defaultAccountId: 'c-out',
      accounts: [
        { id: 'c-out', name: 'Old', isBuiltIn: false, signedIn: false, chatCount: 0 },
        { id: 'c-unknown', name: 'Probe failed', isBuiltIn: false, signedIn: null, chatCount: 0 }
      ]
    }
    const summary = buildClaudeSummary(
      snapshot,
      {},
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(summary.activeAccount?.activated).toBe(false)
    expect(summary.savedAccounts[0]?.activated).toBe(false)
  })

  it('normalizes Claude Code warning/critical tones and Codex signed-out state', () => {
    const claudeSnap: ClaudeAccountsSnapshot = {
      defaultAccountId: 'c-1',
      accounts: [{ id: 'c-1', name: 'Work', isBuiltIn: false, signedIn: true, chatCount: 1 }]
    }
    const claudeUsage: Record<string, ClaudeAccountUsage> = {
      'c-1': {
        accountId: 'c-1',
        status: 'ok',
        subscriptionType: 'max',
        checkedAt: NOW - 60_000,
        windows: [
          { kind: 'session', percent: 82, resetsAt: IN_4H_42M },
          { kind: 'weekly_all', percent: 40, resetsAt: IN_5D_19H }
        ]
      }
    }
    const claude = buildClaudeSummary(
      claudeSnap,
      claudeUsage,
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(claude.tone).toBe('warning')
    expect(claude.primaryWindow?.usedPercent).toBe(82)
    expect(claude.activeAccount?.plan).toBe('Max')

    const codexSnap: CodexAccountsSnapshot = {
      defaultAccountId: 'x-1',
      accounts: [{ id: 'x-1', name: 'Personal', isBuiltIn: true, signedIn: false, chatCount: 0 }]
    }
    const codex = buildCodexSummary(
      codexSnap,
      {} as Record<string, CodexAccountUsage>,
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(codex.tone).toBe('muted')
    expect(codex.statusLabel).toBe('Signed out')

    const triggerRemaining = overallQuotaTrigger([claude, codex], 'remaining')
    expect(triggerRemaining).toEqual({
      percent: 18,
      usedPercent: 82,
      providerName: 'Claude Code',
      tone: 'warning'
    })

    const triggerUsed = overallQuotaTrigger([claude, codex], 'used')
    expect(triggerUsed.percent).toBe(82)
  })

  it('normalizes Command Code tones and ignores a signed-out account stale read', () => {
    const snapshot: CommandCodeAccountsSnapshot = {
      defaultAccountId: 'main',
      accounts: [
        { id: 'main', name: 'Main', builtin: true, signedIn: true },
        { id: 'old', name: 'Old', builtin: false, signedIn: false }
      ],
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    }
    const usage: Record<string, CommandCodeAccountUsage> = {
      main: {
        accountId: 'main',
        status: 'ok',
        planType: 'goat',
        checkedAt: NOW - 60_000,
        message: null,
        windows: [{ kind: 'credits', percent: 100, resetsAt: IN_4H_42M, windowDurationMins: null }]
      },
      old: {
        accountId: 'old',
        status: 'ok',
        planType: 'goat',
        checkedAt: NOW - 120_000,
        message: null,
        windows: [{ kind: 'credits', percent: 23, resetsAt: IN_5D_19H, windowDurationMins: null }]
      }
    }
    const summary = buildCommandCodeSummary(
      snapshot,
      usage,
      { loading: false, refreshing: false, error: null },
      NOW
    )

    expect(summary.activeAccount?.plan).toBe('Goat')
    expect(summary.activeAccount?.windows[0]?.label).toBe('Credits')
    expect(summary.activeAccount?.windows[0]?.resetLabel).toBe('Resets in 4h 42m')
    expect(summary.activeAccount?.tone).toBe('critical')
    expect(summary.primaryWindow?.tone).toBe('critical')
    expect(summary.tone).toBe('critical')
    // A signed-out account keeps its name, but its old cached reading is not
    // shown as live quota or as a meter on the Saved row.
    expect(summary.savedAccounts[0]?.usageStatus).toBe('signed_out')
    expect(summary.savedAccounts[0]?.windows).toEqual([])
    expect(summary.savedAccounts[0]?.primaryWindow).toBeNull()
    expect(summary.savedAccounts[0]?.statusLabel).toBe('Signed out')
  })

  it('does not activate a Command Code account whose usage read says signed out', () => {
    const snapshot: CommandCodeAccountsSnapshot = {
      defaultAccountId: 'main',
      accounts: [{ id: 'main', name: 'Main', builtin: true, signedIn: true }],
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    }
    const usage: Record<string, CommandCodeAccountUsage> = {
      main: {
        accountId: 'main',
        status: 'signed_out',
        planType: null,
        checkedAt: NOW,
        message: null,
        windows: []
      }
    }
    const summary = buildCommandCodeSummary(
      snapshot,
      usage,
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(summary.activeAccount?.usageStatus).toBe('signed_out')
    expect(summary.activeAccount?.tone).toBe('signed-out')
    expect(summary.activeAccount?.activated).toBe(false)
  })

  it('labels a signed-in Command Code account without a read as not checked yet', () => {
    const snapshot: CommandCodeAccountsSnapshot = {
      defaultAccountId: 'main',
      accounts: [
        { id: 'main', name: 'Main', builtin: true, signedIn: true },
        { id: 'work', name: 'Work', builtin: false, signedIn: true }
      ],
      projectAccounts: {},
      chatAccounts: {},
      autoSwitch: false
    }
    const usage: Record<string, CommandCodeAccountUsage> = {
      main: {
        accountId: 'main',
        status: 'ok',
        planType: 'goat',
        checkedAt: NOW,
        message: null,
        windows: [{ kind: 'credits', percent: 42, resetsAt: IN_5D_19H, windowDurationMins: null }]
      }
    }
    const summary = buildCommandCodeSummary(
      snapshot,
      usage,
      { loading: false, refreshing: false, error: null },
      NOW
    )
    expect(summary.activeAccount?.statusLabel).toBe('Signed in')
    expect(summary.savedAccounts[0]?.usageStatus).toBe('not_checked')
    expect(summary.savedAccounts[0]?.statusLabel).toBe('Usage unknown: not checked yet')

    const refreshing = buildCommandCodeSummary(
      {
        ...snapshot,
        accounts: [{ id: 'main', name: 'Main', builtin: true, signedIn: true }]
      },
      {},
      { loading: false, refreshing: true, error: null },
      NOW
    )
    expect(refreshing.activeAccount?.usageStatus).toBe('loading')
    expect(refreshing.statusLabel).toBe('Loading…')
  })
})
