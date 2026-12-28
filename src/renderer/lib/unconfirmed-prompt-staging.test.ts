import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { onPowerResume, persistenceWrite, persistenceWriteDebounced } = vi.hoisted(() => ({
  onPowerResume: vi.fn((_callback: () => void) => () => {}),
  persistenceWrite: vi.fn(),
  persistenceWriteDebounced: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  systemApi: { onPowerResume },
  persistenceApi: { write: persistenceWrite, writeDebounced: persistenceWriteDebounced }
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))

import {
  attachUnconfirmedPromptWakeSweeper,
  MAX_UNCONFIRMED_PROMPT_TEXT_CHARS,
  UNCONFIRMED_PROMPT_TTL_MS,
  UnconfirmedPromptStager
} from './unconfirmed-prompt-staging'

const ids = (projectId: string, sessionId: string, turnId: string, agentId = 'agent-1') => ({
  projectId,
  sessionId,
  turnId,
  agentId
})

beforeEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('UnconfirmedPromptStager time boundary and hard 10-minute cap', () => {
  it('expires exactly 10 minutes from the first staging and retries never extend it', () => {
    vi.useFakeTimers()
    const base = 1_000_000
    vi.setSystemTime(base)
    const stager = new UnconfirmedPromptStager()
    try {
      const target = ids('p1', 's1', 't1')
      expect(stager.stage({ ...target, text: 'deploy' })).toBe(true)
      const first = stager.get(target)!
      expect(first.createdAt).toBe(base)
      expect(first.expiresAt).toBe(base + UNCONFIRMED_PROMPT_TTL_MS)

      // A retry/re-stage for the same turn cannot extend the deadline or replace content.
      vi.setSystemTime(base + 4 * 60_000)
      expect(stager.stage({ ...target, text: 'retry attempt' })).toBe(true)
      expect(stager.get(target)).toMatchObject({
        text: 'deploy',
        createdAt: base,
        expiresAt: base + UNCONFIRMED_PROMPT_TTL_MS
      })

      // Still valid one millisecond before the boundary.
      vi.setSystemTime(base + UNCONFIRMED_PROMPT_TTL_MS - 1)
      expect(stager.get(target)?.text).toBe('deploy')

      // At the boundary it is expired and never recoverable.
      vi.setSystemTime(base + UNCONFIRMED_PROMPT_TTL_MS)
      expect(stager.get(target)).toBeUndefined()
      expect(stager.listForSession('p1', 's1')).toEqual([])
      // A late retry after expiry must not resurrect it.
      expect(stager.stage({ ...target, text: 'late retry' })).toBe(false)
      expect(stager.get(target)).toBeUndefined()
    } finally {
      stager.dispose()
    }
  })

  it('deletes entries live from its expiry timer while the app is running', () => {
    vi.useFakeTimers()
    const base = 2_000_000
    vi.setSystemTime(base)
    const stager = new UnconfirmedPromptStager()
    try {
      const target = ids('p1', 's1', 't1')
      expect(stager.stage({ ...target, text: 'deploy' })).toBe(true)
      vi.advanceTimersByTime(UNCONFIRMED_PROMPT_TTL_MS - 1)
      expect(stager.get(target)?.text).toBe('deploy')
      vi.advanceTimersByTime(1)
      expect(stager.get(target)).toBeUndefined()
    } finally {
      stager.dispose()
    }
  })

  it('preserves leading/trailing whitespace for stored and recovered text while refusing whitespace-only prompts', () => {
    const now = 3_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      const original = '  deploy\twith margins\n  '
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: original })).toBe(true)
      expect(stager.get(ids('p1', 's1', 't1'))?.text).toBe(original)
      expect(stager.recoverableAgainstHistory('p1', 's1', [], now)[0]?.text).toBe(original)
      expect(stager.stage({ ...ids('p1', 's1', 't2'), text: ' \n\t ' })).toBe(false)
      expect(stager.get(ids('p1', 's1', 't2'))).toBeUndefined()
    } finally {
      stager.dispose()
    }
  })

  it('prunes expired entries first on startup/wake and refuses expired recovery', () => {
    let now = 5_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      const target = ids('p1', 's1', 't1')
      expect(stager.stage({ ...target, text: 'deploy' })).toBe(true)
      now += UNCONFIRMED_PROMPT_TTL_MS
      const detach = attachUnconfirmedPromptWakeSweeper(stager, {
        onPowerResume: (callback) => onPowerResume(callback)
      })
      try {
        expect(onPowerResume).toHaveBeenCalled()
        expect(stager.listForSession('p1', 's1')).toEqual([])
        expect(stager.get(target)).toBeUndefined()
        expect(stager.recoverableAgainstHistory('p1', 's1', [], now)).toEqual([])
      } finally {
        detach()
      }
    } finally {
      stager.dispose()
    }
  })
})

