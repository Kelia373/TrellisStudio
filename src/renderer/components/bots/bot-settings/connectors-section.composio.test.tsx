import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotConnectorsConfig, ComposioStatus, ConnectorStatus } from '@/lib/bots-api'
import { resetBotConnectorsStoreForTests } from '@/stores/bot-connectors-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { BotConnectorsSection } from './connectors-section'

const api = vi.hoisted(() => ({
  listConnectorStatuses: vi.fn(),
  readBotConnectors: vi.fn(),
  saveBotConnectors: vi.fn(),
  getComposioStatus: vi.fn(),
  saveComposioKey: vi.fn(),
  deleteComposioKey: vi.fn(),
  startComposioOAuth: vi.fn()
}))

const opener = vi.hoisted(() => ({
  openUrlWithSystemBrowser: vi.fn(async () => ({ success: true, data: undefined }))
}))

const clipboard = vi.hoisted(() => ({
  writeText: vi.fn(async () => undefined)
}))

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))

vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, ...api }
})
vi.mock('@/lib/api', () => ({
  clipboardApi: clipboard
}))
vi.mock('@/lib/tauri-opener-api', () => ({ openerApi: opener }))
vi.mock('sonner', () => ({ toast }))

const statuses: ConnectorStatus[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'GitHub via gh',
    state: 'connected',
    connected: true,
    available: true,
    account: 'octocat',
    host: 'github.com',
    loginCommand: 'gh auth login'
  },
  {
    id: 'google',
    name: 'Google (Gmail)',
    description: 'Google via gog',
    state: 'not_connected',
    connected: false,
    available: true,
    guidance: '运行 gog auth login',
    loginCommand: 'gog auth login'
  },
  {
    id: 'composio',
    name: 'Composio',
    description: 'Composio via encrypted key',
    state: 'not_connected',
    connected: false,
    available: true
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

const connectedAccounts: ComposioStatus = {
  configured: true,
  accounts: [
    {
      id: 'ca-notion',
      appSlug: 'notion',
      status: 'ACTIVE',
      accountLabel: 'Owner Notion',
      active: true
    },
    {
      id: 'ca-slack',
      appSlug: 'slack',
      status: 'ACTIVE',
      accountLabel: 'Acme Slack',
      active: true
    }
  ]
}

describe('BotConnectorsSection Orca redesign & Composio flows', () => {
  beforeEach(() => {
    resetBotConnectorsStoreForTests()
    vi.clearAllMocks()
    useBotWorkspaceStore.setState({
      bots: [
        {
          slug: 'dev',
          name: '架构Bot',
          avatar: null,
          engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
          memoryMode: 'trellis',
          includeUserMd: true,
          mcpMode: 'inherit',
          mcpServerIds: [],
          skillMode: 'inherit',
          skillNames: [],
          permissionBias: 'same-as-chat',
          enabled: true,
          extraArgs: [],
          defaultWorkingDir: null,
          soulBytes: 10,
          memoryLines: 0,
          skills: [],
          folderPath: 'C:/data/bots/dev'
        }
      ],
      loaded: true
    })
    api.listConnectorStatuses.mockResolvedValue({ ok: true, data: statuses })
    api.readBotConnectors.mockResolvedValue({
      ok: true,
      data: {
        github: { enabled: false, repos: [] },
        google: { enabled: false, account: null },
        composio: { enabled: false, apps: [] }
      }
    })
    api.saveBotConnectors.mockImplementation(
      async (_slug: string, config: BotConnectorsConfig) => ({
        ok: true,
        data: config
      })
    )
    api.getComposioStatus.mockResolvedValue({ ok: true, data: { configured: false, accounts: [] } })
    api.saveComposioKey.mockResolvedValue({ ok: true, data: connectedAccounts })
    api.deleteComposioKey.mockResolvedValue({ ok: true, data: { configured: false, accounts: [] } })
    api.startComposioOAuth.mockResolvedValue({
      ok: true,
      data: {
        appSlug: 'linear',
        redirectUrl: 'https://auth.composio.dev/link/linear-1',
        authConfigId: 'ac-linear'
      }
    })
    opener.openUrlWithSystemBrowser.mockResolvedValue({ success: true, data: undefined })
  })

  afterEach(() => {
    cleanup()
    resetBotConnectorsStoreForTests()
    useBotWorkspaceStore.setState({ bots: [], loaded: false })
  })

  it('blocks writes until a failed binding read is retried successfully', async () => {
    api.readBotConnectors.mockResolvedValueOnce({ ok: false, message: 'Read failed' })
    render(<BotConnectorsSection botSlug="dev" />)
    expect(screen.getByTestId('bot-connectors-add')).toBeDisabled()
    expect(await screen.findByTestId('bot-connectors-config-error')).toHaveTextContent(
      'Read failed'
    )
    expect(screen.getByTestId('bot-connectors-add')).toBeDisabled()
    fireEvent.click(screen.getByTestId('bot-connectors-config-retry'))
    await screen.findByTestId('bot-connectors-empty')
    expect(screen.getByTestId('bot-connectors-add')).toBeEnabled()
    expect(api.saveBotConnectors).not.toHaveBeenCalled()
  })

  it('shows clean Level 1 empty state, opens catalog with real providers only, manages GitHub detail with 4-item menu and danger removal', async () => {
    render(<BotConnectorsSection botSlug="dev" />)

    // Level 1 empty state: zero boilerplate copy, zero disabled-but-green fake cards.
    expect(await screen.findByTestId('bot-connectors-empty')).toBeInTheDocument()
    expect(screen.queryByText(/Slack 与 Linear 即将支持/)).toBeNull()
    expect(screen.queryByTestId('bot-connector-card-github')).toBeNull()

    // Open "+ 添加" catalog dialog.
    fireEvent.click(screen.getByTestId('bot-connectors-add'))
    const dialog = await screen.findByTestId('connectors-catalog-dialog')
    expect(within(dialog).getByText('添加到 架构Bot')).toBeInTheDocument()
    expect(within(dialog).getByTestId('catalog-nav-all')).toBeInTheDocument()
    expect(within(dialog).getByTestId('catalog-nav-bot')).toHaveTextContent('架构Bot 的应用')
    expect(within(dialog).getByTestId('catalog-bot-count')).toHaveTextContent('0')
    expect(within(dialog).getByTestId('catalog-nav-composio')).toBeInTheDocument()

    // Native catalog lists only real supported providers (GitHub, Google) + Composio, no fake Slack/Linear/Vercel.
    expect(within(dialog).getByTestId('catalog-app-row-github')).toBeInTheDocument()
    expect(within(dialog).getByTestId('catalog-app-row-google')).toBeInTheDocument()
    expect(within(dialog).getByTestId('catalog-app-row-composio')).toBeInTheDocument()
    expect(within(dialog).queryByText('Slack')).toBeNull()
    expect(within(dialog).queryByText('Linear')).toBeNull()
    expect(within(dialog).queryByText('Vercel')).toBeNull()

    // Search filters the list in real time.
    fireEvent.change(within(dialog).getByTestId('catalog-search-input'), {
      target: { value: 'github' }
    })
    expect(within(dialog).getByTestId('catalog-app-row-github')).toBeInTheDocument()
    expect(within(dialog).queryByTestId('catalog-app-row-google')).toBeNull()

    // Add GitHub -> persists enabled=true, count becomes 1, button flips to 管理.
    fireEvent.click(within(dialog).getByTestId('catalog-add-github'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenCalledWith('dev', {
        github: { enabled: true, repos: [] },
        google: { enabled: false, account: null },
        composio: { enabled: false, apps: [] }
      })
    )
    expect(within(dialog).getByTestId('catalog-bot-count')).toHaveTextContent('1')
    expect(await within(dialog).findByTestId('catalog-manage-github')).toHaveTextContent('管理')

    // Switch to "<BotName> 的应用" tab and click 管理 to close dialog and open detail view.
    fireEvent.change(within(dialog).getByTestId('catalog-search-input'), { target: { value: '' } })
    fireEvent.click(within(dialog).getByTestId('catalog-nav-bot'))
    fireEvent.click(await within(dialog).findByTestId('catalog-bot-manage-github'))

    // Level 2 detail view displays dynamic probed login account + real scope.
    expect(await screen.findByTestId('connector-detail-github')).toBeInTheDocument()
    expect(screen.getByTestId('connector-detail-title')).toHaveTextContent('GitHub · octocat')
    expect(screen.getByTestId('connector-detail-subtitle')).toHaveTextContent(
      '所有仓库 · 已以 @octocat 身份登录'
    )

    // Back to Level 1 shows the single compact GitHub card.
    fireEvent.click(screen.getByTestId('connector-detail-back'))
    const ghCard = await screen.findByTestId('bot-connector-card-github')
    expect(ghCard).toHaveTextContent('GitHub · octocat')
    expect(ghCard).toHaveTextContent('所有仓库 · 已以 @octocat 身份登录')

    // Re-enter Level 2 and inspect the "..." overflow menu: strictly 4 items.
    fireEvent.click(ghCard)
    await screen.findByTestId('connector-detail-github')
    fireEvent.keyDown(screen.getByTestId('connector-detail-menu-trigger'), { key: 'Enter' })
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual([
      '添加仓库或组织',
      '添加另一个 GitHub 账户',
      '刷新',
      '从 架构Bot 移除…'
    ])

    // Refresh triggers live probe.
    fireEvent.click(screen.getByTestId('connector-menu-refresh'))
    await waitFor(() => expect(api.listConnectorStatuses).toHaveBeenCalledWith(true))

    // Add repo scope persists and updates subtitle.
    fireEvent.change(screen.getByTestId('connector-github-repo-input'), {
      target: { value: 'acme/studio' }
    })
    fireEvent.click(screen.getByTestId('connector-github-repo-add'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenLastCalledWith('dev', {
        github: { enabled: true, repos: ['acme/studio'] },
        google: { enabled: false, account: null },
        composio: { enabled: false, apps: [] }
      })
    )
    expect(screen.getByTestId('connector-detail-subtitle')).toHaveTextContent(
      '已选 1 个仓库 · 已以 @octocat 身份登录'
    )

    // Danger removal opens ConfirmDialog; confirming disables and returns to Level 1 empty state.
    fireEvent.keyDown(screen.getByTestId('connector-detail-menu-trigger'), { key: 'Enter' })
    fireEvent.click(await screen.findByTestId('connector-menu-remove'))
    const alert = await screen.findByRole('alertdialog')
    expect(alert).toHaveTextContent('从 架构Bot 移除 GitHub')
    fireEvent.click(within(alert).getByRole('button', { name: '移除' }))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenLastCalledWith('dev', {
        github: { enabled: false, repos: ['acme/studio'] },
        google: { enabled: false, account: null },
        composio: { enabled: false, apps: [] }
      })
    )
    expect(await screen.findByTestId('bot-connectors-empty')).toBeInTheDocument()
  })

  it('flows through Composio key custody, connected app whitelist, OAuth redirect and key reset via catalog & detail', async () => {
    render(<BotConnectorsSection botSlug="dev" />)
    await screen.findByTestId('bot-connectors-empty')

    // Open catalog -> "通过 Composio" tab.
    fireEvent.click(screen.getByTestId('bot-connectors-add'))
    fireEvent.click(await screen.findByTestId('catalog-nav-composio'))

    // No key yet: password input + save button disabled when empty.
    const keyInput = (await screen.findByLabelText('Composio API Key')) as HTMLInputElement
    expect(keyInput.type).toBe('password')
    expect(screen.getByTestId('composio-key-save')).toBeDisabled()

    fireEvent.click(screen.getByTestId('composio-key-guide'))
    expect(opener.openUrlWithSystemBrowser).toHaveBeenCalledWith('https://app.composio.dev/')

    // Validate & save key -> host returns connected apps.
    fireEvent.change(keyInput, { target: { value: 'composio-secret-key' } })
    fireEvent.click(screen.getByTestId('composio-key-save'))
    await waitFor(() => expect(api.saveComposioKey).toHaveBeenCalledWith('composio-secret-key'))
    expect(await screen.findByTestId('composio-key-status')).toHaveTextContent('已加密托管 API Key')
    expect(await screen.findByTestId('composio-connected-app-notion')).toHaveTextContent(
      'Owner Notion'
    )
    expect(screen.getByTestId('composio-connected-app-slack')).toHaveTextContent('Acme Slack')

    // Adding Notion automatically enables Composio and adds notion to apps whitelist.
    fireEvent.click(screen.getByTestId('composio-app-action-notion'))
    await waitFor(() =>
      expect(api.saveBotConnectors).toHaveBeenCalledWith('dev', {
        github: { enabled: false, repos: [] },
        google: { enabled: false, account: null },
        composio: { enabled: true, apps: ['notion'] }
      })
    )

    // Connect a custom app via OAuth -> opens returned redirect URL.
    fireEvent.change(screen.getByTestId('composio-app-slug-input'), {
      target: { value: 'linear' }
    })
    fireEvent.click(screen.getByTestId('composio-oauth-start'))
    await waitFor(() => expect(api.startComposioOAuth).toHaveBeenCalledWith('linear'))
    await waitFor(() =>
      expect(opener.openUrlWithSystemBrowser).toHaveBeenCalledWith(
        'https://auth.composio.dev/link/linear-1'
      )
    )

    // Clearing key returns to password form.
    fireEvent.click(screen.getByTestId('composio-key-delete'))
    await waitFor(() => expect(api.deleteComposioKey).toHaveBeenCalled())
    expect(await screen.findByLabelText('Composio API Key')).toBeInTheDocument()
  })

  it('reports a rejected Composio key honestly and keeps the form open', async () => {
    api.saveComposioKey.mockResolvedValue({
      ok: false,
      message: 'Composio API Key 无效或无权访问（HTTP 401）'
    })
    render(<BotConnectorsSection botSlug="dev" />)
    await screen.findByTestId('bot-connectors-empty')
    fireEvent.click(screen.getByTestId('bot-connectors-add'))
    fireEvent.click(await screen.findByTestId('catalog-nav-composio'))

    const keyInput = await screen.findByLabelText('Composio API Key')
    fireEvent.change(keyInput, { target: { value: 'bad-key' } })
    fireEvent.click(screen.getByTestId('composio-key-save'))

    expect(await screen.findByTestId('composio-error')).toHaveTextContent('Composio API Key 无效')
    expect(screen.getByLabelText('Composio API Key')).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalled()
  })

  it('reports a missing Composio Auth Config honestly without opening a browser', async () => {
    api.saveComposioKey.mockResolvedValue({ ok: true, data: connectedAccounts })
    api.startComposioOAuth.mockResolvedValue({
      ok: false,
      message:
        'Composio 中尚未为应用 `jira` 配置可用的 Auth Config（鉴权配置）。请先在 Composio 控制台的 Auth Configs 中为该应用创建并启用一个 Auth Config，然后重试；不要伪造授权链接。'
    })
    render(<BotConnectorsSection botSlug="dev" />)
    await screen.findByTestId('bot-connectors-empty')
    fireEvent.click(screen.getByTestId('bot-connectors-add'))
    fireEvent.click(await screen.findByTestId('catalog-nav-composio'))

    fireEvent.change(await screen.findByLabelText('Composio API Key'), {
      target: { value: 'composio-secret-key' }
    })
    fireEvent.click(screen.getByTestId('composio-key-save'))
    await screen.findByTestId('composio-key-status')

    fireEvent.click(screen.getByTestId('composio-connect-jira'))
    await waitFor(() => expect(api.startComposioOAuth).toHaveBeenCalledWith('jira'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('无法发起 Composio OAuth 授权', {
        description: expect.stringContaining('Auth Config')
      })
    )
    expect(opener.openUrlWithSystemBrowser).not.toHaveBeenCalled()
  })
})
