import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'

const { api, catalogState, toast } = vi.hoisted(() => ({
  api: {
    listApiProviders: vi.fn(),
    saveApiProvider: vi.fn(),
    deleteApiProvider: vi.fn(),
    checkApiProviderHealth: vi.fn(),
    fetchApiProviderQuota: vi.fn()
  },
  catalogState: {
    entries: [] as SupportedAcpAgentEntry[],
    checking: false,
    recheck: vi.fn()
  },
  toast: { error: vi.fn(), success: vi.fn() }
}))

vi.mock('@/lib/api-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')
  return { ...actual, ...api }
})

vi.mock('@/hooks/use-resolved-supported-acp-agents', () => ({
  useSupportedAcpAgentCatalog: () => catalogState
}))

vi.mock('sonner', () => ({ toast }))

// Radix Select portals do not render under jsdom; shim with a native <select>
// while preserving the trigger's id so labels still associate.
vi.mock('@/components/ui/select', async () => {
  const React = await import('react')
  type Item = { value: string; label: React.ReactNode; disabled?: boolean }
  const SelectCtx = React.createContext<{
    value?: string
    onValueChange?: (value: string) => void
    items: Item[]
  }>({ items: [] })
  const SelectItem = (_props: { value: string; children: React.ReactNode; disabled?: boolean }) =>
    null
  return {
    Select: ({
      value,
      onValueChange,
      children
    }: {
      value?: string
      onValueChange?: (value: string) => void
      children: React.ReactNode
    }) => {
      const items: Item[] = []
      const walk = (node: React.ReactNode): void => {
        if (!React.isValidElement(node)) return
        if (node.type === SelectItem) {
          items.push({
            value: node.props.value,
            label: node.props.children,
            disabled: node.props.disabled
          })
        }
        React.Children.forEach(node.props.children, walk)
      }
      React.Children.forEach(children, walk)
      return (
        <SelectCtx.Provider value={{ value, onValueChange, items }}>{children}</SelectCtx.Provider>
      )
    },
    SelectTrigger: ({
      className,
      id,
      ...props
    }: {
      className?: string
      id?: string
      children?: React.ReactNode
      [key: string]: unknown
    }) => {
      const ctx = React.useContext(SelectCtx)
      return (
        <select
          id={id}
          className={className}
          value={ctx.value ?? ''}
          onChange={(event) => ctx.onValueChange?.(event.target.value)}
          aria-label={props['aria-label'] as string | undefined}
        >
          {ctx.items.map((item) => (
            <option key={item.value} value={item.value} disabled={item.disabled}>
              {item.label}
            </option>
          ))}
        </select>
      )
    },
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectItem,
    SelectGroup: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectLabel: () => null,
    SelectSeparator: () => null,
    SelectScrollUpButton: () => null,
    SelectScrollDownButton: () => null
  }
})

import { ApiProviderQuotaView } from '@/components/settings/provider/ApiProviderQuotaView'
import { normalizeApiProviderQuota } from '@/components/settings/provider/api-provider-quota'
import {
  OpenCodeProviderSettings as ApiProvidersSection,
  baseUrlOrigin,
  draftErrors,
  draftOf,
  formatHealthVerdict,
  reconcileDefaultModel,
  sameBaseUrlOrigin
} from '@/components/settings/provider/OpenCodeProviderSettings'
import { resetDomTranslatorForTest, syncDocumentLanguage } from '@/lib/i18n'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'

function catalogEntry(id: string, name: string, installed = true): SupportedAcpAgentEntry {
  return {
    id,
    configId: `acp-registry:${id}`,
    agent: { id, name, version: '1.0.0', description: '', distribution: {} },
    config: installed
      ? {
          id: `acp-registry:${id}`,
          configId: `acp-registry:${id}`,
          name,
          command: id,
          args: [],
          env: {},
          allowTerminal: false
        }
      : null,
    status: installed ? 'ready' : 'install-required',
    installed,
    install: null,
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    source: 'bundled'
  }
}

const ALL_INSTALLED: SupportedAcpAgentEntry[] = [
  catalogEntry('opencode', 'OpenCode', true),
  catalogEntry('codex-acp', 'Codex', true),
  catalogEntry('claude-acp', 'Claude Code', true),
  catalogEntry('pi-acp', 'Pi', true)
]

const RELAY = {
  id: 'apip-1',
  name: 'Relay',
  kind: 'openai-compatible' as const,
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-5', 'gpt-5-mini'],
  defaultModel: 'gpt-5',
  enabled: true,
  hasApiKey: true,
  effectiveAgentId: 'opencode',
  compatibleAgentIds: ['opencode', 'codex-acp', 'pi-acp']
}

function agentOptionLabels(): string[] {
  const select = screen.getByLabelText('Coding agent') as HTMLSelectElement
  return Array.from(select.options).map((option) => option.textContent ?? '')
}

