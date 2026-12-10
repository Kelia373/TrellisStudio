import type {
  AntigravityAccountsSnapshot,
  AntigravityAccountUsage
} from '@shared/types/antigravity-accounts.types'
import type {
  ClaudeAccountsSnapshot,
  ClaudeAccountUsage
} from '@shared/types/claude-accounts.types'
import type { CodexAccountsSnapshot, CodexAccountUsage } from '@shared/types/codex-accounts.types'
import { describe, expect, it } from 'vitest'
import {
  barFillPercent,
  buildAntigravitySummary,
  buildClaudeSummary,
  buildCodexSummary,
  displayPercent,
  overallQuotaTrigger,
  sentenceResetLabel
} from './quota-summary'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const IN_4H_42M = new Date(NOW + (4 * 60 + 42) * 60 * 1000).toISOString()
const IN_5D_19H = new Date(NOW + (5 * 24 + 19) * 60 * 60 * 1000).toISOString()

describe('quota-summary helpers', () => {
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
})
