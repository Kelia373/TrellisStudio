import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { resetDomTranslatorForTest, syncDocumentLanguage, translateText } from '@/lib/i18n'
import { resetChatActivity, seedChatActivity } from '@/lib/test-utils/chat-activity'
import { useGitStatusStore } from '@/stores/git-status-store'
import { useProjectStore } from '@/stores/project-store'
import type { Project } from '@/types/project'
import { ProjectSidebar } from './ProjectSidebar'

const {
  mockSelectDirectory,
  toastMock,
  mockGetAvailableShells,
  mockUseProjectsWithActivity,
  mockUseProjectsWithErrors
} = vi.hoisted(() => ({
  mockSelectDirectory: vi.fn(),
  toastMock: Object.assign(vi.fn(), { error: vi.fn() }),
  mockGetAvailableShells: vi.fn(),
  mockUseProjectsWithActivity: vi.fn(),
  mockUseProjectsWithErrors: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  dialogApi: {
    selectDirectory: mockSelectDirectory
  },
  shellApi: {
    getAvailableShells: mockGetAvailableShells
  },
  worktreeApi: {
    list: vi.fn().mockResolvedValue({ success: true, data: [] }),
    checkDirty: vi.fn().mockResolvedValue({
      success: true,
      data: { modified: 0, staged: 0, untracked: 0, hasChanges: false }
    }),
    ensureSymlinks: vi.fn().mockResolvedValue({ success: true, data: [] }),
    remove: vi.fn().mockResolvedValue({ success: true })
  },
  clipboardApi: {
    writeText: vi.fn().mockResolvedValue({ success: true })
  }
}))

vi.mock('sonner', () => ({ toast: toastMock }))

vi.mock('@/stores/terminal-store', async () => {
  const actual = await vi.importActual('@/stores/terminal-store')
  return {
    ...actual,
    useProjectsWithActivity: () => mockUseProjectsWithActivity(),
    useProjectsWithErrors: () => mockUseProjectsWithErrors()
  }
})

vi.mock('@/lib/utils', async () => {
  const actual = await vi.importActual('@/lib/utils')
  return { ...actual }
})

vi.mock('@/components/ui/context-menu', () => import('@/lib/test-utils/context-menu'))

// Setup mock data
beforeEach(() => {
  useProjectStore.setState(useProjectStore.getInitialState(), true)
  mockGetAvailableShells.mockReset()
  mockGetAvailableShells.mockResolvedValue({
    success: true,
    data: {
      default: { path: '/bin/bash', name: 'bash', displayName: 'Bash' },
      available: [
        { path: '/bin/bash', name: 'bash', displayName: 'Bash' },
        { path: '/usr/bin/zsh', name: 'zsh', displayName: 'Zsh' },
        { path: '/bin/sh', name: 'sh', displayName: 'Shell' }
      ]
    }
  })
  mockUseProjectsWithActivity.mockReset()
  mockUseProjectsWithActivity.mockReturnValue([])
  resetChatActivity()
  mockUseProjectsWithErrors.mockReset()
  mockUseProjectsWithErrors.mockReturnValue(new Set())
})

const mockProjects: Project[] = [
  { id: '1', name: 'Project One', color: 'blue', gitBranch: 'main' },
  { id: '2', name: 'Project Two', color: 'green', gitBranch: 'develop' }
]

const defaultProps = {
  projects: mockProjects,
  activeProjectId: '1',
  onSelectProject: vi.fn(),
  onNewProject: vi.fn(),
  onUpdateProject: vi.fn(),
  onDeleteProject: vi.fn(),
  onArchiveProject: vi.fn(),
  onRestoreProject: vi.fn(),
  onReorderProjects: vi.fn()
}

const renderWithRouter = (props = {}) => {
  return render(
    <MemoryRouter>
      <TooltipProvider>
        <ProjectSidebar {...defaultProps} {...props} />
      </TooltipProvider>
    </MemoryRouter>
  )
}

