import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotConnectorsConfig, ConnectorStatus } from '@/lib/bots-api'
import { useBotSettingsDrillStore } from '@/pages/bot-settings/bot-settings-drill-store'
import { useProjectStore } from '@/stores/project-store'
import { resetShellLayoutStoreForTests, useShellLayoutStore } from '@/stores/shell-layout-store'
import { ComposerConnectorsButton, ComposerWorktreeLabel } from './ComposerFoot'
import type { ComposerConnectorsProps, ConnectorsHost } from './connectors-menu-model'

const statuses: ConnectorStatus[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'GitHub via gh',
    state: 'connected',
    connected: true,
    available: true,
    account: 'octo',
    host: 'github.com'
  },
  {
    id: 'google',
    name: 'Google (Gmail)',
    description: 'Google via gog',
    state: 'connected',
    connected: true,
    available: true,
    account: 'owner@gmail.com'
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Slack',
    state: 'coming_soon',
    connected: false,
    available: false
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Linear',
    state: 'coming_soon',
    connected: false,
    available: false
  }
]

function binding(overrides: Partial<BotConnectorsConfig> = {}): BotConnectorsConfig {
  return {
    github: { enabled: true, repos: [] },
    google: { enabled: true, account: null },
    composio: { enabled: false, apps: [] },
    ...overrides
  }
}

function renderButton(host: ConnectorsHost, overrides: Partial<ComposerConnectorsProps> = {}) {
  const onToggle = vi.fn()
  const onRefresh = vi.fn()
  const onReloadChat = vi.fn()
  const onClosed = vi.fn()
  render(
    <ComposerConnectorsButton
      connectorsHost={host}
      onClosed={onClosed}
      connectors={{
        statuses,
        botSlug: 'arch',
        binding: binding(),
        onToggle,
        onRefresh,
        onReloadChat,
        ...overrides
      }}
    />
  )
  return { onToggle, onRefresh, onReloadChat, onClosed }
}

async function openConnectors(): Promise<void> {
  fireEvent.pointerDown(screen.getByRole('button', { name: /^Connectors/ }), {
    button: 0,
    ctrlKey: false
  })
  await screen.findByRole('menu')
}

