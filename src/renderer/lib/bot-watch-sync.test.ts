import type { BotsWatchDelta, BotsWatchState } from '@shared/types/web-protocol.types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpTransport } from '@/lib/acp-transport'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { startBotWatchSync } from './bot-watch-sync'

const originalRefresh = useBotWorkspaceStore.getState().refreshBots

afterEach(() => {
  useBotWorkspaceStore.setState({ refreshBots: originalRefresh })
})

describe('startBotWatchSync', () => {
  it('refreshes the bot store on bots watch state and bot/file change deltas', () => {
    const refreshBots = vi.fn(async () => [])
    useBotWorkspaceStore.setState({ refreshBots })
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

    stop()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
