/**
 * Silent background prewarm for a bot's ACP agent process.
 *
 * Reuses the existing warm pool (`prewarmAgent`, then `prepareChat` fallback):
 * called at startup for the most recent bot and immediately after a new bot is
 * created. It never blocks UI or toasts; failures only produce a warn log.
 */

import { cachedLastSelectedAgentId } from '@/lib/agents/last-selected-agent'
import { agentForBot } from '@/lib/bot-agent'
import type { BotView } from '@/lib/bots-api'
import { logFrontendError } from '@/lib/log-api'
import { useAcpStore } from '@/stores/acp-store'

export function prewarmBotSilently(
  bot: BotView,
  source = 'BotWorkspaceStore.startupPrewarm'
): void {
  const report = (error: unknown): void => {
    void logFrontendError({
      level: 'warn',
      source,
      message: `Background prewarm for bot ${bot.slug} failed: ${error instanceof Error ? error.message : String(error)}`
    })
  }
  try {
    const state = useAcpStore.getState()
    const configId = agentForBot(
      bot.engineBinding,
      state.agentConfigs ?? [],
      cachedLastSelectedAgentId()
    )
    const cwd = bot.folderPath.trim()
    if (!configId || !cwd) return
    if (typeof state.prewarmAgent === 'function') {
      void Promise.resolve(
        state.prewarmAgent(configId, cwd, undefined, {
          slug: bot.slug,
          extraArgs: bot.extraArgs
        })
      ).catch(report)
      return
    }
    if (typeof state.prepareChat === 'function') {
      try {
        void Promise.resolve(
          state.prepareChat(configId, cwd, undefined, '', { silent: true })
        ).catch(report)
      } catch (error) {
        report(error)
      }
    }
  } catch (error) {
    report(error)
  }
}
