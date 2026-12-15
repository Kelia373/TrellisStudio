import { describe, expect, it } from 'vitest'
import type { BotView } from '@/lib/bots-api'
import {
  BOT_WORKSPACE_PREFIX,
  botSlugFromWorkspaceId,
  botToVirtualProject,
  botWorkspaceId,
  isBotWorkspaceId
} from './bot-workspace'

const SAMPLE_BOT: BotView = {
  slug: 'ui-king',
  name: 'UI大王',
  avatar: 'thumbs:orca:d8e6f8',
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'workspace-write',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 42,
  memoryLines: 3,
  skills: [],
  folderPath: 'C:/data/bots/ui-king'
}

describe('bot-workspace', () => {
  it('encodes and recognizes virtual bot workspace ids', () => {
    const id = botWorkspaceId('ui-king')
    expect(id).toBe(`${BOT_WORKSPACE_PREFIX}ui-king`)
    expect(isBotWorkspaceId(id)).toBe(true)
    expect(botSlugFromWorkspaceId(id)).toBe('ui-king')

    expect(isBotWorkspaceId('proj-1')).toBe(false)
    expect(isBotWorkspaceId('bot:')).toBe(false)
    expect(isBotWorkspaceId('')).toBe(false)
    expect(isBotWorkspaceId(null)).toBe(false)
    expect(botSlugFromWorkspaceId('proj-1')).toBeNull()
  })

  it('adapts a BotView into a lightweight virtual Project rooted at bot.folderPath', () => {
    const virtualProject = botToVirtualProject(SAMPLE_BOT)
    expect(virtualProject).toMatchObject({
      id: 'bot:ui-king',
      name: 'UI大王',
      path: 'C:/data/bots/ui-king',
      isGitRepo: false
    })
  })
})