function agentValue(): string {
  return (screen.getByLabelText('Coding agent') as HTMLSelectElement).value
}

function rowAgentSelect(name: string): HTMLSelectElement {
  return screen.getByLabelText(`Agent for ${name}`) as HTMLSelectElement
}

function rowAgentOptionLabels(name: string): string[] {
  return Array.from(rowAgentSelect(name).options).map((option) => option.textContent ?? '')
}

function openApiRowMenu(name: string): void {
  fireEvent.pointerDown(screen.getByRole('button', { name: `Actions for ${name}` }), {
    button: 0,
    ctrlKey: false
  })
}

async function clickEditRow(name: string): Promise<void> {
  openApiRowMenu(name)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
}

async function clickDeleteRow(name: string): Promise<void> {
  openApiRowMenu(name)
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
}

function renderSection(): void {
  render(<ApiProvidersSection />)
}

describe('ApiProvidersSection', () => {
  beforeEach(() => {
    catalogState.entries = ALL_INSTALLED
    catalogState.checking = false
    api.fetchApiProviderQuota.mockResolvedValue({ ok: true, data: { status: 'unsupported' } })
    api.checkApiProviderHealth.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        latencyMs: 95,
        statusCode: 200,
        modelCount: 4,
        models: ['gpt-5', 'gpt-5-mini'],
        message: 'OK'
      }
    })
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
    useSettingsModalStore.setState({ view: 'app', appPage: 'provider' })
  })

  afterEach(() => {
    resetDomTranslatorForTest()
    vi.clearAllMocks()
    useAppSettingsStore.setState({ settings: { ...DEFAULT_APP_SETTINGS }, isLoaded: true })
  })

  it('renders a left-aligned Add API account button when there are 0 API accounts (no jump to right column)', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    const addButton = await screen.findByRole('button', { name: /Add API account/ })
    const section = screen.getByTestId('api-accounts-settings')
    expect(section).toHaveAttribute('data-empty', 'true')
    const leftColumn = section.querySelector('[data-slot="api-accounts-left-column"]')
    expect(leftColumn).toContainElement(addButton)
    expect(section.className).not.toContain('pl-[272px]')
    // No pseudo-bound group chrome or giant empty box.
    expect(screen.queryByText('No API accounts')).toBeNull()
    expect(screen.queryByText('0 accounts')).toBeNull()
    expect(screen.queryByText('Agent: per account')).toBeNull()
    expect(screen.queryByText('API accounts')).toBeNull()
    expect(api.listApiProviders).toHaveBeenCalledTimes(1)
  })

  it('places the agent selector in the left column, moves refresh into the right card footer, and omits static Agent: per account', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    renderSection()

    expect(await screen.findByText('Relay')).toBeTruthy()
    expect(screen.getByText('API accounts')).toBeTruthy()
    expect(screen.getByText('1 account')).toBeTruthy()
    expect(screen.queryByText('Agent: per account')).toBeNull()

    const section = screen.getByTestId('api-accounts-settings')
    const leftColumn = section.querySelector('[data-slot="api-accounts-left-column"]')
    const cardFooter = section.querySelector('[data-slot="provider-card-footer"]')
    expect(leftColumn).not.toBeNull()
    expect(cardFooter).not.toBeNull()
    expect(leftColumn).toContainElement(rowAgentSelect('Relay'))
    expect(leftColumn).toContainElement(screen.getByTestId('add-api-account-button'))
    const refreshButton = screen.getByRole('button', { name: 'Refresh API accounts usage' })
    expect(leftColumn).not.toContainElement(refreshButton)
    expect(cardFooter).toContainElement(refreshButton)

    const row = screen.getByTestId('api-provider-apip-1')
    expect(row).toHaveTextContent('Key saved · OpenAI-compatible')
    expect(row).toHaveTextContent('API')
    expect(row).not.toContainElement(rowAgentSelect('Relay'))
    expect(rowAgentSelect('Relay')).toHaveValue('opencode')
    expect(rowAgentOptionLabels('Relay')).toEqual(['OpenCode (default)', 'Codex', 'Pi'])
    // No separate per-row Test action remains; connectivity + discovery live
    // on the card footer refresh.
    expect(screen.queryByRole('button', { name: 'Test Relay' })).toBeNull()
    expect(screen.queryByText('Test')).toBeNull()
    expect(cardFooter).toHaveTextContent('Updated just now')
    // Slim card: no baseUrl, model count or default model row.
    expect(row).not.toHaveTextContent('https://api.example.com/v1')
    expect(row).not.toHaveTextContent('2 models')
    expect(row).not.toHaveTextContent('gpt-5')
    // Unsupported quota shows the shared fallback copy instead of staying silent.
    expect(within(row).getByText('Usage is not available right now.')).toBeInTheDocument()
    expect(screen.queryByTestId('api-quota-view')).toBeNull()

    api.fetchApiProviderQuota.mockClear()
    api.checkApiProviderHealth.mockClear()
    fireEvent.click(refreshButton)
    await waitFor(() => expect(api.checkApiProviderHealth).toHaveBeenCalledTimes(1))
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      providerId: 'apip-1',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1'
    })
    expect(api.fetchApiProviderQuota).toHaveBeenCalledWith('apip-1')
    expect(await screen.findByText('Connected (95 ms · 4 models detected)')).toBeInTheDocument()
  })

  it('shows per-account left-column agent selectors, renders window/balance quotas and refreshes all accounts', async () => {
    const MINIMAX = {
      ...RELAY,
      id: 'apip-minimax',
      name: 'MiniMax Coding',
      baseUrl: 'https://api.minimax.chat/v1'
    }
    const DEEPSEEK = {
      ...RELAY,
      id: 'apip-deepseek',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      effectiveAgentId: 'codex-acp',
      agentId: 'codex-acp'
    }
    api.listApiProviders.mockResolvedValue({ ok: true, data: [MINIMAX, DEEPSEEK] })
    api.fetchApiProviderQuota.mockImplementation(async (providerId: string) => {
      if (providerId === 'apip-minimax') {
        return {
          ok: true,
          data: {
            status: 'ok',
            windows: [
              {
                id: 'five_hour',
                label: '5-hour',
                percent: 42,
                resetsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
              },
              {
                id: 'weekly',
                label: 'Weekly',
                percent: 64,
                resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString()
              }
            ],
            checkedAt: Date.now()
          }
        }
      }
      return {
        ok: true,
        data: {
          status: 'ok',
          balance: { amount: 18.5, currency: 'CNY' },
          checkedAt: Date.now()
        }
      }
    })

    renderSection()

    expect(await screen.findByTestId('api-accounts-left-agent-list')).toBeInTheDocument()
    expect(rowAgentSelect('MiniMax Coding')).toHaveValue('opencode')
    expect(rowAgentSelect('DeepSeek')).toHaveValue('codex-acp')

    // MiniMax renders shared progressbar usage meter; DeepSeek renders restrained balance.
    expect(await screen.findByRole('progressbar', { name: '5-hour usage' })).toHaveAttribute(
      'aria-valuenow',
      '42'
    )
    expect(await screen.findByTestId('api-quota-balance')).toHaveTextContent('¥18.50')

    const minimaxRow = screen.getByTestId('api-provider-apip-minimax')
    const deepseekRow = screen.getByTestId('api-provider-apip-deepseek')
    expect(minimaxRow).not.toHaveTextContent('api.minimax.chat/v1')
    expect(minimaxRow).not.toHaveTextContent('2 models')
    expect(minimaxRow).not.toHaveTextContent('gpt-5')
    expect(within(minimaxRow).getByRole('progressbar', { name: '5-hour usage' })).toHaveAttribute(
      'aria-valuenow',
      '42'
    )
    expect(within(minimaxRow).getByRole('progressbar', { name: 'Weekly usage' })).toHaveAttribute(
      'aria-valuenow',
      '64'
    )
    expect(within(minimaxRow).getByText('5-hour')).toBeInTheDocument()
    expect(within(minimaxRow).getByText('Weekly')).toBeInTheDocument()
    expect(minimaxRow).toHaveTextContent(/resets in \d/)
    expect(deepseekRow).not.toHaveTextContent('api.deepseek.com/v1')
    expect(deepseekRow).not.toHaveTextContent('2 models')
    expect(deepseekRow).not.toHaveTextContent('gpt-5')
    expect(within(deepseekRow).getByTestId('api-quota-balance')).toHaveTextContent('¥18.50')

    // Footer refresh re-queries every saved API account: quota + live health
    // and model discovery in one click.
    api.fetchApiProviderQuota.mockClear()
    api.checkApiProviderHealth.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh API accounts usage' }))
    await waitFor(() => expect(api.fetchApiProviderQuota).toHaveBeenCalledTimes(2))
    expect(api.fetchApiProviderQuota).toHaveBeenCalledWith('apip-minimax')
    expect(api.fetchApiProviderQuota).toHaveBeenCalledWith('apip-deepseek')
    await waitFor(() => expect(api.checkApiProviderHealth).toHaveBeenCalledTimes(2))
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      providerId: 'apip-minimax',
      kind: 'openai-compatible',
      baseUrl: 'https://api.minimax.chat/v1'
    })
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      providerId: 'apip-deepseek',
      kind: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1'
    })
  })

  it('hides baseUrl/models and shows the standard fallback for unsupported, error, empty and missing quotas', async () => {
    const BAILIAN = {
      ...RELAY,
      id: 'apip-bailian',
      name: 'Bailian Plan',
      baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'
    }
    const FAILED = {
      ...RELAY,
      id: 'apip-error',
      name: 'Broken Plan',
      baseUrl: 'https://api.broken.example/v1'
    }
    const EMPTY = {
      ...RELAY,
      id: 'apip-empty',
      name: 'Empty Plan',
      baseUrl: 'https://api.empty.example/v1'
    }
    const MISSING = {
      ...RELAY,
      id: 'apip-missing',
      name: 'Keyless Plan',
      baseUrl: 'https://api.missing.example/v1',
      hasApiKey: false
    }
    api.listApiProviders.mockResolvedValue({ ok: true, data: [BAILIAN, FAILED, EMPTY, MISSING] })
    api.fetchApiProviderQuota.mockImplementation(async (providerId: string) => {
      if (providerId === 'apip-bailian') {
        return {
          ok: true,
          data: { status: 'unsupported', message: '该服务暂不支持自动查额度' }
        }
      }
      if (providerId === 'apip-error') {
        return {
          ok: true,
          data: { status: 'error', message: 'Quota endpoint failed' }
        }
      }
      if (providerId === 'apip-empty') {
        return { ok: true, data: { status: 'ok', windows: [], checkedAt: Date.now() } }
      }
      return { ok: true, data: { status: 'unsupported' } }
    })

    renderSection()

    await waitFor(() => expect(api.fetchApiProviderQuota).toHaveBeenCalledTimes(3))
    expect(api.fetchApiProviderQuota).not.toHaveBeenCalledWith('apip-missing')

    const cases: Array<[string, string]> = [
      ['apip-bailian', BAILIAN.baseUrl],
      ['apip-error', FAILED.baseUrl],
      ['apip-empty', EMPTY.baseUrl],
      ['apip-missing', MISSING.baseUrl]
    ]
    for (const [id, baseUrl] of cases) {
      const row = await screen.findByTestId(`api-provider-${id}`)
      expect(within(row).getByText('Usage is not available right now.')).toBeInTheDocument()
      expect(row).not.toHaveTextContent(baseUrl)
      expect(row).not.toHaveTextContent('2 models')
      expect(row).not.toHaveTextContent('gpt-5')
      expect(row).not.toHaveTextContent('该服务暂不支持自动查额度')
      expect(row).not.toHaveTextContent('Quota endpoint failed')
    }
    expect(screen.queryByTestId('api-quota-view')).toBeNull()
  })

  it('translates the standard fallback to zh-CN through the DOM translator', async () => {
    syncDocumentLanguage('zh-CN')
    api.listApiProviders.mockResolvedValue({
      ok: true,
      data: [{ ...RELAY, name: '百炼Plan' }]
    })
    api.fetchApiProviderQuota.mockResolvedValue({
      ok: true,
      data: { status: 'unsupported', message: '该服务暂不支持自动查额度' }
    })

    renderSection()

    const row = await screen.findByTestId('api-provider-apip-1')
    expect(await within(row).findByText('当前无法获取用量信息。')).toBeInTheDocument()
    expect(within(row).queryByText('Usage is not available right now.')).toBeNull()
    expect(row).not.toHaveTextContent('该服务暂不支持自动查额度')
    expect(row).not.toHaveTextContent('https://api.example.com/v1')
    expect(row).not.toHaveTextContent('2 models')
    expect(row).not.toHaveTextContent('gpt-5')
  })

  it('keeps row actions and health verdict feedback after slimming the card', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })

    renderSection()

    const row = await screen.findByTestId('api-provider-apip-1')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh API accounts usage' }))
    const verdict = await screen.findByRole('status')
    expect(verdict).toHaveTextContent('Connected (95 ms · 4 models detected)')
    expect(row).toContainElement(verdict)

    openApiRowMenu('Relay')
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
  })

  it('only lists really installed compatible agents in both the row picker and dialog', async () => {
    catalogState.entries = [
      catalogEntry('codex-acp', 'Codex', true),
      catalogEntry('opencode', 'OpenCode', false),
      catalogEntry('pi-acp', 'Pi', false),
      catalogEntry('claude-acp', 'Claude Code', true)
    ]
    api.listApiProviders.mockResolvedValue({
      ok: true,
      data: [{ ...RELAY, effectiveAgentId: 'codex-acp', agentId: 'codex-acp' }]
    })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    // OpenAI-compatible: only Codex is installed (OpenCode and Pi are not installed).
    expect(rowAgentOptionLabels('Relay')).toEqual(['Codex'])

    await clickEditRow('Relay')
    expect(agentOptionLabels()).toEqual(['Codex'])

    // Switching to Anthropic dynamically switches to installed Anthropic-compatible agents.
    fireEvent.change(screen.getByLabelText('API'), { target: { value: 'anthropic' } })
    expect(agentOptionLabels()).toEqual(['Claude Code'])
    expect(agentValue()).toBe('claude-acp')
  })

  it('shows empty-state guidance and navigates to Agents settings when no compatible agent is installed', async () => {
    catalogState.entries = [
      catalogEntry('opencode', 'OpenCode', false),
      catalogEntry('codex-acp', 'Codex', false),
      catalogEntry('claude-acp', 'Claude Code', false),
      catalogEntry('pi-acp', 'Pi', false)
    ]
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    expect(screen.getByTestId('api-dialog-no-compatible-agents')).toBeInTheDocument()
    expect(screen.queryByLabelText('Coding agent')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Go to Agents' }))
    expect(useSettingsModalStore.getState().appPage).toBe('ai-agents')
  })

  it('shows a Go-to-Agents action on a saved row when no compatible agent is installed', async () => {
    catalogState.entries = [catalogEntry('claude-acp', 'Claude Code', true)]
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    renderSection()

    const button = await screen.findByTestId('api-provider-no-agent-apip-1')
    expect(button).toHaveTextContent('No compatible agent')
    fireEvent.click(button)
    expect(useSettingsModalStore.getState().appPage).toBe('ai-agents')
  })

  it('omits Models textarea, Discover models and Default model from the slimmed dialog', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    api.saveApiProvider.mockResolvedValue({
      ok: true,
      data: { ...RELAY, models: [], defaultModel: null }
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    expect(screen.queryByLabelText('Models')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Discover models' })).toBeNull()
    expect(screen.queryByLabelText(/Default model/i)).toBeNull()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Relay ' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.com/v1' }
    })
    fireEvent.change(screen.getByLabelText('Coding agent'), { target: { value: 'codex-acp' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider).toHaveBeenCalledWith({
      id: undefined,
      name: 'Relay',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      agentId: 'codex-acp',
      apiKey: undefined
    })
  })

  it('runs a real API health handshake from the dialog and displays latency + model count or error', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    api.checkApiProviderHealth
      .mockResolvedValueOnce({
        ok: true,
        data: { ok: true, latencyMs: 142, statusCode: 200, modelCount: 12, message: 'OK' }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          ok: false,
          latencyMs: 88,
          statusCode: 401,
          message: 'Provider answered with HTTP 401 Unauthorized.'
        }
      })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.com/v1' }
    })
    fireEvent.change(screen.getByLabelText(/API key/i), {
      target: { value: 'sk-test-123' }
    })

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() =>
      expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-123',
        autoDetect: true
      })
    )
    expect(await screen.findByTestId('api-health-verdict')).toHaveTextContent(
      'Connected (142 ms · 12 models detected)'
    )

    // Changing the key resets the previous verdict and lets the user retest.
    fireEvent.change(screen.getByLabelText(/API key/i), {
      target: { value: 'sk-bad-key' }
    })
    expect(screen.queryByTestId('api-health-verdict')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    expect(await screen.findByTestId('api-health-verdict')).toHaveTextContent(
      'Invalid API key (HTTP 401). Check your key and protocol.'
    )
  })

  it('runs the live API health check from the card footer refresh instead of a row Test button', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.checkApiProviderHealth.mockResolvedValue({
      ok: true,
      data: { ok: true, latencyMs: 95, statusCode: 200, modelCount: 4, message: 'OK' }
    })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    expect(screen.queryByRole('button', { name: 'Test Relay' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh API accounts usage' }))

    expect(await screen.findByRole('status')).toHaveTextContent(
      'Connected (95 ms · 4 models detected)'
    )
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      providerId: 'apip-1',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1'
    })
  })

  it('switches the agent in place, saves immediately and keeps the editor in sync', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.saveApiProvider.mockResolvedValue({
      ok: true,
      data: { ...RELAY, agentId: 'codex-acp', effectiveAgentId: 'codex-acp' }
    })
    renderSection()

    const select = (await screen.findByLabelText('Agent for Relay')) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'codex-acp' } })

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider).toHaveBeenCalledWith({
      id: 'apip-1',
      name: 'Relay',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      models: ['gpt-5', 'gpt-5-mini'],
      defaultModel: 'gpt-5',
      agentId: 'codex-acp',
      apiKey: undefined
    })
    await waitFor(() => expect(rowAgentSelect('Relay')).toHaveValue('codex-acp'))
    expect(toast.success).toHaveBeenCalledWith('Relay now runs on Codex')

    await clickEditRow('Relay')
    expect((screen.getByLabelText('Coding agent') as HTMLSelectElement).value).toBe('codex-acp')
  })

  it('rolls back the in-place agent switch and reports a refused save', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    let settle: (outcome: { ok: boolean; message?: string }) => void = () => undefined
    api.saveApiProvider.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve
      })
    )
    renderSection()

    const select = (await screen.findByLabelText('Agent for Relay')) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'codex-acp' } })
    expect(rowAgentSelect('Relay')).toHaveValue('codex-acp')
    settle({ ok: false, message: 'disk full' })

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Could not change the agent for Relay', {
        description: 'disk full'
      })
    )
    expect(rowAgentSelect('Relay')).toHaveValue('opencode')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('removes an API account after danger confirmation and collapses back to the single button', async () => {
    api.listApiProviders
      .mockResolvedValueOnce({ ok: true, data: [RELAY] })
      .mockResolvedValueOnce({ ok: true, data: [] })
    api.deleteApiProvider.mockResolvedValue({ ok: true })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    await clickDeleteRow('Relay')
    expect(await screen.findByText('Delete Relay?')).toBeTruthy()
    expect(api.deleteApiProvider).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteApiProvider).toHaveBeenCalledWith('apip-1'))
    expect(await screen.findByTestId('api-accounts-settings')).toHaveAttribute('data-empty', 'true')
    expect(toast.success).toHaveBeenCalledWith('Deleted Relay and its key')
  })

  it('shows a retry card when the API account list cannot be read', async () => {
    api.listApiProviders
      .mockResolvedValueOnce({ ok: false, message: 'offline' })
      .mockResolvedValueOnce({ ok: true, data: [RELAY] })
    renderSection()

    expect(await screen.findByText('API accounts are not available right now')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    expect(await screen.findByTestId('api-provider-apip-1')).toBeTruthy()
  })

  it('keeps a saved key when the field is left empty and removes it only on request', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.saveApiProvider.mockResolvedValue({ ok: true, data: RELAY })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    await clickEditRow('Relay')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider.mock.calls[0][0]).toMatchObject({ id: 'apip-1', apiKey: undefined })

    await clickEditRow('Relay')
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved key' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(2))
    expect(api.saveApiProvider.mock.calls[1][0]).toMatchObject({ apiKey: '' })
  })

  it('refuses a bad URL before any round-trip', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Relay' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'api.example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(
      await screen.findByText('The base URL must start with http:// or https://.')
    ).toBeTruthy()
    expect(api.saveApiProvider).not.toHaveBeenCalled()
  })

  it('auto-detects Anthropic from an Anthropic URL, switches protocol/agent and adopts models', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    api.saveApiProvider.mockResolvedValue({
      ok: true,
      data: { ...RELAY, name: 'Token Plan', kind: 'anthropic', models: ['claude-sonnet'] }
    })
    api.checkApiProviderHealth.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        latencyMs: 110,
        statusCode: 200,
        modelCount: 1,
        models: ['claude-sonnet'],
        detectedKind: 'anthropic',
        message: 'OK'
      }
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Token Plan' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic' }
    })
    fireEvent.change(screen.getByLabelText(/API key/i), {
      target: { value: 'sk-token-plan' }
    })
    expect((screen.getByLabelText('API') as HTMLSelectElement).value).toBe('openai-compatible')

    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() =>
      expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
        apiKey: 'sk-token-plan',
        autoDetect: true
      })
    )
    expect((screen.getByLabelText('API') as HTMLSelectElement).value).toBe('anthropic')
    // OpenCode is compatible with both dialects and stays the selected agent.
    expect(agentValue()).toBe('opencode')
    expect(await screen.findByTestId('api-auto-detected-notice')).toHaveTextContent(
      'Automatically detected Anthropic'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'anthropic',
        agentId: 'opencode',
        models: ['claude-sonnet'],
        defaultModel: 'claude-sonnet'
      })
    )
  })

  it('auto-detects the protocol during Save without a prior Test click', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    api.saveApiProvider.mockResolvedValue({ ok: true, data: RELAY })
    api.checkApiProviderHealth.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        latencyMs: 70,
        statusCode: 200,
        modelCount: 1,
        models: ['claude-sonnet'],
        detectedKind: 'anthropic',
        message: 'OK'
      }
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Relay' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.com/v1' }
    })
    fireEvent.change(screen.getByLabelText(/API key/i), { target: { value: 'sk-save-probe' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-save-probe',
      autoDetect: true
    })
    expect(api.saveApiProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'anthropic',
        agentId: 'opencode',
        models: ['claude-sonnet']
      })
    )
  })

  it('respects a manually chosen protocol when it succeeds, and falls back when it fails', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add API account/ }))
    fireEvent.change(screen.getByLabelText('API'), { target: { value: 'anthropic' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.com/v1' }
    })
    fireEvent.change(screen.getByLabelText(/API key/i), { target: { value: 'sk-manual' } })

    api.checkApiProviderHealth.mockResolvedValueOnce({
      ok: true,
      data: {
        ok: true,
        latencyMs: 55,
        statusCode: 200,
        modelCount: 1,
        models: ['claude-sonnet'],
        detectedKind: 'anthropic',
        message: 'OK'
      }
    })
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() => expect(api.checkApiProviderHealth).toHaveBeenCalledTimes(1))
    expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
      kind: 'anthropic',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-manual'
    })
    expect((screen.getByLabelText('API') as HTMLSelectElement).value).toBe('anthropic')

    // Now the manually chosen protocol rejects the key; auto-detect finds OpenAI.
    api.checkApiProviderHealth.mockClear()
    api.checkApiProviderHealth
      .mockResolvedValueOnce({
        ok: true,
        data: { ok: false, latencyMs: 40, statusCode: 401, message: 'HTTP 401' }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          ok: true,
          latencyMs: 60,
          statusCode: 200,
          modelCount: 1,
          models: ['gpt-4o'],
          detectedKind: 'openai-compatible',
          message: 'OK'
        }
      })
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() => expect(api.checkApiProviderHealth).toHaveBeenCalledTimes(2))
    expect(api.checkApiProviderHealth).toHaveBeenNthCalledWith(2, {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-manual',
      autoDetect: true
    })
    expect((screen.getByLabelText('API') as HTMLSelectElement).value).toBe('openai-compatible')
    expect(await screen.findByTestId('api-auto-detected-notice')).toHaveTextContent(
      'Automatically detected OpenAI-compatible'
    )
  })

  it('requires a fresh key when the edited base URL changes origin and never probes with the old providerId', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.saveApiProvider.mockResolvedValue({ ok: true, data: RELAY })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    await clickEditRow('Relay')
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://other-origin.example.com/v1' }
    })

    expect(await screen.findByTestId('api-origin-key-required')).toHaveTextContent(
      'different origin'
    )
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    expect(await screen.findByTestId('api-health-verdict')).toHaveTextContent(
      'saved key is never sent cross-origin'
    )
    expect(api.checkApiProviderHealth).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getAllByText(/saved key is never sent cross-origin/).length).toBeGreaterThan(0)
    expect(api.saveApiProvider).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText(/API key/i), {
      target: { value: 'sk-new-origin' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() =>
      expect(api.checkApiProviderHealth).toHaveBeenCalledWith({
        providerId: 'apip-1',
        baseUrl: 'https://other-origin.example.com/v1',
        apiKey: 'sk-new-origin',
        autoDetect: true
      })
    )
  })

  it('reselects the first model when a protocol switch drops the old default model', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.saveApiProvider.mockResolvedValue({
      ok: true,
      data: {
        ...RELAY,
        kind: 'anthropic',
        models: ['claude-sonnet'],
        defaultModel: 'claude-sonnet'
      }
    })
    api.checkApiProviderHealth.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        latencyMs: 60,
        statusCode: 200,
        modelCount: 1,
        models: ['claude-sonnet'],
        detectedKind: 'anthropic',
        message: 'OK'
      }
    })
    renderSection()

    await screen.findByTestId('api-provider-apip-1')
    await clickEditRow('Relay')
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic' }
    })
    fireEvent.change(screen.getByLabelText(/API key/i), {
      target: { value: 'sk-new-origin' }
    })
    fireEvent.click(screen.getByRole('button', { name: /Test connection/i }))
    await waitFor(() =>
      expect((screen.getByLabelText('API') as HTMLSelectElement).value).toBe('anthropic')
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'anthropic',
        models: ['claude-sonnet'],
        defaultModel: 'claude-sonnet'
      })
    )
  })

  it('formats the reachable-but-no-model-list verdict in zh-CN', () => {
    expect(
      formatHealthVerdict(
        {
          ok: true,
          data: {
            ok: true,
            latencyMs: 88,
            statusCode: 400,
            message:
              'Endpoint reachable (HTTP 400 Bad Request), but this service does not expose a model list; enter the model ID manually.'
          }
        },
        'zh-CN'
      )
    ).toEqual({
      ok: true,
      message: '端点连通（延迟 88 ms；该服务未开放模型列表自动探测，请手动填写模型 ID）。'
    })
  })
})

