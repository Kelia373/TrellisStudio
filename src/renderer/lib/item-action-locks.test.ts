import { afterEach, describe, expect, it } from 'vitest'
import {
  acquireItemActionLock,
  itemActionLockKey,
  releaseItemActionLock,
  resetItemActionLocks
} from './item-action-locks'

afterEach(() => {
  resetItemActionLocks()
})

describe('item action locks', () => {
  it('locks one bot item at a time and leaves other bots or items unlocked', () => {
    const first = acquireItemActionLock('writer', 'item-1')
    if (!first) throw new Error('expected the first lock to be acquired')
    expect(acquireItemActionLock('writer', 'item-1')).toBeNull()
    expect(itemActionLockKey('writer', 'item-1')).not.toBe(itemActionLockKey('reviewer', 'item-1'))
    expect(itemActionLockKey('writer', 'item-1')).not.toBe(itemActionLockKey('writer', 'item-2'))

    const otherItem = acquireItemActionLock('writer', 'item-2')
    const otherBot = acquireItemActionLock('reviewer', 'item-1')
    expect(otherItem).not.toBeNull()
    expect(otherBot).not.toBeNull()

    releaseItemActionLock('writer', 'item-1', first)
    expect(acquireItemActionLock('writer', 'item-1')).not.toBeNull()
  })

  it('ignores a stale completion that does not own the active lock', () => {
    const token = acquireItemActionLock('writer', 'item-1')
    if (!token) throw new Error('expected the lock to be acquired')
    releaseItemActionLock('writer', 'item-1', Symbol('stale'))
    expect(acquireItemActionLock('writer', 'item-1')).toBeNull()
    releaseItemActionLock('writer', 'item-1', token)
    expect(acquireItemActionLock('writer', 'item-1')).not.toBeNull()
  })
})
