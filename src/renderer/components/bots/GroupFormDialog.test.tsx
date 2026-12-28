import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { api, toast } = vi.hoisted(() => ({
  api: {
    createBotGroup: vi.fn(),
    updateBotGroup: vi.fn()
  },
  toast: { error: vi.fn(), success: vi.fn() }
}))

vi.mock('@/lib/bot-groups-api', () => api)
vi.mock('sonner', () => ({ toast }))
vi.mock('@/stores/bot-workspace-store', () => ({
  useBotWorkspaceStore: (selector: (state: { bots: [] }) => unknown) => selector({ bots: [] })
}))
vi.mock('@/stores/project-store', () => ({
  useProjects: () => []
}))

import { GroupFormDialog } from './GroupFormDialog'

const CREATED = {
  id: 'g-1',
  slug: 'group-1',
  name: '评审小组',
  description: '',
  projectIds: [],
  createdAt: 1,
  updatedAt: 1,
  members: []
}

beforeEach(() => {
  api.createBotGroup.mockResolvedValue({ ok: true, data: CREATED })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('GroupFormDialog', () => {
  it('creates a bot group from a Chinese-only name and keeps the Chinese display name', async () => {
    const onSaved = vi.fn()
    const onClose = vi.fn()
    render(<GroupFormDialog open mode="create" onClose={onClose} onSaved={onSaved} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '评审小组' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))

    await waitFor(() =>
      expect(api.createBotGroup).toHaveBeenCalledWith({
        name: '评审小组',
        description: '',
        botSlugs: [],
        projectIds: []
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Created 评审小组')
    expect(onSaved).toHaveBeenCalledWith(CREATED)
    expect(onClose).toHaveBeenCalled()
  })

  it('surfaces the backend reason when group creation is refused', async () => {
    api.createBotGroup.mockResolvedValueOnce({ ok: false, message: 'group already exists' })
    render(<GroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '评审小组' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not create the group', {
        description: 'group already exists'
      })
    )
  })
})