describe('ProjectSidebar Context Menu', () => {
  it('should open context menu on right-click', () => {
    renderWithRouter()

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)

    expect(screen.getByText('Rename')).toBeInTheDocument()
    expect(screen.getByText('Change color')).toBeInTheDocument()
    expect(screen.getByText('Archive')).toBeInTheDocument()
    expect(screen.getByText('Delete')).toBeInTheDocument()
  })

  it('should close context menu on escape', async () => {
    renderWithRouter()

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)

    expect(screen.getByText('Rename')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByText('Rename')).not.toBeInTheDocument()
    })
  })

  it('should start inline editing when Rename is clicked', async () => {
    renderWithRouter()

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)

    fireEvent.click(screen.getByText('Rename'))

    await waitFor(() => {
      const input = screen.getByRole('textbox')
      expect(input).toBeInTheDocument()
      expect(input).toHaveValue('Project One')
    })
  })

  it('should save rename on Enter key', async () => {
    const onUpdateProject = vi.fn()
    renderWithRouter({ onUpdateProject })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Rename'))

    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'New Project Name' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(onUpdateProject).toHaveBeenCalledWith('1', { name: 'New Project Name' })
  })

  it('should cancel rename on Escape key', async () => {
    const onUpdateProject = vi.fn()
    renderWithRouter({ onUpdateProject })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Rename'))

    const input = await screen.findByRole('textbox')
    fireEvent.change(input, { target: { value: 'New Name' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    await waitFor(() => {
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    })
    expect(onUpdateProject).not.toHaveBeenCalled()
  })

  it('should call onArchiveProject when Archive is clicked', () => {
    const onArchiveProject = vi.fn()
    renderWithRouter({ onArchiveProject })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Archive'))

    expect(onArchiveProject).toHaveBeenCalledWith('1')
  })

  it('should show delete confirmation dialog when Delete is clicked', async () => {
    renderWithRouter()

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Delete'))

    await waitFor(() => {
      expect(screen.getByText('Delete Project')).toBeInTheDocument()
      expect(screen.getByText(/Are you sure you want to delete/)).toBeInTheDocument()
    })
  })

  it('should call onDeleteProject when delete is confirmed', async () => {
    const onDeleteProject = vi.fn()
    renderWithRouter({ onDeleteProject })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Delete'))

    await waitFor(() => {
      expect(screen.getByText('Delete Project')).toBeInTheDocument()
    })

    // Click the Delete button in the confirmation dialog
    const confirmButtons = screen.getAllByText('Delete')
    const confirmButton = confirmButtons[confirmButtons.length - 1]
    fireEvent.click(confirmButton)

    expect(onDeleteProject).toHaveBeenCalledWith('1')
  })

  it('should close delete dialog when cancelled', async () => {
    const onDeleteProject = vi.fn()
    renderWithRouter({ onDeleteProject })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Delete'))

    await waitFor(() => {
      expect(screen.getByText('Delete Project')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByText('Cancel'))

    await waitFor(() => {
      expect(screen.queryByText('Delete Project')).not.toBeInTheDocument()
    })
    expect(onDeleteProject).not.toHaveBeenCalled()
  })

  it('should open color picker when Change color is clicked', async () => {
    renderWithRouter()

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)
    fireEvent.click(screen.getByText('Change color'))

    await waitFor(() => {
      expect(screen.getByText('Select Color')).toBeInTheDocument()
    })
  })
})

// F1/F2 regression guards: assert the menu OPENS on right-click for each
// surface. The F2 stub (checkForDefaultPrevented) skips open if the child
// handler calls preventDefault — so if F1's preventDefault removal is ever
// reverted in handleRowContextMenu, these tests fail
// (the menu items vanish because Radix's open step is skipped).
describe('ProjectSidebar context menu open regression (F1/F2)', () => {
  beforeEach(() => {
    useProjectStore.setState({ groups: [] })
  })

  it('project row menu opens on right-click', () => {
    renderWithRouter()

    fireEvent.contextMenu(screen.getByText('Project One'))

    expect(screen.getByText('Rename')).toBeInTheDocument()
    expect(screen.getByText('Archive')).toBeInTheDocument()
    expect(screen.getByText('Delete')).toBeInTheDocument()
  })

  it('group header menu opens on right-click', () => {
    useProjectStore.setState({
      groups: [{ id: 'group-1', name: 'My Folder', projectIds: ['1'], isCollapsed: false }]
    })
    renderWithRouter()

    fireEvent.contextMenu(screen.getByText('My Folder'))

    expect(screen.getByText('Rename group')).toBeInTheDocument()
    expect(screen.getByText('Change color')).toBeInTheDocument()
    expect(screen.getByText('Delete group (keep projects)')).toBeInTheDocument()
  })

  it('scrolls the Add Project submenu so projects below the window stay reachable', () => {
    const projects: Project[] = Array.from({ length: 24 }, (_, index) => ({
      id: String(index + 1),
      name: `Project ${index + 1}`,
      color: 'blue',
      gitBranch: 'main'
    }))
    useProjectStore.setState({
      groups: [{ id: 'group-1', name: 'My Folder', projectIds: ['1'], isCollapsed: false }]
    })
    renderWithRouter({ projects })

    fireEvent.contextMenu(screen.getByText('My Folder'))
    fireEvent.mouseEnter(screen.getByText('Add project').closest('div')!)

    const submenu = screen.getByTestId('add-project-submenu')
    expect(submenu.style.maxHeight).toBe('var(--radix-popper-available-height, 70vh)')
    expect(submenu.style.overflowY).toBe('auto')
    expect(submenu).toHaveClass('overscroll-contain')

    const lastProject = screen.getByRole('menuitemcheckbox', { name: 'Project 24' })
    expect(submenu).toContainElement(lastProject)
    expect(submenu).toContainElement(screen.getByText('Import project…'))
  })

  it('archived project menu opens on right-click', async () => {
    const archived: Project[] = [
      { id: '1', name: 'Active Project', color: 'blue', gitBranch: 'main' },
      {
        id: '2',
        name: 'Archived Project',
        color: 'green',
        gitBranch: 'develop',
        isArchived: true
      }
    ]
    renderWithRouter({ projects: archived })

    fireEvent.click(screen.getByText(/Archived \(1\)/))
    await waitFor(() => expect(screen.getByText('Archived Project')).toBeInTheDocument())

    fireEvent.contextMenu(screen.getByText('Archived Project'))

    expect(screen.getByText('Restore')).toBeInTheDocument()
    expect(screen.getByText('Delete')).toBeInTheDocument()
  })
})

describe('ProjectSidebar', () => {
  it('should render project list', () => {
    renderWithRouter()

    expect(screen.getByText('Project One')).toBeInTheDocument()
    expect(screen.getByText('Project Two')).toBeInTheDocument()
  })

  it('should call onSelectProject when project is clicked', () => {
    const onSelectProject = vi.fn()
    renderWithRouter({ onSelectProject })

    fireEvent.click(screen.getByRole('button', { name: 'Project: Project Two' }))

    expect(onSelectProject).toHaveBeenCalledWith('2')
  })

  it('renders the Projects section flat on the Rail surface with a label-panel header', () => {
    const { container } = renderWithRouter({})

    // No fill of its own: it inherits the Rail's sidebar surface.
    const root = container.firstElementChild
    expect(root).not.toHaveClass('bg-background')
    expect(root).not.toHaveClass('bg-sidebar')
    expect(screen.getByRole('heading', { name: 'Projects' })).toHaveClass('label-panel')
    // The same 20px section button as the Groups and Quick chats headers.
    const addButton = screen.getByRole('button', { name: 'Add project or folder group' })
    expect(addButton).toHaveClass('size-5', 'justify-center')
    expect(addButton.firstElementChild).toHaveClass('inline-flex', 'items-center', 'justify-center')
  })

  it('keeps the active project row plain (Paper 10X5): no keycap, the same hover wash', () => {
    renderWithRouter({ activeProjectId: '1' })

    const activeRow = screen.getByTestId('project-item-1').querySelector('[data-project-row]')
    const idleRow = screen.getByTestId('project-item-2').querySelector('[data-project-row]')
    expect(activeRow).toHaveClass('h-7.5', 'rounded-lg')
    expect(
      within(screen.getByTestId('project-item-1')).getByRole('button', { name: /^Project:/ })
    ).toHaveAttribute('aria-current', 'page')
    expect(activeRow).not.toHaveClass('keycap')
    expect(idleRow).not.toHaveClass('keycap')
    // The wash shows under the same conditions as the actions it sits under.
    for (const row of [activeRow, idleRow]) {
      expect(row).toHaveClass('hover:bg-row-hover', 'focus-within:bg-row-hover')
    }
  })

  it('shows the actions with no backdrop and fades the name out before them', () => {
    renderWithRouter({ activeProjectId: '1' })

    for (const id of ['project-item-1', 'project-item-2']) {
      const row = screen.getByTestId(id)
      const actions = within(row).getByTestId('project-row-actions')
      expect(actions.className).not.toMatch(/\b(bg-|from-)/)
      expect(actions).toHaveClass('group-hover:flex', 'group-focus-within:flex')
      expect(within(row).getByTitle(/./)).toHaveClass(
        'group-hover:fade-before-row-actions',
        'group-focus-within:fade-before-row-actions'
      )
    }
  })

  it('shows a red crash dot (no pulse) on a project with a crashed terminal', () => {
    mockUseProjectsWithErrors.mockReturnValue(new Set(['2']))
    renderWithRouter({})

    const mark = within(screen.getByTestId('project-item-2')).getByRole('img', {
      name: 'Terminal crashed'
    })
    expect(mark.firstElementChild).toHaveClass('bg-destructive', 'rounded-full')
    expect(mark.innerHTML).not.toContain('animate-pulse')
    // Keyboard users get it from the row's own name.
    expect(
      screen.getByRole('button', { name: 'Project: Project Two, terminal crashed' })
    ).toBeInTheDocument()
  })

  it('should show empty state when no projects', () => {
    renderWithRouter({ projects: [] })

    expect(screen.getByText('No projects yet')).toBeInTheDocument()
  })

  it('should not render removed navigation items', () => {
    renderWithRouter()

    // These items were removed from the sidebar
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Snapshots')).not.toBeInTheDocument()
    expect(screen.queryByText('Settings')).not.toBeInTheDocument()
    expect(screen.queryByText('Preferences')).not.toBeInTheDocument()
  })

  it('should not render removed action items', () => {
    renderWithRouter()

    // These actions were removed from the sidebar
    expect(screen.queryByText('Scan Directories')).not.toBeInTheDocument()
    expect(screen.queryByText('Import Config')).not.toBeInTheDocument()
  })

  it('should handle project with empty name gracefully', () => {
    const projectsWithEmptyName: Project[] = [
      { id: '1', name: '', color: 'blue', gitBranch: 'main' }
    ]
    renderWithRouter({ projects: projectsWithEmptyName })

    // Empty-named project still renders its row without crashing.
    expect(screen.getByTestId('active-projects-container')).toBeInTheDocument()
  })
})

describe('ProjectSidebar Name Truncation', () => {
  const longName =
    'A Very Long Project Name That Would Otherwise Wrap Onto A Second Line In The Narrow Sidebar'

  it('clips a long active project name with an end fade instead of wrapping', () => {
    renderWithRouter({
      projects: [{ id: '1', name: longName, color: 'blue', gitBranch: 'main' }],
      activeProjectId: '1'
    })

    const nameEl = screen.getByText(longName)
    // fade-end => overflow-hidden + nowrap + a 24px end fade (no ellipsis);
    // min-w-0 lets the flex child shrink below its content width so clipping kicks in.
    expect(nameEl).toHaveClass('fade-end', 'min-w-0', 'flex-1')
    // Full name remains discoverable on hover.
    expect(nameEl).toHaveAttribute('title', longName)
  })

  it('truncates a long archived project name and exposes the full name via title', () => {
    renderWithRouter({
      projects: [
        { id: '1', name: 'Active Project', color: 'blue', gitBranch: 'main' },
        { id: '2', name: longName, color: 'green', gitBranch: 'develop', isArchived: true }
      ]
    })

    // Expand the archived section.
    fireEvent.click(screen.getByText(/Archived \(1\)/))

    const nameEl = screen.getByText(longName)
    expect(nameEl).toHaveClass('truncate', 'min-w-0', 'flex-1')
    expect(nameEl).toHaveAttribute('title', longName)
  })
})

describe('ProjectSidebar Project Icons', () => {
  it('shows the project identity glyph on active projects', () => {
    renderWithRouter()

    const projectRow = screen.getByTestId('project-item-1')
    // Unresolved projects render the colored monogram tile; the folder glyph
    // is gone from project rows entirely (spec-project-icon).
    const monogram = projectRow.querySelector('[data-project-color="blue"]')
    expect(monogram).toBeInTheDocument()
    expect(monogram).toHaveTextContent('P')
    expect(projectRow.querySelector('svg[data-termul-icon="Folder"]')).not.toBeInTheDocument()
    expect(projectRow.querySelector('svg[data-termul-icon="FolderOpen"]')).not.toBeInTheDocument()
  })

  it('carries the project color on the monogram tile before the name', () => {
    renderWithRouter()

    const projectRow = screen.getByTestId('project-item-1')
    const tile = projectRow.querySelector('[data-project-color="blue"]')
    expect(tile).toHaveClass('rounded', 'bg-project-blue')
    expect(projectRow.querySelector('[data-project-row]')).not.toHaveClass('border-l-2')
  })

  it('shows the project identity glyph on archived projects', () => {
    renderWithRouter({
      projects: [
        { id: '1', name: 'Active Project', color: 'blue', gitBranch: 'main' },
        {
          id: '2',
          name: 'Archived Project',
          color: 'green',
          gitBranch: 'develop',
          isArchived: true
        }
      ]
    })

    fireEvent.click(screen.getByText(/Archived \(1\)/))

    const projectRow = screen.getByTestId('archived-project-item-2')
    const monogram = projectRow.querySelector('[data-project-color="green"]')
    expect(monogram).toBeInTheDocument()
    expect(monogram).toHaveTextContent('A')
    expect(projectRow.querySelector('svg[data-termul-icon="Folder"]')).not.toBeInTheDocument()
  })
})

describe('ProjectSidebar Archived Projects', () => {
  const projectsWithArchived: Project[] = [
    { id: '1', name: 'Active Project', color: 'blue', gitBranch: 'main' },
    { id: '2', name: 'Archived Project', color: 'green', gitBranch: 'develop', isArchived: true }
  ]

  it('should show archived section toggle when there are archived projects', () => {
    renderWithRouter({ projects: projectsWithArchived })

    expect(screen.getByText(/Archived \(1\)/)).toBeInTheDocument()
  })

  it('should not show archived projects by default', () => {
    renderWithRouter({ projects: projectsWithArchived })

    expect(screen.getByText('Active Project')).toBeInTheDocument()
    expect(screen.queryByText('Archived Project')).not.toBeInTheDocument()
  })

  it('should show archived projects when toggle is clicked', async () => {
    renderWithRouter({ projects: projectsWithArchived })

    fireEvent.click(screen.getByText(/Archived \(1\)/))

    await waitFor(() => {
      expect(screen.getByText('Archived Project')).toBeInTheDocument()
    })
  })

  it('should show Restore option in context menu for archived projects', async () => {
    renderWithRouter({ projects: projectsWithArchived })

    // Expand archived section
    fireEvent.click(screen.getByText(/Archived \(1\)/))

    await waitFor(() => {
      expect(screen.getByText('Archived Project')).toBeInTheDocument()
    })

    // Right-click on archived project
    fireEvent.contextMenu(screen.getByText('Archived Project'))

    expect(screen.getByText('Restore')).toBeInTheDocument()
    expect(screen.queryByText('Rename')).not.toBeInTheDocument()
    expect(screen.queryByText('Archive')).not.toBeInTheDocument()
  })

  it('should call onRestoreProject when Restore is clicked', async () => {
    const onRestoreProject = vi.fn()
    renderWithRouter({ projects: projectsWithArchived, onRestoreProject })

    // Expand archived section
    fireEvent.click(screen.getByText(/Archived \(1\)/))

    await waitFor(() => {
      expect(screen.getByText('Archived Project')).toBeInTheDocument()
    })

    // Right-click on archived project and click Restore
    fireEvent.contextMenu(screen.getByText('Archived Project'))
    fireEvent.click(screen.getByText('Restore'))

    expect(onRestoreProject).toHaveBeenCalledWith('2')
  })

  it('should not show archived section when there are no archived projects', () => {
    renderWithRouter({ projects: mockProjects })

    expect(screen.queryByText(/Archived/)).not.toBeInTheDocument()
  })

  it('does not apply extra opacity to an archived project activity spinner', () => {
    mockUseProjectsWithActivity.mockReturnValue(['2'])
    renderWithRouter({ projects: projectsWithArchived })
    fireEvent.click(screen.getByText(/Archived \(1\)/))

    const row = screen.getByTestId('archived-project-item-2')
    const spinner = screen.getByRole('status', { name: 'Project activity' })
    expect(row).toHaveClass('opacity-60')
    expect(spinner).not.toHaveClass('opacity-60')
  })
})

describe('ProjectSidebar Default Shell Submenu', () => {
  it('should show Set Default Shell menu item with submenu', async () => {
    renderWithRouter()

    // Wait for shells to be fetched
    await waitFor(() => {
      expect(mockGetAvailableShells).toHaveBeenCalled()
    })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)

    await waitFor(() => {
      expect(screen.getByText('Default shell')).toBeInTheDocument()
    })
  })

  it('should call onUpdateProject when shell is selected from submenu', async () => {
    const onUpdateProject = vi.fn()
    renderWithRouter({ onUpdateProject })

    // Wait for shells to be fetched
    await waitFor(() => {
      expect(mockGetAvailableShells).toHaveBeenCalled()
    })

    const projectItem = screen.getByText('Project One')
    fireEvent.contextMenu(projectItem)

    // Hover over Default Shell to show submenu
    const shellMenuItem = await screen.findByText('Default shell')
    fireEvent.mouseEnter(shellMenuItem.closest('div')!)

    // Click on Zsh in submenu
    await waitFor(() => {
      expect(screen.getByText('Zsh')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByText('Zsh'))

    expect(onUpdateProject).toHaveBeenCalledWith('1', { defaultShell: '/usr/bin/zsh' })
  })
})

describe('ProjectSidebar Activity Indicator', () => {
  function activityIndicator(item: HTMLElement): HTMLElement | null {
    return item.querySelector('[title="Activity"]')
  }

  it('should not show activity indicator when hasActivity is false', () => {
    mockUseProjectsWithActivity.mockReturnValue([])
    renderWithRouter()

    const item = screen.getByTestId('project-item-1')
    expect(activityIndicator(item)).toBeNull()
  })

  it('should show activity indicator when terminal activity is true', () => {
    mockUseProjectsWithActivity.mockReturnValue(['2'])
    renderWithRouter()

    const item = screen.getByTestId('project-item-2')
    expect(activityIndicator(item)).not.toBeNull()
    expect(activityIndicator(item)).toHaveAttribute('title', 'Activity')
    expect(screen.getByRole('status', { name: 'Project activity' })).toBeInTheDocument()
  })

  it('should show activity indicator while the host has an agent chat of the project working', () => {
    mockUseProjectsWithActivity.mockReturnValue([])
    seedChatActivity({ 'never-opened': { busy: true, projectId: '2' } })
    renderWithRouter()

    const item = screen.getByTestId('project-item-2')
    expect(activityIndicator(item)).not.toBeNull()
    expect(screen.getByRole('status', { name: 'Project activity' })).toBeInTheDocument()
  })

  it('should show activity indicator even when project is active if hasActivity is true', () => {
    mockUseProjectsWithActivity.mockReturnValue(['1'])
    renderWithRouter()

    const item = screen.getByTestId('project-item-1')
    expect(activityIndicator(item)).not.toBeNull()
  })
})

describe('ProjectSidebar Project Context Menu actions', () => {
  it('keeps the New worktree action on the project header context menu', async () => {
    const projectGit: Project[] = [
      { id: '1', name: 'Project One', color: 'blue', gitBranch: 'main', isGitRepo: true }
    ]
    renderWithRouter({ projects: projectGit, activeProjectId: '1' })

    fireEvent.contextMenu(screen.getByText('Project One'))
    expect(screen.getByText('New worktree')).toBeInTheDocument()
  })
})

describe('ProjectSidebar Folder Grouping', () => {
  beforeEach(() => {
    // Reset groups in the store before each test
    useProjectStore.setState({ groups: [] })
  })

  it('should render active projects grouped under folder section when groups are configured', () => {
    useProjectStore.setState({
      groups: [
        {
          id: 'group-1',
          name: 'My Folder',
          projectIds: ['1'],
          isCollapsed: false
        }
      ]
    })

    renderWithRouter()

    // Folder header should be visible
    expect(screen.getByText('My Folder')).toBeInTheDocument()
    // Project One (id: 1) should be nested inside the folder
    expect(screen.getByText('Project One')).toBeInTheDocument()
  })

  it('should hide folder contents when group is collapsed', async () => {
    useProjectStore.setState({
      groups: [
        {
          id: 'group-1',
          name: 'My Folder',
          projectIds: ['1'],
          isCollapsed: true
        }
      ]
    })

    renderWithRouter()

    expect(screen.getByText('My Folder')).toBeInTheDocument()
    // Since it is collapsed, Project One should NOT be rendered
    expect(screen.queryByText('Project One')).not.toBeInTheDocument()
  })

  it('should support custom folder group colors', () => {
    useProjectStore.setState({
      groups: [
        {
          id: 'group-1',
          name: 'My Folder',
          projectIds: [],
          isCollapsed: true,
          color: 'purple'
        }
      ]
    })

    renderWithRouter()

    const iconContainer = screen
      .getByTestId('rail-group-row-group-1')
      .querySelector('.text-project-purple')
    expect(iconContainer).toBeInTheDocument()
  })
})

describe('ProjectSidebar rail rows', () => {
  const gitProjects: Project[] = [
    { id: '1', name: 'Project One', color: 'blue', path: '/repo/one', isGitRepo: true },
    { id: '2', name: 'Project Two', color: 'green', path: '/repo/two', isGitRepo: true },
    { id: '3', name: 'Plain Folder', color: 'red', path: '/repo/plain', isGitRepo: false }
  ]
  const unwatch = vi.fn()
  const watchDiffStat = vi.fn(() => unwatch)
  const refreshDiffStat = vi.fn(() => Promise.resolve())
  const originalGitState = useGitStatusStore.getState()

  beforeEach(() => {
    unwatch.mockClear()
    watchDiffStat.mockClear()
    refreshDiffStat.mockClear()
    useGitStatusStore.setState({
      diffStats: {},
      watchDiffStat,
      refreshDiffStat
    })
  })

  afterEach(() => {
    useGitStatusStore.setState({
      diffStats: originalGitState.diffStats,
      watchDiffStat: originalGitState.watchDiffStat,
      refreshDiffStat: originalGitState.refreshDiffStat
    })
  })

  it('has no chat chevrons, chat lists or version footer, and one + menu', () => {
    renderWithRouter({ projects: gitProjects })

    expect(screen.queryByLabelText('Expand chats')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Collapse chats')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sidebar-footer')).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Add project or folder group' })).toHaveLength(1)
    expect(screen.queryByLabelText('Create new group folder')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Create new project from header')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument()
  })

  it('has no panel toggle in the Projects header (the Rail header owns them)', () => {
    // jsdom is web: the old web-only Rail toggle used to render here.
    renderWithRouter({ projects: gitProjects })

    expect(screen.queryByRole('button', { name: 'Expand or collapse projects' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Hide sidebar' })).toBeNull()
  })

  it('the + menu offers New project and New folder group', async () => {
    const onNewProject = vi.fn()
    renderWithRouter({ projects: gitProjects, onNewProject })

    const trigger = screen.getByRole('button', { name: 'Add project or folder group' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New project' }))
    expect(onNewProject).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New folder group' }))
    expect(await screen.findByText('Create New Group')).toBeInTheDocument()
  })

  it('shows no diff stat on the expanded row (the Changes panel has it); actions overlay the name', () => {
    useGitStatusStore.setState({ diffStats: { '/repo/two': { added: 3, removed: 1 } } })
    renderWithRouter({ projects: gitProjects })

    const row = screen.getByTestId('project-item-2')
    expect(within(row).queryByTestId('project-diff-stat')).not.toBeInTheDocument()
    // The actions sit on top of the name box's end; the name fades before them.
    const actions = within(row).getByTestId('project-row-actions')
    expect(actions).toHaveClass('absolute', 'hidden', 'group-hover:flex', 'group-focus-within:flex')
    expect(actions).toContainElement(within(row).getByLabelText('Settings for Project Two'))
    expect(within(row).getByTitle('Project Two')).toHaveClass('group-hover:fade-before-row-actions')
  })

  it('hides the gear and chip on an active row at rest, so the name keeps the room', () => {
    renderWithRouter({ projects: gitProjects, activeProjectId: '1' })

    const gear = within(screen.getByTestId('project-item-1')).getByLabelText(
      'Settings for Project One'
    )
    expect(gear.parentElement).toHaveClass('hidden', 'group-hover:flex', 'group-focus-within:flex')
  })

  it('does not watch the working copies while the Rail is expanded (no stat to show)', () => {
    const { unmount } = renderWithRouter({ projects: gitProjects })

    // Only the collapsed Rail's project card shows a stat, so the expanded
    // rows start no git work for it.
    expect(watchDiffStat).not.toHaveBeenCalled()
    expect(refreshDiffStat).not.toHaveBeenCalled()
    unmount()
    expect(unwatch).not.toHaveBeenCalled()
  })

  it('does not watch a non-git project and shows no stat for it', () => {
    useGitStatusStore.setState({ diffStats: { '/repo/plain': { added: 9, removed: 9 } } })
    renderWithRouter({ projects: gitProjects })

    expect(watchDiffStat).not.toHaveBeenCalledWith('/repo/plain')
    expect(
      within(screen.getByTestId('project-item-3')).queryByTestId('project-diff-stat')
    ).not.toBeInTheDocument()
  })

  it('shows nothing and keeps the row when the stat is missing (failed refresh)', () => {
    renderWithRouter({ projects: gitProjects })

    expect(screen.queryByTestId('project-diff-stat')).not.toBeInTheDocument()
    expect(screen.getByText('Project One')).toBeInTheDocument()
  })

  it('does not run the worktree reconciler (the Rail container owns it)', async () => {
    const reconciler = await import('@/lib/worktree-reconciler')
    const spy = vi
      .spyOn(reconciler, 'reconcileProjectWorktrees')
      .mockResolvedValue(undefined as never)
    try {
      renderWithRouter({ projects: gitProjects })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('ProjectSidebar: Mono-style alignment and groups', () => {
  const railProjects: Project[] = Array.from({ length: 10 }, (_, i) => ({
    id: String(i + 1),
    name: `Rail Project ${i + 1}`,
    color: 'blue' as const,
    path: `/repo/rail-${i + 1}`,
    isGitRepo: false
  }))
  const group = (isCollapsed: boolean, ids = ['1', '2']) => ({
    id: 'group-1',
    name: 'My Folder',
    projectIds: ids,
    isCollapsed
  })

  beforeEach(() => {
    useProjectStore.setState({ groups: [] })
  })

  it('has no project search in the Rail, however many projects there are', () => {
    renderWithRouter({ projects: railProjects })
    expect(screen.queryByTestId('project-search-input')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Search projects')).not.toBeInTheDocument()
  })

  it('puts project rows and their icons on the shared Rail column', () => {
    renderWithRouter({ projects: railProjects.slice(0, 2) })

    const row = screen.getByTestId('project-item-1').querySelector('[data-project-row]')
    expect(row).toHaveClass('gap-2', 'px-3', 'rounded-lg')
    const iconColumn = row?.querySelector('[data-rail-icon-column]')
    expect(iconColumn).toHaveClass('size-4', 'shrink-0')
  })

  it('shows the folder icon at rest and a chevron on hover or focus', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    const row = screen.getByTestId('rail-group-row-group-1')
    expect(row).toHaveClass('group')
    const icon = row.querySelector('[data-rail-group-icon]')
    const chevron = row.querySelector('[data-rail-group-chevron]')
    // The group's folder icon stands for it, not a child project's icon.
    expect(icon?.querySelector('svg[data-termul-icon="Folder"]')).toBeInTheDocument()
    expect(icon?.querySelector('[data-project-color]')).toBeNull()
    expect(icon).toHaveClass('group-hover:hidden', 'group-focus-within:hidden')
    expect(chevron).toHaveClass(
      'hidden',
      'group-hover:inline-flex',
      'group-focus-within:inline-flex'
    )
    expect(chevron?.querySelector('svg[data-termul-icon="ChevronRight"]')).toBeInTheDocument()
    // The row is one button that toggles the group.
    expect(within(row).getByRole('button', { name: 'My Folder' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    // The shared inset must not override the right padding that keeps the label
    // clear of the absolute-positioned actions button.
    expect(within(row).getByRole('button', { name: 'My Folder' })).toHaveClass('px-3', 'pr-8')
  })

  it('shows a neutral folder icon for an empty group', () => {
    useProjectStore.setState({ groups: [group(true, [])] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    const icon = screen
      .getByTestId('rail-group-row-group-1')
      .querySelector('[data-rail-group-icon]')
    expect(icon?.querySelector('svg[data-termul-icon="Folder"]')).toBeInTheDocument()
  })

  it('keeps the chevron-down visible when expanded and wraps the group in one surface', () => {
    useProjectStore.setState({ groups: [group(false)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    const row = screen.getByTestId('rail-group-row-group-1')
    const icon = row.querySelector('[data-rail-group-icon]')
    const chevron = row.querySelector('[data-rail-group-chevron]')
    expect(icon).toHaveClass('hidden')
    expect(icon).not.toHaveClass('group-hover:hidden')
    expect(chevron).toHaveClass('inline-flex')
    expect(chevron).not.toHaveClass('hidden')
    expect(chevron?.querySelector('svg[data-termul-icon="ChevronDown"]')).toBeInTheDocument()

    const container = screen.getByTestId('rail-group-group-1')
    expect(container).toHaveClass('rounded-lg', 'bg-foreground/[0.03]')
    // Children sit in the same icon column; the container gives the grouping, not indentation.
    const groupList = container.querySelector('[data-group-container-id="group-1"]')
    expect(groupList).not.toHaveClass('pl-4')
    const childRow = screen.getByTestId('project-item-1').querySelector('[data-project-row]')
    expect(childRow).toHaveClass('gap-2', 'px-3')
  })

  it('has no container surface on a collapsed group', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    expect(screen.getByTestId('rail-group-group-1')).not.toHaveClass('bg-foreground/[0.03]')
  })

  it('toggles the group from the row button', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    fireEvent.click(screen.getByRole('button', { name: 'My Folder' }))

    expect(useProjectStore.getState().groups?.[0].isCollapsed).toBe(false)
  })

  it('reveals a Tab-reachable more button that opens the group menu', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    const more = screen.getByRole('button', { name: 'Group actions for My Folder' })
    expect(more).toHaveClass(
      'opacity-0',
      'group-hover:opacity-100',
      'group-focus-within:opacity-100'
    )
    expect(more).not.toHaveAttribute('tabindex', '-1')

    fireEvent.click(more)

    expect(screen.getByText('Rename group')).toBeInTheDocument()
    expect(screen.getByText('Delete group (keep projects)')).toBeInTheDocument()
  })

  it('opens the same group menu on right-click', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    fireEvent.contextMenu(screen.getByText('My Folder'))

    expect(screen.getByText('Rename group')).toBeInTheDocument()
  })

  function importProjectIntoGroup(): void {
    fireEvent.contextMenu(screen.getByText('My Folder'))
    fireEvent.mouseEnter(screen.getByText('Add project'))
    fireEvent.click(screen.getByText('Import project…'))
  }

  it('confirms an imported project with a sonner toast', async () => {
    mockSelectDirectory.mockResolvedValue({ success: true, data: '/repo/imported' })
    const addProject = vi.fn().mockResolvedValue({ id: 'imported', name: 'imported' })
    useProjectStore.setState({ groups: [group(true)], addProject })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    importProjectIntoGroup()

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith('Project created', {
        description: 'Created project "imported" and added to group.'
      })
    )
    expect(addProject).toHaveBeenCalledWith(
      'imported',
      'blue',
      '/repo/imported',
      undefined,
      undefined
    )
  })

  it('moves the existing project into the group when its folder is imported again', async () => {
    mockSelectDirectory.mockResolvedValue({ success: true, data: '/repo/rail-3/' })
    const addProject = vi.fn()
    const projects = railProjects.slice(0, 3).map((p) => ({ ...p, path: `/repo/rail-${p.id}` }))
    const selectProject = vi.fn()
    useProjectStore.setState({ groups: [group(true)], addProject, selectProject, projects })
    renderWithRouter({ projects })

    importProjectIntoGroup()

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith('Project moved', {
        description: '"Rail Project 3" was already a project. Moved it to the group.'
      })
    )
    expect(addProject).not.toHaveBeenCalled()
    expect(selectProject).toHaveBeenCalledWith('3')
    expect(useProjectStore.getState().groups[0]?.projectIds).toContain('3')
  })

  it('reports a failed project import with a sonner error toast', async () => {
    mockSelectDirectory.mockRejectedValue(new Error('dialog failed'))
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    importProjectIntoGroup()

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith('Error', {
        description: 'Failed to create project from folder: dialog failed'
      })
    )
  })

  it('renames a group inline from the menu', () => {
    useProjectStore.setState({ groups: [group(true)] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    fireEvent.click(screen.getByRole('button', { name: 'Group actions for My Folder' }))
    fireEvent.click(screen.getByText('Rename group'))
    const input = screen.getByRole('textbox', { name: 'Rename group My Folder' })
    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(useProjectStore.getState().groups?.[0].name).toBe('Renamed')
  })

  it('colours the folder icon with the group colour', () => {
    useProjectStore.setState({ groups: [{ ...group(true), color: 'green' }] })
    renderWithRouter({ projects: railProjects.slice(0, 3) })

    const folder = screen
      .getByTestId('rail-group-row-group-1')
      .querySelector('[data-rail-group-icon] svg[data-termul-icon="Folder"]')
    expect(folder).toHaveClass('text-project-green')
  })

  describe('section headers', () => {
    it('shows only the Projects header, with its + menu, when there is no group', () => {
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument()
      expect(screen.queryByText('Groups')).not.toBeInTheDocument()
      expect(screen.queryByTestId('rail-section-groups')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'New group' })).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Add project or folder group' })).toHaveLength(1)
    })

    it('shows Groups and Projects headers once a group exists', () => {
      useProjectStore.setState({ groups: [group(true)] })
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      expect(screen.getByRole('heading', { name: 'Groups' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument()
      // One Projects header: the sidebar's own steps aside.
      expect(screen.getAllByRole('heading', { name: 'Projects' })).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'New group' })).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'Add project or folder group' })).toHaveLength(1)
    })

    it('keeps the top-level Projects section above the inner Groups and ungrouped rows', () => {
      useProjectStore.setState({ groups: [group(false)] })
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      const precedes = (a: Node, b: Node): boolean =>
        Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      const projectsHeader = screen.getByTestId('rail-section-projects')
      const groupsHeader = screen.getByTestId('rail-section-groups')
      const grouped = screen.getByTestId('grouped-projects-container')
      const ungrouped = screen.getByTestId('ungrouped-projects-container')

      expect(precedes(projectsHeader, groupsHeader)).toBe(true)
      expect(precedes(groupsHeader, grouped)).toBe(true)
      expect(precedes(grouped, ungrouped)).toBe(true)
      expect(screen.getAllByRole('heading', { name: 'Projects' })).toHaveLength(1)
      expect(within(grouped).getByTestId('project-item-1')).toBeInTheDocument()
      expect(within(grouped).getByTestId('project-item-2')).toBeInTheDocument()
      expect(within(grouped).queryByTestId('project-item-3')).not.toBeInTheDocument()
      expect(within(ungrouped).getByTestId('project-item-3')).toBeInTheDocument()
    })

    it('keeps the Projects header when every project is grouped', () => {
      useProjectStore.setState({ groups: [group(false, ['1', '2', '3'])] })
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      expect(screen.getByTestId('rail-section-projects')).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: 'Add project or folder group' })
      ).toBeInTheDocument()
    })

    it('opens the New group dialog from the Groups +', async () => {
      useProjectStore.setState({ groups: [group(true)] })
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      fireEvent.click(screen.getByRole('button', { name: 'New group' }))

      expect(await screen.findByText('Create New Group')).toBeInTheDocument()
    })

    it('adds a project from the Projects +', async () => {
      const onNewProject = vi.fn()
      useProjectStore.setState({ groups: [group(true)] })
      renderWithRouter({ projects: railProjects.slice(0, 3), onNewProject })

      fireEvent.keyDown(screen.getByRole('button', { name: 'Add project or folder group' }), {
        key: 'Enter'
      })
      fireEvent.click(await screen.findByRole('menuitem', { name: 'New project' }))

      expect(onNewProject).toHaveBeenCalledTimes(1)
    })

    it('keeps the section and group header buttons Tab-reachable', () => {
      useProjectStore.setState({ groups: [group(true)] })
      renderWithRouter({ projects: railProjects.slice(0, 3) })

      const projectsHeader = screen.getByTestId('rail-section-projects')
      expect(projectsHeader).not.toHaveAttribute('tabindex')
      for (const name of ['Projects', 'Add project or folder group']) {
        expect(within(projectsHeader).getByRole('button', { name })).not.toHaveAttribute(
          'tabindex',
          '-1'
        )
      }
      const groupsHeader = screen.getByTestId('rail-section-groups')
      expect(groupsHeader).not.toHaveAttribute('tabindex')
      expect(within(groupsHeader).getByRole('button', { name: 'New group' })).not.toHaveAttribute(
        'tabindex',
        '-1'
      )
    })
  })
})

describe('ProjectSidebar rail sections', () => {
  const railProjects: Project[] = Array.from({ length: 4 }, (_, index) => ({
    id: String(index + 1),
    name: `Section Project ${index + 1}`,
    color: 'blue',
    path: `/repo/section-${index + 1}`
  }))

  beforeEach(() => {
    localStorage.removeItem('trellis:rail-sections')
    localStorage.removeItem('trellis:sidebar-active-tab')
    useProjectStore.setState({ groups: [] })
  })

  afterEach(() => {
    localStorage.removeItem('trellis:rail-sections')
    localStorage.removeItem('trellis:sidebar-active-tab')
  })

  const sectionOrder = (container: HTMLElement): (string | null)[] =>
    Array.from(container.querySelectorAll('[data-rail-section-block]')).map((node) =>
      node.getAttribute('data-rail-section-block')
    )

  it('switches between Bots and Projects tabs, persists selection, and completely removes Older chats', () => {
    const first = renderWithRouter({ projects: railProjects })

    // Dual tab switcher is visible with proper ARIA roles
    const tablist = screen.getByRole('tablist', { name: '侧边栏视图' })
    expect(tablist).toBeInTheDocument()
    const botsTab = screen.getByRole('tab', { name: 'Bots' })
    const projectsTab = screen.getByRole('tab', { name: 'Projects' })
    expect(projectsTab).toHaveAttribute('aria-selected', 'true')
    expect(botsTab).toHaveAttribute('aria-selected', 'false')

    // Projects tab shows Projects, Quick Chats and SSH; hides Bots and Older chats
    expect(sectionOrder(first.container)).toEqual(['projects', 'quick-chats'])
    expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Quick Chats' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Bots' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('older-chats-group')).not.toBeInTheDocument()

    // Switch to Bots tab -> persists, shows Bots + Quick Chats only, hides Projects + SSH + Older chats
    fireEvent.click(botsTab)
    expect(botsTab).toHaveAttribute('aria-selected', 'true')
    expect(projectsTab).toHaveAttribute('aria-selected', 'false')
    expect(localStorage.getItem('trellis:sidebar-active-tab')).toBe('bots')
    expect(sectionOrder(first.container)).toEqual(['bots', 'quick-chats'])
    expect(screen.getByRole('heading', { name: 'Bots' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Quick Chats' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Projects' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('older-chats-group')).not.toBeInTheDocument()

    // Remount restores the last active tab
    first.unmount()
    const remount = renderWithRouter({ projects: railProjects })
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
    expect(sectionOrder(remount.container)).toEqual(['bots', 'quick-chats'])
  })

  it('renders active tab sections with collapse arrows and independent scroll bodies', () => {
    const { container } = renderWithRouter({ projects: railProjects })

    expect(screen.getByRole('heading', { name: 'Projects' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Quick Chats' })).toBeInTheDocument()
    expect(sectionOrder(container)).toEqual(['projects', 'quick-chats'])

    for (const name of ['Projects', 'Quick Chats']) {
      const toggle = screen.getByRole('button', { name })
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(toggle.querySelector('[data-termul-icon="ChevronDown"]')).toBeInTheDocument()
    }
    for (const id of ['projects', 'quick-chats']) {
      const scroll = screen.getByTestId(`rail-section-scroll-${id}`)
      expect(scroll).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto')
      expect(container.querySelector(`[data-rail-section-block="${id}"]`)).toHaveClass(
        'min-h-[72px]'
      )
    }
  })

  it('collapses a section with its arrow and remembers the state across remounts', () => {
    const first = renderWithRouter({ projects: railProjects })
    fireEvent.click(screen.getByRole('tab', { name: 'Bots' }))
    fireEvent.click(screen.getByRole('button', { name: 'Bots' }))
    expect(screen.getByRole('button', { name: 'Bots' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('rail-section-scroll-bots')).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('trellis:rail-sections') ?? '{}').collapsed).toEqual({
      bots: true,
      projects: false,
      'quick-chats': false
    })
    first.unmount()

    renderWithRouter({ projects: railProjects })
    const toggle = screen.getByRole('button', { name: 'Bots' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.querySelector('[data-termul-icon="ChevronRight"]')).toBeInTheDocument()
    expect(screen.queryByTestId('rail-section-scroll-bots')).not.toBeInTheDocument()
  })

  it('reorders sections by dragging a title and keeps that order locally', () => {
    const first = renderWithRouter({ projects: railProjects })
    const projectsTitle = screen.getByRole('button', { name: 'Projects' })
    const quickHeader = screen.getByTestId('rail-section-quick chats')

    fireEvent.dragStart(projectsTitle)
    fireEvent.dragOver(quickHeader)
    expect(quickHeader).toHaveAttribute('data-drop-target', 'true')
    fireEvent.drop(quickHeader)

    expect(sectionOrder(first.container)).toEqual(['quick-chats', 'projects'])
    expect(JSON.parse(localStorage.getItem('trellis:rail-sections') ?? '{}').order).toEqual([
      'bots',
      'quick-chats',
      'projects'
    ])

    first.unmount()

    const remount = renderWithRouter({ projects: railProjects })
    expect(sectionOrder(remount.container)).toEqual(['quick-chats', 'projects'])
  })

  it('drag-resizes sections from the divider and remembers the sizes locally', () => {
    const first = renderWithRouter({ projects: railProjects })
    const separator = screen.getByRole('separator', {
      name: 'Resize Projects and Quick Chats sections'
    })
    fireEvent.mouseDown(separator, { clientY: 100 })
    fireEvent.mouseMove(document, { clientY: 140 })
    fireEvent.mouseUp(document)

    expect(separator).toHaveAttribute('aria-valuenow', '460')
    const stored = JSON.parse(localStorage.getItem('trellis:rail-sections') ?? '{}')
    expect(stored.sizes).toEqual({ bots: 300, projects: 460, 'quick-chats': 160 })
    expect(screen.getByTestId('rail-section-block-projects').style.flexGrow).toBe('460')
    first.unmount()

    const remount = renderWithRouter({ projects: railProjects })
    expect(screen.getByTestId('rail-section-block-projects').style.flexGrow).toBe('460')
    expect(
      screen.getByRole('separator', { name: 'Resize Projects and Quick Chats sections' })
    ).toHaveAttribute('aria-valuenow', '460')
    expect(remount.container).toBeInTheDocument()
  })

  it('supports keyboard resizing from the section divider', () => {
    renderWithRouter({ projects: railProjects })
    const separator = screen.getByRole('separator', {
      name: 'Resize Projects and Quick Chats sections'
    })
    fireEvent.keyDown(separator, { key: 'ArrowDown' })
    expect(separator).toHaveAttribute('aria-valuenow', '436')
    fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(separator).toHaveAttribute('aria-valuenow', '420')
  })

  it('hides the resize divider cleanly when a section is collapsed', () => {
    const { container } = renderWithRouter({ projects: railProjects })
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.getByRole('button', { name: 'Projects' })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(container.querySelector('hr')).toBeNull()
    expect(screen.queryByTestId('rail-section-scroll-projects')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('separator', { name: 'Resize Projects and Quick Chats sections' })
    ).not.toBeInTheDocument()
  })

  it('keeps both sidebar Projects labels in English under zh-CN without affecting other surfaces', () => {
    try {
      render(
        <MemoryRouter>
          <TooltipProvider>
            <ProjectSidebar {...defaultProps} projects={railProjects} />
            <div data-testid="other-surface-projects">Projects</div>
          </TooltipProvider>
        </MemoryRouter>
      )

      syncDocumentLanguage('zh-CN')

      const botsTab = screen.getByTestId('sidebar-tab-bots')
      const projectsTab = screen.getByTestId('sidebar-tab-projects')
      const projectsHeading = within(screen.getByTestId('rail-section-projects')).getByRole(
        'heading'
      )
      const quickChatsHeading = within(screen.getByTestId('rail-section-quick chats')).getByRole(
        'heading'
      )

      expect(botsTab).toHaveTextContent('Bots')
      expect(projectsTab).toHaveTextContent('Projects')
      expect(projectsTab).toHaveAttribute('data-i18n-ignore', 'true')
      expect(projectsHeading).toHaveTextContent('Projects')
      expect(projectsHeading).toHaveAttribute('data-i18n-ignore', 'true')
      // Neighboring sidebar section and non-sidebar surfaces still localize to Chinese.
      expect(quickChatsHeading).toHaveTextContent('快速对话')
      expect(screen.getByTestId('other-surface-projects')).toHaveTextContent('项目')
      expect(translateText('Projects', 'zh-CN')).toBe('项目')
    } finally {
      resetDomTranslatorForTest()
    }
  })

  it('auto-switches from Bots tab to Projects tab when activeProjectId externally changes to a regular project', () => {
    const view = render(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="bot:dev" />
        </TooltipProvider>
      </MemoryRouter>
    )

    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
    expect(sectionOrder(view.container)).toEqual(['bots', 'quick-chats'])

    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="2" />
        </TooltipProvider>
      </MemoryRouter>
    )

    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'false')
    expect(localStorage.getItem('trellis:sidebar-active-tab')).toBe('projects')
    expect(sectionOrder(view.container)).toEqual(['projects', 'quick-chats'])
  })

  it('auto-switches from Projects tab to Bots tab when activeProjectId externally changes to a Bot or Bot group', () => {
    const view = render(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="1" />
        </TooltipProvider>
      </MemoryRouter>
    )

    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true')

    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="bot:dev" />
        </TooltipProvider>
      </MemoryRouter>
    )

    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'false')
    expect(localStorage.getItem('trellis:sidebar-active-tab')).toBe('bots')
    expect(sectionOrder(view.container)).toEqual(['bots', 'quick-chats'])

    // Switch back to a project, then externally switch to a bot group -> also follows to Bots.
    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="2" />
        </TooltipProvider>
      </MemoryRouter>
    )
    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true')

    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="group:crew" />
        </TooltipProvider>
      </MemoryRouter>
    )
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
    expect(localStorage.getItem('trellis:sidebar-active-tab')).toBe('bots')
  })

  it('keeps manually selected sidebar tab when activeProjectId is unchanged across re-renders or empty transitions', () => {
    const view = render(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={[]} activeProjectId="1" />
        </TooltipProvider>
      </MemoryRouter>
    )

    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true')

    // User manually clicks Bots to browse while staying in project "1"
    fireEvent.click(screen.getByRole('tab', { name: 'Bots' }))
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')

    // Async projects load completes while activeProjectId remains "1" -> must NOT snap back
    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="1" />
        </TooltipProvider>
      </MemoryRouter>
    )
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'false')
    expect(sectionOrder(view.container)).toEqual(['bots', 'quick-chats'])

    // Clearing activeProjectId to empty does not override the current tab
    view.rerender(
      <MemoryRouter>
        <TooltipProvider>
          <ProjectSidebar {...defaultProps} projects={railProjects} activeProjectId="" />
        </TooltipProvider>
      </MemoryRouter>
    )
    expect(screen.getByRole('tab', { name: 'Bots' })).toHaveAttribute('aria-selected', 'true')
  })
})
