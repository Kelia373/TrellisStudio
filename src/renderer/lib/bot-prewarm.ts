/**
 * Silent background prewarm for a bot's ACP agent process.
 *
 * Uses the unified process-warm entry (`prewarmAgent`, deduped by reuse key
 * and released by the owning bot lifecycle) for the bot's configured ACP
 * agent; the host derives any bot-specific process identity and launch flags
 * from the bot identity at `create_session`. It never creates a session: the bot launcher
 * and `prepareChat` own the prepared-session warm pool, so no entry leaves an
 * orphan empty session behind. Called at startup for the most recent bot and
 * immediately after a new bot is created. Never blocks UI or toasts; failures
 * only produce a warn log.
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
      void Promise.resolve(state.prewarmAgent(configId, cwd, undefined)).catch(report)
    }
  } catch (error) {
    report(error)
  }
}
