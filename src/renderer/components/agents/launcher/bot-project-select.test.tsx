import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import type { Project } from '@/types/project'
import { BotProjectSelect } from './bot-project-select'

vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({
    children,
    'aria-label': ariaLabel
  }: {
    children: React.ReactNode
    'aria-label'?: string
  }) => (
    <div role="button" aria-label={ariaLabel}>
      {children}
    </div>
  ),
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => (
    <div data-value={value}>{children}</div>
  )
}))

const PROJECTS = [
  { id: 'p1', name: 'Alpha', color: 'blue', path: '/work/alpha' },
  { id: 'p2', name: 'Beta', color: 'green', path: '/work/beta' }
] as Project[]

beforeEach(() => {
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

afterEach(() => {
  cleanup()
  useAppSettingsStore.getState().updateSetting('language', 'en')
})

describe('BotProjectSelect', () => {
  it('renders English labels in en and natural zh-CN labels in zh-CN', () => {
    render(
      <BotProjectSelect
        botName="Dev"
        botFolderPath="/bots/dev"
        projectId={null}
        defaultWorkingDir="/work/alpha"
        projects={PROJECTS}
        onSelect={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Project' })).toBeInTheDocument()
    expect(screen.getByText('Bot root')).toBeInTheDocument()
    expect(screen.getByText('Alpha (default)')).toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()

    act(() => useAppSettingsStore.getState().updateSetting('language', 'zh-CN'))
    expect(screen.getByRole('button', { name: '项目' })).toBeInTheDocument()
    expect(screen.getByText('Bot 根目录')).toBeInTheDocument()
    expect(screen.getByText('Alpha （默认）')).toBeInTheDocument()
    expect(screen.queryByText('Bot root')).toBeNull()

    act(() => useAppSettingsStore.getState().updateSetting('language', 'en'))
    expect(screen.getByText('Bot root')).toBeInTheDocument()
    expect(screen.getByText('Alpha (default)')).toBeInTheDocument()
  })
})
