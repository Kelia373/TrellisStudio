import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectorStatus } from '@/lib/bots-api'
import {
  resetBotConnectorsStoreForTests,
  useBotConnectorsStore
} from '@/stores/bot-connectors-store'
import { ComposerConnectorsButton } from './ComposerFoot'
import { useChatConnectors } from './use-chat-connectors'

const statuses: ConnectorStatus[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'gh',
    state: 'connected',
    connected: true,
    available: true,
    account: 'octo'
  },
  {
    id: 'google',
    name: 'Google (Gmail)',
    description: 'gog',
    state: 'connected',
    connected: true,
    available: true,
    account: 'owner@gmail.com'
  }
]

function Probe({ botSlug }: { botSlug?: string }): React.JSX.Element {
  const { connectors, host } = useChatConnectors({
    id: 'session-1',
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'active',
    title: null,
    activeTurn: false,
    openTurnId: null,
    configOptions: [],
    lastError: null,
    createdAt: 1,
    botSlug
  } as never)
  return <ComposerConnectorsButton connectors={connectors} connectorsHost={host} />
}

describe('useChatConnectors (live Bot connectors)', () => {
  beforeEach(() => {
    resetBotConnectorsStoreForTests()
    useBotConnectorsStore.setState({
      statuses,
      configs: {
        arch: {
          github: { enabled: true, repos: [] },
          google: { enabled: true, account: null },
          composio: { enabled: false, apps: [] }
        },
        dev: {
          github: { enabled: true, repos: [] },
          google: { enabled: false, account: null },
          composio: { enabled: false, apps: [] }
        }
      }
    })
  })

  it('surfaces a failed toggle at the composer', async () => {
    const save = vi
      .spyOn(useBotConnectorsStore.getState(), 'saveConfig')
      .mockResolvedValue({ ok: false, message: 'write denied' })
    const failed = vi.spyOn(toast, 'error').mockReturnValue('test')
    try {
      render(<Probe botSlug="dev" />)
      fireEvent.pointerDown(screen.getByRole('button', { name: /^Connectors/ }), {
        button: 0,
        ctrlKey: false
      })
      fireEvent.click(await screen.findByTestId('composer-connector-github'))
      await waitFor(() =>
        expect(failed).toHaveBeenCalledWith('无法保存连接器配置', { description: 'write denied' })
      )
    } finally {
      save.mockRestore()
      failed.mockRestore()
    }
  })

  it('forces both host and Composio refreshes from the menu', async () => {
    const host = vi
      .spyOn(useBotConnectorsStore.getState(), 'loadStatuses')
      .mockResolvedValue(statuses)
    const apps = vi
      .spyOn(useBotConnectorsStore.getState(), 'loadComposioStatus')
      .mockResolvedValue(null)
    try {
      render(<Probe botSlug="dev" />)
      fireEvent.pointerDown(screen.getByRole('button', { name: /^Connectors/ }), {
        button: 0,
        ctrlKey: false
      })
      fireEvent.click(await screen.findByTestId('composer-connectors-refresh'))
      expect(host).toHaveBeenCalledWith(true)
      expect(apps).toHaveBeenCalledWith(true)
    } finally {
      host.mockRestore()
      apps.mockRestore()
    }
  })

  it('follows the current Bot when switching sessions: arch shows GitHub + Gmail, dev only GitHub', () => {
    const { rerender } = render(<Probe botSlug="arch" />)
    const archButton = screen.getByRole('button', { name: 'Connectors, 2 on' })
    expect(archButton.querySelector('[data-connector-logo="github"]')).not.toBeNull()
    expect(archButton.querySelector('[data-connector-logo="gmail"]')).not.toBeNull()

    rerender(<Probe botSlug="dev" />)
    const devButton = screen.getByRole('button', { name: 'Connectors, 1 on' })
    expect(devButton.querySelector('[data-connector-logo="github"]')).not.toBeNull()
    expect(devButton.querySelector('[data-connector-logo="gmail"]')).toBeNull()

    rerender(<Probe />)
    const hostButton = screen.getByRole('button', { name: 'Connectors, 2 on' })
    expect(hostButton.querySelector('[data-connector-logo="github"]')).not.toBeNull()
    expect(hostButton.querySelector('[data-connector-logo="gmail"]')).not.toBeNull()
  })

  it('follows each Bot’s checked Composio apps in real time on the composer foot and panel', async () => {
    const statusesWithComposio: ConnectorStatus[] = [
      ...statuses,
      {
        id: 'composio',
        name: 'Composio',
        description: 'Composio apps via host proxy',
        state: 'connected',
        connected: true,
        available: true,
        host: 'backend.composio.dev'
      }
    ]
    useBotConnectorsStore.setState({
      statuses: statusesWithComposio,
      composio: {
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
          },
          {
            id: 'ca-linear',
            appSlug: 'linear',
            status: 'EXPIRED',
            active: false
          }
        ]
      },
      configs: {
        arch: {
          github: { enabled: true, repos: [] },
          google: { enabled: true, account: null },
          composio: { enabled: true, apps: ['notion', 'slack'] }
        },
        dev: {
          github: { enabled: true, repos: [] },
          google: { enabled: false, account: null },
          composio: { enabled: true, apps: ['notion'] }
        }
      }
    })

    const { rerender } = render(<Probe botSlug="arch" />)
    expect(screen.getByRole('button', { name: 'Connectors, 3 on' })).toBeInTheDocument()

    const openPanel = async (): Promise<void> => {
      fireEvent.pointerDown(screen.getByRole('button', { name: /^Connectors/ }), {
        button: 0,
        ctrlKey: false
      })
      await screen.findByRole('menu')
    }
    await openPanel()
    expect(screen.getByTestId('composer-connector-composio')).toHaveTextContent('notion、slack')
    expect(screen.getByTestId('composer-connector-composio')).toHaveAttribute(
      'aria-checked',
      'true'
    )
    act(() => {
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    })

    rerender(<Probe botSlug="dev" />)
    expect(screen.getByRole('button', { name: 'Connectors, 2 on' })).toBeInTheDocument()
    await openPanel()
    expect(screen.getByTestId('composer-connector-composio')).toHaveTextContent('notion')
    expect(screen.getByTestId('composer-connector-composio')).not.toHaveTextContent('slack')
    act(() => {
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    })

    // Live store update: disabling Composio for dev updates the composer immediately.
    act(() => {
      useBotConnectorsStore.setState({
        configs: {
          ...useBotConnectorsStore.getState().configs,
          dev: {
            github: { enabled: true, repos: [] },
            google: { enabled: false, account: null },
            composio: { enabled: false, apps: ['notion'] }
          }
        }
      })
    })
    expect(screen.getByRole('button', { name: 'Connectors, 1 on' })).toBeInTheDocument()

    // A Bot whose checked app has no active connection does not light Composio up.
    act(() => {
      useBotConnectorsStore.setState({
        configs: {
          ...useBotConnectorsStore.getState().configs,
          dev: {
            github: { enabled: true, repos: [] },
            google: { enabled: false, account: null },
            composio: { enabled: true, apps: ['linear'] }
          }
        }
      })
    })
    expect(screen.getByRole('button', { name: 'Connectors, 1 on' })).toBeInTheDocument()
  })
})