describe('formatHealthVerdict', () => {
  it('formats zh-CN success and 401/unreachable verdicts clearly', () => {
    expect(
      formatHealthVerdict(
        {
          ok: true,
          data: { ok: true, latencyMs: 120, statusCode: 200, modelCount: 8, message: '' }
        },
        'zh-CN'
      )
    ).toEqual({ ok: true, message: '连接成功（延迟 120 ms · 检测到 8 个模型）' })

    expect(
      formatHealthVerdict(
        { ok: true, data: { ok: false, latencyMs: 65, statusCode: 401, message: 'HTTP 401' } },
        'zh-CN'
      )
    ).toEqual({ ok: false, message: 'API 密钥无效（HTTP 401），请检查密钥与协议类型。' })

    expect(
      formatHealthVerdict(
        {
          ok: true,
          data: { ok: false, latencyMs: 1000, message: 'Could not reach the provider: dns error' }
        },
        'zh-CN'
      )
    ).toEqual({ ok: false, message: '无法连接到该地址，请检查 Base URL、网络或代理设置。' })
  })
})

describe('base URL origin and default model helpers', () => {
  it('compares origins by scheme host and port, not path', () => {
    expect(baseUrlOrigin('https://api.example.com/v1')).toBe('https://api.example.com')
    expect(sameBaseUrlOrigin('https://api.example.com/v1', 'https://api.example.com/v2')).toBe(true)
    expect(sameBaseUrlOrigin('https://api.example.com/v1', 'http://api.example.com/v1')).toBe(false)
    expect(sameBaseUrlOrigin('https://api.example.com:8443/v1', 'https://api.example.com/v1')).toBe(
      false
    )
    expect(sameBaseUrlOrigin('not a url', 'https://api.example.com')).toBe(false)
  })

  it('keeps a default model present in the new list and reselects the first otherwise', () => {
    expect(reconcileDefaultModel(['gpt-5', 'gpt-5-mini'], 'gpt-5')).toBe('gpt-5')
    expect(reconcileDefaultModel(['claude-sonnet', 'claude-opus'], 'gpt-5')).toBe('claude-sonnet')
    expect(reconcileDefaultModel([], 'gpt-5')).toBe(null)
    expect(reconcileDefaultModel(undefined, 'gpt-5')).toBe('gpt-5')
  })
})