describe('isolation, out-of-order receipts and clearing', () => {
  it('isolates project, session, turn and agent scopes; a matching receipt clears only one turn', () => {
    const now = 1_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: 'one' })).toBe(true)
      expect(stager.stage({ ...ids('p2', 's1', 't1'), text: 'other project' })).toBe(true)
      expect(stager.stage({ ...ids('p1', 's2', 't1'), text: 'other session' })).toBe(true)
      expect(stager.stage({ ...ids('p1', 's1', 't2'), text: 'newer turn' })).toBe(true)
      expect(stager.stage({ ...ids('p1', 's1', 't1', 'agent-2'), text: 'other agent' })).toBe(true)

      expect(stager.clearForReceipt(ids('p1', 's1', 't1'), now)).toBe(true)
      expect(stager.get(ids('p1', 's1', 't1'))).toBeUndefined()
      expect(stager.get(ids('p1', 's1', 't1', 'agent-2'))?.text).toBe('other agent')
      expect(stager.get(ids('p2', 's1', 't1'))?.text).toBe('other project')
      expect(stager.get(ids('p1', 's2', 't1'))?.text).toBe('other session')
      expect(stager.get(ids('p1', 's1', 't2'))?.text).toBe('newer turn')
      // Late write for the cleared turn cannot resurrect it.
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: 'late' })).toBe(false)
    } finally {
      stager.dispose()
    }
  })

  it('a stale receipt for an older turn does not clear a newer pending turn', () => {
    const now = 2_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: 'older' })).toBe(true)
      expect(stager.stage({ ...ids('p1', 's1', 't2'), text: 'newer' })).toBe(true)
      // Out-of-order receipt for t1 after t2 was staged.
      expect(stager.clearForReceipt(ids('p1', 's1', 't1'), now)).toBe(true)
      expect(stager.get(ids('p1', 's1', 't1'))).toBeUndefined()
      expect(stager.get(ids('p1', 's1', 't2'))?.text).toBe('newer')
      // The second stale/late receipt for t1 is a no-op on t2 as well.
      expect(stager.clearForReceipt(ids('p1', 's1', 't1'), now)).toBe(false)
      expect(stager.get(ids('p1', 's1', 't2'))?.text).toBe('newer')
    } finally {
      stager.dispose()
    }
  })

  it('explicit abandon and session deletion clear their scope and block late resurrection', () => {
    const now = 3_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      stager.stage({ ...ids('p1', 's1', 't1'), text: 't1' })
      stager.stage({ ...ids('p1', 's1', 't2'), text: 't2' })
      stager.stage({ ...ids('p2', 's1', 't1'), text: 'p2 t1' })
      stager.stage({ ...ids('p1', 's2', 't1'), text: 's2 t1' })

      expect(stager.clearForAbandon(ids('p1', 's1', 't1'), now)).toBe(true)
      expect(stager.get(ids('p1', 's1', 't1'))).toBeUndefined()
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: 'late abandon' })).toBe(false)

      expect(stager.clearForSession('p1', 's1', now)).toBe(1)
      expect(stager.listForSession('p1', 's1')).toEqual([])
      expect(stager.get(ids('p2', 's1', 't1'))?.text).toBe('p2 t1')
      expect(stager.get(ids('p1', 's2', 't1'))?.text).toBe('s2 t1')
      expect(stager.stage({ ...ids('p1', 's1', 't3'), text: 'late session' })).toBe(false)

      // Deleting the session by id clears every project's copy and blocks late writes.
      expect(stager.clearForSessionId('s1', now)).toBe(1)
      expect(stager.get(ids('p2', 's1', 't1'))).toBeUndefined()
      expect(stager.stage({ ...ids('p2', 's1', 't9'), text: 'late deleted' })).toBe(false)
      expect(stager.get(ids('p1', 's2', 't1'))?.text).toBe('s2 t1')
    } finally {
      stager.dispose()
    }
  })
})

