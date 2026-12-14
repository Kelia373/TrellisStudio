/**
 * The agent config a bot chat spawns.
 *
 * A bot's launch flags have to reach the process, and the renderer owns the
 * spawn. A bot chat already skips the warm pool, so a derived config — the
 * configured agent with the bot's flags appended — is spawned for that bot and
 * no one else. A bot with no flags keeps the original config untouched, which
 * is the zero-cost path for every existing chat.
 */

/** The derived config id: the base id plus the bot, so bots never share one. */
export function botAgentConfigId(configId: string, slug: string): string {
  return `${configId}::bot:${slug}`
}

/**
 * The config to spawn, or `null` when the bot has no flags (then the caller
 * uses the configured agent exactly as before).
 */
export function derivedBotConfig(
  base: { id: string; args?: string[] },
  slug: string,
  flags: string[]
): { id: string; args: string[] } | null {
  if (flags.length === 0) return null
  return {
    id: botAgentConfigId(base.id, slug),
    args: [...(base.args ?? []), ...flags]
  }
}
