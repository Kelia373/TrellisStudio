import { describe, expect, it } from 'vitest'
import type { BotGroup } from '@/lib/bot-groups-api'
import type { BotView } from '@/lib/bots-api'
import type { Project } from '@/types/project'
import {
  botWorkspaceId,
  groupToVirtualProject,
  groupWorkspaceId,
  parseWorkspaceTarget,
  resolveWorkspaceCapabilities,
  workspaceTargetId
} from './workspace-target'

const project = (id: string, path: string, name = id): Project =>
  ({ id, name, path, color: 'blue' }) as Project

const bot = {
  slug: 'dev',
  name: 'Dev',
  folderPath: 'C:/data/bots/dev'
} as BotView

describe('workspace-target', () => {
  it('parses bot ids and project ids into the discriminated union', () => {
    expect(parseWorkspaceTarget(botWorkspaceId('dev'))).toEqual({ kind: 'bot', slug: 'dev' })
    expect(parseWorkspaceTarget('proj-1')).toEqual({ kind: 'project', projectId: 'proj-1' })
    expect(parseWorkspaceTarget('')).toEqual({ kind: 'project', projectId: '' })
    expect(workspaceTargetId({ kind: 'bot', slug: 'dev' })).toBe('bot:dev')
    expect(workspaceTargetId({ kind: 'project', projectId: 'proj-1' })).toBe('proj-1')
  })

  it('resolves project capabilities with project-only side views and persistence', () => {
    const target = { kind: 'project', projectId: 'p1' } as const
    expect(
      resolveWorkspaceCapabilities(target, { project: project('p1', '/repo', 'Repo') })
    ).toEqual({
      cwd: '/repo',
      settled: true,
      sideViews: ['explorer', 'notes', 'changes', 'github'],
      canOpenTerminal: true,
      canOpenBrowser: true,
      fileExplorerRoot: '/repo',
      persistEditorState: true,
      displayName: 'Repo'
    })
  })

  it('marks a project target unsettled while another project record is selected', () => {
    const target = { kind: 'project', projectId: 'p-old' } as const
    const caps = resolveWorkspaceCapabilities(target, {
      project: project('p-new', '/new')
    })
    expect(caps.settled).toBe(false)
    expect(caps.cwd).toBeNull()
    expect(caps.canOpenTerminal).toBe(false)
    expect(caps.canOpenBrowser).toBe(false)
    expect(caps.fileExplorerRoot).toBeNull()
    expect(caps.persistEditorState).toBe(true)
    expect(caps.sideViews).toEqual(['explorer', 'notes', 'changes', 'github'])
  })

  it('resolves bot capabilities with bot-only side views, folder cwd and no editor persistence', () => {
    const target = { kind: 'bot', slug: 'dev' } as const
    const caps = resolveWorkspaceCapabilities(target, {
      bot,
      project: project('p1', '/repo')
    })
    expect(caps).toMatchObject({
      cwd: 'C:/data/bots/dev',
      settled: true,
      canOpenTerminal: true,
      canOpenBrowser: true,
      fileExplorerRoot: 'C:/data/bots/dev',
      persistEditorState: false,
      displayName: 'Dev'
    })
    expect(caps.sideViews).toEqual(['explorer', 'notes', 'changes', 'home', 'chats', 'settings'])
  })

  it('resolves a bot target even before the bot record is loaded (virtual project fallback)', () => {
    const target = { kind: 'bot', slug: 'dev' } as const
    const caps = resolveWorkspaceCapabilities(target, {
      project: project('bot:dev', 'C:/data/bots/dev', 'Dev virtual')
    })
    expect(caps.settled).toBe(true)
    expect(caps.cwd).toBe('C:/data/bots/dev')
    expect(caps.displayName).toBe('Dev virtual')
    expect(caps.persistEditorState).toBe(false)

    const missing = resolveWorkspaceCapabilities(target, {})
    expect(missing.settled).toBe(true)
    expect(missing.cwd).toBeNull()
    expect(missing.canOpenTerminal).toBe(false)
    expect(missing.canOpenBrowser).toBe(false)
    expect(missing.displayName).toBe('dev')
  })

  it('parses group ids into an isolated group target', () => {
    expect(parseWorkspaceTarget(groupWorkspaceId('g-1'))).toEqual({
      kind: 'group',
      groupId: 'g-1'
    })
    expect(workspaceTargetId({ kind: 'group', groupId: 'g-1' })).toBe('group:g-1')
    expect(parseWorkspaceTarget('group:')).toEqual({ kind: 'project', projectId: 'group:' })
    expect(parseWorkspaceTarget('bot:group:x')).toEqual({ kind: 'bot', slug: 'group:x' })
  })

  it('resolves group capabilities with the mounted repo root and Explorer/Home views', () => {
    const group = {
      id: 'g-1',
      slug: 'crew',
      name: 'Review crew',
      description: '',
      projectIds: ['p1'],
      createdAt: 1,
      updatedAt: 1,
      members: []
    } as BotGroup
    const target = { kind: 'group', groupId: 'g-1' } as const
    const virtualProject = groupToVirtualProject(group, project('p1', '/repo', 'Repo'))
    expect(virtualProject.id).toBe('group:g-1')
    expect(virtualProject.path).toBe('/repo')
    const caps = resolveWorkspaceCapabilities(target, { group, project: virtualProject })
    expect(caps).toMatchObject({
      cwd: '/repo',
      settled: true,
      canOpenTerminal: true,
      canOpenBrowser: true,
      fileExplorerRoot: '/repo',
      persistEditorState: false,
      displayName: 'Review crew'
    })
    expect(caps.sideViews).toEqual(['explorer', 'changes', 'home'])

    const noRepo = resolveWorkspaceCapabilities(target, {
      group,
      project: groupToVirtualProject(group, null)
    })
    expect(noRepo.cwd).toBeNull()
    expect(noRepo.fileExplorerRoot).toBeNull()
    expect(noRepo.canOpenTerminal).toBe(false)
    expect(noRepo.sideViews).toEqual(['explorer', 'changes', 'home'])
  })
})