describe('ComposerConnectorsButton (Composer V2 foot row)', () => {
  beforeEach(() => {
    resetShellLayoutStoreForTests()
    useShellLayoutStore.setState({ status: 'ready' })
    useBotSettingsDrillStore.setState({ viewByWorkspace: {} })
  })
  afterEach(() => cleanup())

  it('highlights only connectors enabled for this Bot AND connected on this host', () => {
    renderButton('chat-current', { binding: binding({ google: { enabled: false } }) })
    const button = screen.getByRole('button', { name: 'Connectors, 1 on' })
    expect(button.querySelector('[data-connector-logo="github"]')).not.toBeNull()
    expect(button.querySelector('[data-connector-logo="gmail"]')).toBeNull()
    expect(button.querySelector('[data-connector-samples]')).toBeNull()
    expect(button.textContent).toBe('Connectors')
  })

  it('shows a different connector set for a different Bot and follows live switches', () => {
    const githubOnly = binding({ google: { enabled: false } })
    const googleOnly = binding({ github: { enabled: false }, google: { enabled: true } })
    const { rerender } = render(
      <ComposerConnectorsButton
        connectorsHost="chat-current"
        connectors={{ statuses, botSlug: 'dev', binding: githubOnly }}
      />
    )
    expect(screen.getByRole('button', { name: 'Connectors, 1 on' })).toBeInTheDocument()
    expect(
      screen
        .getByRole('button', { name: 'Connectors, 1 on' })
        .querySelector('[data-connector-logo="github"]')
    ).not.toBeNull()

    rerender(
      <ComposerConnectorsButton
        connectorsHost="chat-current"
        connectors={{ statuses, botSlug: 'arch', binding: googleOnly }}
      />
    )
    const archButton = screen.getByRole('button', { name: 'Connectors, 1 on' })
    expect(archButton.querySelector('[data-connector-logo="gmail"]')).not.toBeNull()
    expect(archButton.querySelector('[data-connector-logo="github"]')).toBeNull()
  })

  it('highlights a connected connector only while the Bot binding enables it', () => {
    renderButton('chat-current', {
      binding: binding({
        github: { enabled: true },
        google: { enabled: false }
      })
    })
    expect(screen.getByRole('button', { name: 'Connectors, 1 on' })).toBeInTheDocument()
    cleanup()

    renderButton('chat-current', {
      binding: binding({ github: { enabled: false }, google: { enabled: false } })
    })
    const button = screen.getByRole('button', { name: 'Connectors, 0 on' })
    expect(button.querySelector('[data-connector-samples="true"]')).not.toBeNull()
    expect(
      Array.from(button.querySelectorAll('[data-connector-logo]')).map((logo) =>
        logo.getAttribute('data-connector-logo')
      )
    ).toEqual(['gmail', 'github', 'notion'])
  })

  it('shows the sample app logos while no connector is enabled', () => {
    renderButton('chat-current', {
      binding: binding({ github: { enabled: false }, google: { enabled: false } })
    })
    const samples = screen
      .getByRole('button', { name: 'Connectors, 0 on' })
      .querySelector('[data-connector-samples="true"]') as HTMLElement
    for (const logo of samples.querySelectorAll('[data-connector-logo]')) {
      expect(logo).toHaveAttribute('aria-hidden', 'true')
    }
  })

  it('opens a connectors panel (not MCP servers), toggles a Bot binding and links to Bot settings', async () => {
    const { onToggle } = renderButton('chat-current')
    await openConnectors()
    expect(screen.getByRole('menu')).toHaveTextContent('Connectors')
    expect(screen.getByText('2 on')).toBeInTheDocument()
    expect(screen.queryByText('MCP servers')).toBeNull()
    expect(screen.queryByText(/Manage MCP servers/)).toBeNull()
    expect(screen.getByTestId('composer-connector-github')).toHaveTextContent('GitHub')
    expect(screen.getByTestId('composer-connector-google')).toHaveTextContent('Google (Gmail)')
    expect(screen.getByTestId('composer-connector-slack')).toHaveTextContent('即将支持')

    const github = screen.getByTestId('composer-connector-github')
    expect(github).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(github)
    expect(onToggle).toHaveBeenCalledWith('github', false)

    fireEvent.click(screen.getByTestId('composer-connectors-manage'))
    expect(useShellLayoutStore.getState()).toMatchObject({
      lastColumnTabByProject: { 'bot:arch': 'settings' },
      botSettingsPageByProject: { 'bot:arch': 'connectors' },
      sidePanelVisibleByProject: { 'bot:arch': true }
    })
    expect(useBotSettingsDrillStore.getState().viewByWorkspace['bot:arch']).toBe('connectors')
  })

  it('shows the host connected connectors for a non-Bot chat without an MCP list', async () => {
    renderButton('chat-current', { botSlug: null, binding: null })
    expect(screen.getByRole('button', { name: 'Connectors, 2 on' })).toBeInTheDocument()
    await openConnectors()
    expect(screen.getByTestId('composer-connector-github')).toBeInTheDocument()
    expect(screen.getByTestId('composer-connector-github')).not.toHaveAttribute(
      'role',
      'menuitemcheckbox'
    )
    expect(screen.queryByText('MCP servers')).toBeNull()
    expect(screen.getByTestId('composer-connectors-manage')).toHaveTextContent(
      '在 Bot 设置 → 连接器中按 Bot 启用'
    )
  })

  it('marks disconnected connectors honestly and refreshes the host probe', async () => {
    const { onRefresh } = renderButton('chat-current', {
      statuses: [
        {
          id: 'github',
          name: 'GitHub',
          description: 'GitHub via gh',
          state: 'not_installed',
          connected: false,
          available: true,
          guidance: '安装 gh'
        },
        {
          id: 'google',
          name: 'Google (Gmail)',
          description: 'Google via gog',
          state: 'not_connected',
          connected: false,
          available: true,
          guidance: '运行 gog auth login'
        }
      ]
    })
    expect(screen.getByRole('button', { name: 'Connectors, 0 on' })).toBeInTheDocument()
    await openConnectors()
    expect(screen.getByTestId('composer-connector-github')).toHaveTextContent('未安装')
    expect(screen.getByTestId('composer-connector-google')).toHaveTextContent('未连接')
    fireEvent.click(screen.getByTestId('composer-connectors-refresh'))
    expect(onRefresh).toHaveBeenCalledOnce()
  })

  it('shows an empty registry with an honest note', async () => {
    renderButton('chat-current', { statuses: [], botSlug: null, binding: null })
    const button = screen.getByRole('button', { name: 'Connectors, 0 on' })
    expect(button.textContent).toBe('Connectors')
    expect(button.querySelector('[data-connector-samples]')).not.toBeNull()
    await openConnectors()
    expect(screen.getByText('No connectors yet')).toBeInTheDocument()
  })

  it('tells the launcher that a change applies to the next chat', async () => {
    renderButton('launcher')
    await openConnectors()
    expect(screen.getByText('Changes apply to the next chat you start.')).toBeInTheDocument()
  })

  it('returns focus to the composer on Escape', async () => {
    const { onClosed } = renderButton('chat-current')
    await openConnectors()
    act(() => {
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    })
    await vi.waitFor(() => expect(onClosed).toHaveBeenCalledOnce())
  })
})

describe('ComposerWorktreeLabel (running chat, read-only)', () => {
  const initial = useProjectStore.getState()
  beforeEach(() => {
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'termul', path: '/w', isGitRepo: true, gitBranch: 'dev', worktrees: [] }
      ]
    } as never)
  })
  afterEach(() => {
    cleanup()
    useProjectStore.setState(initial, true)
  })

  it('reads "Current checkout · branch" when the chat runs in the project folder', () => {
    render(<ComposerWorktreeLabel session={{ projectId: 'p1', cwd: '/w' }} />)
    const label = document.querySelector('[data-composer-worktree="true"]') as HTMLElement
    expect(label).toHaveTextContent('Workspace: Current checkout · dev')
    expect(label.querySelector('.fade-end')).toHaveTextContent('Current checkout · dev')
  })

  it('reads "folder · branch" for a worktree chat', () => {
    render(
      <ComposerWorktreeLabel
        session={{
          projectId: 'p1',
          cwd: '/w/.worktrees/rail-icons',
          worktreePath: '/w/.worktrees/rail-icons',
          worktreeBranch: 'feat/rail-icons'
        }}
      />
    )
    expect(document.querySelector('.fade-end')).toHaveTextContent('rail-icons · feat/rail-icons')
  })

  it('shows nothing when the project is unknown', () => {
    const { container } = render(
      <ComposerWorktreeLabel session={{ projectId: 'nope', cwd: '/x' }} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})