describe('draftErrors', () => {
  it('accepts a valid slim draft without models', () => {
    expect(draftErrors({ name: 'Relay', baseUrl: 'https://api.example.com/v1' })).toEqual({})
  })

  it('reports a missing name and a non-http URL', () => {
    expect(draftErrors({ name: ' ', baseUrl: 'ftp://relay' })).toEqual({
      name: 'A provider needs a name.',
      baseUrl: 'The base URL must start with http:// or https://.'
    })
  })
})

describe('draftOf', () => {
  it('turns a saved provider into an editable draft with an empty key field', () => {
    expect(draftOf(RELAY)).toEqual({
      id: 'apip-1',
      name: 'Relay',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      hasApiKey: true,
      clearKey: false,
      agentId: 'opencode',
      models: ['gpt-5', 'gpt-5-mini'],
      defaultModel: 'gpt-5'
    })
  })

  it('prefers effectiveAgentId over the stored agentId', () => {
    expect(draftOf({ ...RELAY, agentId: 'opencode', effectiveAgentId: 'codex-acp' })).toMatchObject(
      {
        agentId: 'codex-acp'
      }
    )
  })
})

describe('ApiProviderQuotaView fallback', () => {
  it('renders the standard unavailable copy for missing, error and empty ok quotas', () => {
    const { rerender } = render(<ApiProviderQuotaView quota={undefined} />)
    expect(screen.getByText('Usage is not available right now.')).toBeInTheDocument()

    rerender(
      <ApiProviderQuotaView
        quota={{ status: 'unsupported', checkedAt: null, message: '该服务暂不支持自动查额度' }}
      />
    )
    expect(screen.getByText('Usage is not available right now.')).toBeInTheDocument()
    expect(screen.queryByText('该服务暂不支持自动查额度')).toBeNull()

    rerender(
      <ApiProviderQuotaView
        quota={{ status: 'error', checkedAt: 1, message: 'raw backend error' }}
      />
    )
    expect(screen.getByText('Usage is not available right now.')).toBeInTheDocument()
    expect(screen.queryByText('raw backend error')).toBeNull()

    rerender(<ApiProviderQuotaView quota={{ status: 'ok', checkedAt: 1 }} />)
    expect(screen.getByText('Usage is not available right now.')).toBeInTheDocument()
  })
})

describe('normalizeApiProviderQuota', () => {
  it('normalizes window quotas, balance quotas and silent unsupported responses', () => {
    expect(normalizeApiProviderQuota({ ok: true, data: { status: 'unsupported' } })).toEqual({
      status: 'unsupported',
      checkedAt: null
    })

    const windowed = normalizeApiProviderQuota(
      {
        ok: true,
        data: {
          status: 'ok',
          windows: [{ label: '5-hour', used: 30, limit: 100 }]
        }
      },
      1000
    )
    expect(windowed).toMatchObject({
      status: 'ok',
      kind: 'windows',
      checkedAt: 1000,
      windows: [{ label: '5-hour', percent: 30 }]
    })

    const balanced = normalizeApiProviderQuota(
      {
        status: 'ok',
        remainingBalance: '12.4',
        currency: 'USD'
      },
      2000
    )
    expect(balanced).toMatchObject({
      status: 'ok',
      kind: 'balance',
      checkedAt: 2000,
      balance: { amount: 12.4, currency: 'USD' }
    })
  })
})
