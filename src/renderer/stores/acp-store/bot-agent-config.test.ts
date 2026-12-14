import { describe, expect, it } from 'vitest'
import { botAgentConfigId, derivedBotConfig } from './bot-agent-config'

describe('a bot chat’s agent config', () => {
  it('appends the bot’s flags to the configured agent, one entry each', () => {
    const derived = derivedBotConfig({ id: 'cfg-1', args: ['--model', 'fast'] }, 'dev', [
      '--fast',
      '--no-color'
    ])

    expect(derived).toEqual({
      id: 'cfg-1::bot:dev',
      args: ['--model', 'fast', '--fast', '--no-color']
    })
  })

  it('is a no-op for a bot with no flags, so the plain agent is used', () => {
    expect(derivedBotConfig({ id: 'cfg-1', args: ['--x'] }, 'dev', [])).toBeNull()
    expect(derivedBotConfig({ id: 'cfg-1' }, 'dev', [])).toBeNull()
  })

  it('keys the config by bot, so two bots never share a process', () => {
    expect(botAgentConfigId('cfg-1', 'dev')).not.toBe(botAgentConfigId('cfg-1', 'writer'))
    expect(derivedBotConfig({ id: 'cfg-1' }, 'writer', ['--fast'])?.id).toBe('cfg-1::bot:writer')
  })
})
