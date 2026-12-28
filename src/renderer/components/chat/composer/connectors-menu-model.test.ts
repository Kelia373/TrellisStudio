import { describe, expect, it } from 'vitest'
import type { BotConnectorsConfig, ConnectorStatus } from '@/lib/bots-api'
import { connectorBindingEnabled, connectorsMenuModel } from './connectors-menu-model'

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
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Slack',
    state: 'coming_soon',
    connected: false,
    available: false
  }
]

const config: BotConnectorsConfig = {
  github: { enabled: true },
  google: { enabled: false },
  composio: { enabled: false, apps: [] }
}

describe('connectorsMenuModel', () => {
  it('marks only enabled + connected connectors as on for a Bot', () => {
    const model = connectorsMenuModel(statuses, config, 'chat-current')
    expect(model.onCount).toBe(1)
    expect(model.rows.map((row) => [row.id, row.on, row.enabled, row.connected])).toEqual([
      ['github', true, true, true],
      ['google', false, false, true],
      ['slack', false, false, false]
    ])
    expect(model.footnote).toBe('none')
    expect(connectorBindingEnabled(config, 'github')).toBe(true)
    expect(connectorBindingEnabled(config, 'google')).toBe(false)
    expect(connectorBindingEnabled(null, 'github')).toBe(false)
  })

  it('shows the host connected connectors for a non-Bot surface', () => {
    const model = connectorsMenuModel(statuses, null, 'chat-current')
    expect(model.onCount).toBe(2)
    expect(model.rows.filter((row) => row.on).map((row) => row.id)).toEqual(['github', 'google'])
    expect(model.rows[2].comingSoon).toBe(true)
  })

  it('tells a stale chat to reload and the launcher that changes apply to the next chat', () => {
    expect(connectorsMenuModel(statuses, config, 'chat-stale').footnote).toBe('reload-chat')
    expect(connectorsMenuModel(statuses, config, 'launcher').footnote).toBe('next-chat')
    expect(connectorsMenuModel([], config, 'chat-stale').footnote).toBe('reload-chat')
    expect(connectorsMenuModel([], config, 'launcher').footnote).toBe('none')
  })

  it('shows Composio on only when enabled with checked apps that are actually connected', () => {
    const withComposio: ConnectorStatus[] = [
      ...statuses,
      {
        id: 'composio',
        name: 'Composio',
        description: 'Composio',
        state: 'connected',
        connected: true,
        available: true
      }
    ]
    const composio = {
      configured: true,
      accounts: [
        {
          id: 'ca-notion',
          appSlug: 'notion',
          status: 'ACTIVE',
          accountLabel: 'Owner',
          active: true
        },
        { id: 'ca-slack', appSlug: 'slack', status: 'ACTIVE', accountLabel: 'Acme', active: true },
        { id: 'ca-linear', appSlug: 'linear', status: 'EXPIRED', active: false }
      ]
    }
    const enabled: BotConnectorsConfig = {
      github: { enabled: false },
      google: { enabled: false },
      composio: { enabled: true, apps: ['notion', 'slack'] }
    }
    for (const binding of [enabled, null]) {
      const unknown = connectorsMenuModel(withComposio, binding, 'chat-current', null)
      expect(unknown.rows.find((entry) => entry.id === 'composio')?.on).toBe(false)
    }
    const model = connectorsMenuModel(withComposio, enabled, 'chat-current', composio)
    const row = model.rows.find((entry) => entry.id === 'composio')
    expect(row).toMatchObject({
      on: true,
      enabled: true,
      connected: true,
      account: 'notion、slack'
    })
    expect(model.onCount).toBe(1)
    expect(connectorBindingEnabled(enabled, 'composio')).toBe(true)

    const noApps = connectorsMenuModel(
      withComposio,
      { ...enabled, composio: { enabled: true, apps: [] } },
      'chat-current',
      composio
    )
    expect(noApps.rows.find((entry) => entry.id === 'composio')?.on).toBe(false)
    expect(
      connectorBindingEnabled({ ...enabled, composio: { enabled: true, apps: [] } }, 'composio')
    ).toBe(false)

    const expiredOnly = connectorsMenuModel(
      withComposio,
      { ...enabled, composio: { enabled: true, apps: ['linear'] } },
      'chat-current',
      composio
    )
    const expiredRow = expiredOnly.rows.find((entry) => entry.id === 'composio')
    expect(expiredRow?.on).toBe(false)
    expect(expiredRow?.enabled).toBe(true)
    expect(expiredRow?.detail).toContain('尚未连接')

    const disabled = connectorsMenuModel(
      withComposio,
      { ...enabled, composio: { enabled: false, apps: ['notion'] } },
      'chat-current',
      composio
    )
    expect(disabled.rows.find((entry) => entry.id === 'composio')?.on).toBe(false)

    // Non-Bot host surface: connected key means on, listing active apps.
    const host = connectorsMenuModel(withComposio, null, 'chat-current', composio)
    expect(host.rows.find((entry) => entry.id === 'composio')).toMatchObject({
      on: true,
      enabled: true,
      account: 'notion、slack'
    })
    expect(host.onCount).toBe(3)
  })
})
