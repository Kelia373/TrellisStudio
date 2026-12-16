import type { BotsWatchDelta, BotsWatchState } from '@shared/types/web-protocol.types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpTransport } from '@/lib/acp-transport'
import { useBotItemsStore } from '@/stores/bot-items-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { startBotWatchSync } from './bot-watch-sync'

const originalRefresh = useBotWorkspaceStore.getState().refreshBots
const originalItemsRefresh = useBotItemsStore.getState().refresh

afterEach(() => {
  useBotWorkspaceStore.setState({ refreshBots: originalRefresh })
  useBotItemsStore.setState({ refresh: originalItemsRefresh })
})

describe('startBotWatchSync', () => {
  it('refreshes the bot store on bots watch state and bot/file change deltas', () => {
    const refreshBots = vi.fn(async () => [])
    const refreshItems = vi.fn(async () => [])
    useBotWorkspaceStore.setState({ refreshBots })
    useBotItemsStore.setState({ refresh: refreshItems })
    let handlers:
      | {
          onState: (state: BotsWatchState) => void
          onDelta: (delta: BotsWatchDelta) => void
        }
      | undefined
    const unsubscribe = vi.fn()
    const subscribe = vi.fn((_watch, value) => {
      handlers = value
      return unsubscribe
    })
    const transport = {
      watches: { subscribe }
    } as unknown as AcpTransport

    const stop = startBotWatchSync(transport)
    expect(subscribe).toHaveBeenCalledWith('bots', expect.any(Object))

    handlers?.onState({ slugs: ['dev'] })
    handlers?.onDelta({ event: 'bots_changed', slug: 'dev' })
    handlers?.onDelta({ event: 'bot_file_changed', slug: 'dev', target: 'MEMORY.md' })
    expect(refreshBots).toHaveBeenCalledTimes(3)
    handlers?.onDelta({ event: 'bot_items_changed', slug: 'dev' })
    expect(refreshItems).toHaveBeenCalledWith('dev', true)
    expect(refreshBots).toHaveBeenCalledTimes(3)

    stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
