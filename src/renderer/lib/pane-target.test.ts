import { beforeEach, describe, expect, it } from 'vitest'
import { useProjectStore } from '@/stores/project-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { committedPaneProject, isWorkspaceSettled } from './pane-target'

const ROOT = {
  type: 'leaf' as const,
  id: 'pane-1',
  tabs: [],
  activeTabId: null
}

beforeEach(() => {
  useProjectStore.setState({ activeProjectId: 'proj-1' } as never)
  useWorkspaceStore.setState({
    activeProjectId: 'proj-1',
    root: ROOT,
    parkedTrees: {}
  } as never)
})

describe('pane-target', () => {
  it('treats a virtual bot workspace as settled while the old project stays selected', () => {
    expect(isWorkspaceSettled('proj-1', 'proj-1')).toBe(true)
    expect(isWorkspaceSettled('proj-2', 'proj-1')).toBe(false)
    expect(isWorkspaceSettled('bot:dev', 'proj-1')).toBe(true)
    expect(isWorkspaceSettled('', 'proj-1')).toBe(true)
  })

  it('returns the bot workspace id for a pane in the bot tree', () => {
    expect(committedPaneProject('pane-1')).toBe('proj-1')

    useWorkspaceStore.setState({ activeProjectId: 'bot:dev' } as never)
    expect(committedPaneProject('pane-1')).toBe('bot:dev')
    expect(committedPaneProject('pane-missing')).toBeNull()
  })
})
