import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentSkillSummary } from '@/lib/skills-api'
import { SkillsSection } from './skills-section'

const openFile = vi.fn()
const addEditorTab = vi.fn()
const closeSettings = vi.fn()
const revealInFileManager = vi.fn()
const skillsRef = { current: [] as AgentSkillSummary[] }
const tauriRef = { current: true }

vi.mock('@/hooks/use-agent-skills', () => ({
  useAgentSkills: () => ({ skills: skillsRef.current, loading: false, reload: () => {} })
}))

vi.mock('@/lib/api', () => ({
  openerApi: {
    revealInFileManager: (path: string) => revealInFileManager(path)
  }
}))

vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: () => tauriRef.current
}))

vi.mock('@/stores/editor-store', () => ({
  useEditorStore: {
    getState: () => ({
      openFile,
      openFiles: new Map([['/home/u/.agents/skills/review/SKILL.md', {}]])
    })
  }
}))

vi.mock('@/stores/workspace-store', () => ({
  useWorkspaceStore: { getState: () => ({ addEditorTab }) }
}))

vi.mock('@/stores/settings-modal-store', () => ({
  useSettingsModalStore: { getState: () => ({ close: closeSettings }) }
}))

vi.mock('@/lib/log-api', () => ({
  logFrontendError: vi.fn()
}))

const globalSkill: AgentSkillSummary = {
  name: 'review',
  description: 'Review code',
  scope: 'global',
  path: '/home/u/.agents/skills/review/SKILL.md'
}

const secondGlobalSkill: AgentSkillSummary = {
  name: 'ui-audit',
  description: 'Audit visual hierarchy',
  scope: 'global',
  path: '/home/u/.agents/skills/ui-audit/SKILL.md'
}

const projectSkill: AgentSkillSummary = {
  name: 'writing-guidelines',
  description: 'Review docs',
  scope: 'project',
  path: '/tmp/termul-hello/.agents/skills/writing-guidelines/SKILL.md'
}

describe('SkillsSection', () => {
  beforeEach(() => {
    skillsRef.current = [globalSkill, secondGlobalSkill, projectSkill]
    tauriRef.current = true
    openFile.mockReset().mockResolvedValue(undefined)
    addEditorTab.mockReset()
    closeSettings.mockReset()
    revealInFileManager.mockReset().mockResolvedValue({ success: true })
  })

  it('renders a single unified global skills list without All/Global/Project switcher or Project group', () => {
    render(<SkillsSection />)

    expect(screen.queryByRole('radiogroup', { name: 'Which skills' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Project' })).not.toBeInTheDocument()
    expect(screen.queryByText('writing-guidelines')).not.toBeInTheDocument()

    expect(screen.getByRole('heading', { name: 'Skills' })).toBeInTheDocument()
    expect(screen.getByText('Your home folder · 2 skills')).toBeInTheDocument()
    expect(screen.getByText('review')).toBeInTheDocument()
    expect(screen.getByText('ui-audit')).toBeInTheDocument()
  })

  it('filters global skills by name or description', () => {
    render(<SkillsSection />)
    fireEvent.change(screen.getByLabelText('Filter skills'), { target: { value: 'visual' } })

    expect(screen.queryByText('review')).not.toBeInTheDocument()
    expect(screen.getByText('ui-audit')).toBeInTheDocument()
    expect(screen.getByText('Your home folder · 1 skill')).toBeInTheDocument()
  })

  it('shows a no-match panel with Clear filter', () => {
    render(<SkillsSection />)
    fireEvent.change(screen.getByLabelText('Filter skills'), { target: { value: 'zzz' } })

    expect(screen.getByText('No skills match "zzz".')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
    expect(screen.getByText('review')).toBeInTheDocument()
  })

  it('shows six rows, then Show N more', () => {
    skillsRef.current = Array.from({ length: 9 }, (_, i) => ({
      ...globalSkill,
      name: `skill-${i}`
    }))
    render(<SkillsSection />)

    expect(screen.getByText('skill-5')).toBeInTheDocument()
    expect(screen.queryByText('skill-6')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 more' }))
    expect(screen.getByText('skill-8')).toBeInTheDocument()
  })

  it('opens SKILL.md and closes settings, and reveals the folder on desktop', async () => {
    render(<SkillsSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Open review' }))
    await vi.waitFor(() => {
      expect(openFile).toHaveBeenCalledWith(globalSkill.path)
    })
    expect(addEditorTab).toHaveBeenCalledWith(globalSkill.path)
    expect(closeSettings).toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /Show in .*: review/ }))
    await vi.waitFor(() => {
      expect(revealInFileManager).toHaveBeenCalledWith(globalSkill.path)
    })
  })
})