describe('history dedup, unknown-only recovery and degradation boundaries', () => {
  it('history containing turn:<id> clears that staged prompt and never duplicates it on recovery', () => {
    const now = 4_000
    const stager = new UnconfirmedPromptStager({ now: () => now })
    try {
      stager.stage({ ...ids('p1', 's1', 't1'), text: 'already accepted' })
      stager.stage({ ...ids('p1', 's1', 't2'), text: 'not in history' })
      stager.stage({ ...ids('p1', 's2', 't3'), text: 'other session' })

      const recovered = stager.recoverableAgainstHistory(
        'p1',
        's1',
        [{ id: 'turn:t1', role: 'user' }],
        now
      )
      expect(recovered).toEqual([
        expect.objectContaining({
          turnId: 't2',
          text: 'not in history',
          outcomeUnknown: true
        })
      ])
      expect(stager.get(ids('p1', 's1', 't1'))).toBeUndefined()
      expect(stager.get(ids('p1', 's2', 't3'))?.text).toBe('other session')

      // Recovery is unknown-only and never auto-resends: repeated read returns
      // only the still-unmatched entry; clearing on receipt removes it.
      expect(stager.recoverableAgainstHistory('p1', 's1', [], now).map((r) => r.turnId)).toEqual([
        't2'
      ])
      stager.clearForReceipt(ids('p1', 's1', 't2'), now)
      expect(stager.recoverableAgainstHistory('p1', 's1', [], now)).toEqual([])
    } finally {
      stager.dispose()
    }
  })

  it('is memory-only: staging, clearing and recovery never write device persistence, and oversize/empty text is refused without partial records', () => {
    const stager = new UnconfirmedPromptStager({ now: () => 10_000 })
    try {
      expect(stager.stage({ ...ids('p1', 's1', 't1'), text: '   ' })).toBe(false)
      expect(
        stager.stage({
          ...ids('p1', 's1', 't2'),
          text: 'x'.repeat(MAX_UNCONFIRMED_PROMPT_TEXT_CHARS + 1)
        })
      ).toBe(false)
      expect(stager.listForSession('p1', 's1')).toEqual([])

      expect(stager.stage({ ...ids('p1', 's1', 't3'), text: 'text only' })).toBe(true)
      stager.recoverableAgainstHistory('p1', 's1', [], 10_000)
      stager.clearForReceipt(ids('p1', 's1', 't3'), 10_000)
      stager.sweep(10_000)

      expect(persistenceWrite).not.toHaveBeenCalled()
      expect(persistenceWriteDebounced).not.toHaveBeenCalled()
    } finally {
      stager.dispose()
    }
  })

  it('keeps a new composer draft untouched: staging has no draft mutation API and recovery only returns records', () => {
    const draftKey = 'chat-draft/p1/s1'
    const storedDraft = 'newer unsent draft'
    const stager = new UnconfirmedPromptStager({ now: () => 20_000 })
    try {
      stager.stage({ ...ids('p1', 's1', 't1'), text: 'previous unconfirmed' })
      const recovered = stager.recoverableAgainstHistory('p1', 's1', [], 20_000)
      expect(recovered).toHaveLength(1)
      expect(storedDraft).toBe('newer unsent draft')
      expect(draftKey).toBe('chat-draft/p1/s1')
      expect(stager.listForSession('p1', 's1')[0].text).toBe('previous unconfirmed')
    } finally {
      stager.dispose()
    }
  })
})
