import { describe, expect, it } from 'vitest'
import { type AgentConfigChoice, agentForBot } from './bot-agent'

const opencode: AgentConfigChoice = {
  id: 'cfg-opencode',
  name: 'OpenCode',
  templateId: 'opencode',
  command: 'opencode'
}
const claude: AgentConfigChoice = {
  id: 'cfg-claude',
  name: 'Claude Code',
  templateId: 'claude-acp',
  command: 'npx'
}

describe('the agent a bot chat spawns', () => {
  it('takes the bot’s own configured agent', () => {
    expect(agentForBot({ kind: 'acp', agentId: 'cfg-claude' }, [opencode, claude], null)).toBe(
      'cfg-claude'
    )
  })

  it('keeps a custom-API bot on OpenCode, whatever chat was used last', () => {
    expect(
      agentForBot({ kind: 'opencode-api', agentId: null }, [claude, opencode], 'cfg-claude')
    ).toBe('cfg-opencode')
  })

  it('falls back only to a known last-chat agent and never to the first configured agent', () => {
    expect(agentForBot({ kind: 'acp', agentId: null }, [claude, opencode], 'cfg-opencode')).toBe(
      'cfg-opencode'
    )
    expect(agentForBot({ kind: 'acp', agentId: null }, [claude], null)).toBeNull()
  })

  it('does not silently replace a stale explicit binding with the first configured agent', () => {
    expect(agentForBot({ kind: 'acp', agentId: 'cfg-gone' }, [claude], null)).toBeNull()
  })

  it('has nothing to start when the host configures no agent', () => {
    expect(agentForBot({ kind: 'acp', agentId: 'cfg-gone' }, [], null)).toBeNull()
    expect(agentForBot({ kind: 'opencode-api' }, [], null)).toBeNull()
  })

  it('recognises OpenCode by its command when the template is unknown', () => {
    const handWritten: AgentConfigChoice = {
      id: 'cfg-hand',
      name: 'My OpenCode',
      command: 'C:\\tools\\opencode.exe'
    }
    expect(agentForBot({ kind: 'opencode-api' }, [claude, handWritten], null)).toBe('cfg-hand')
  })
})
