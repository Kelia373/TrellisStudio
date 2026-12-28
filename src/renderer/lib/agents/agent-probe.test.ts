import { describe, expect, it } from 'vitest'
import { translateText } from '@/lib/i18n'
import { agentInstallProbe } from './agent-probe'
import type { SupportedAcpAgentEntry } from './supported-acp-agents'

function codexEntry(overrides: Partial<SupportedAcpAgentEntry> = {}): SupportedAcpAgentEntry {
  return {
    id: 'codex-acp',
    configId: 'acp-registry:codex-acp',
    agent: {
      id: 'codex-acp',
      name: 'Codex',
      version: '1.12.0',
      description: 'Codex ACP',
      distribution: {}
    },
    config: null,
    status: 'install-required',
    install: {
      kind: 'managed-npm',
      package: '@agentclientprotocol/codex-acp@1.12.0'
    },
    manualInstall: null,
    runtimeLauncher: null,
    unavailableReason: null,
    cliInstalled: true,
    source: 'bundled',
    ...overrides
  }
}

describe('agentInstallProbe with the Codex CLI probe', () => {
  it('reports an installed Codex CLI whose codex-acp adapter still needs installing', () => {
    const probe = agentInstallProbe(codexEntry())

    expect(probe.label).toBe('ACP not ready')
    expect(probe.detail).toContain('Codex CLI installed')
    expect(probe.detail).toContain('ACP adapter not installed yet')
    expect(probe.detail).not.toBe('Not installed')
    expect(translateText(probe.detail, 'zh-CN')).toBe(
      '已检测到 Codex CLI，需要安装 ACP 适配器。Trellis 将在主机缓存中安装固定版本的 @agentclientprotocol/codex-acp@1.12.0 包。'
    )
  })

  it('keeps the installed CLI wording for a manual adapter install too', () => {
    const probe = agentInstallProbe(
      codexEntry({
        status: 'manual-install',
        install: null,
        unavailableReason: null
      })
    )

    expect(probe.label).toBe('ACP not ready')
    expect(probe.detail).toBe('Codex CLI installed; the ACP adapter is not ready.')
    expect(translateText(probe.detail, 'zh-CN')).toBe('已检测到 Codex CLI，但 ACP 适配器尚未就绪。')
  })

  it('still says the CLI is not installed when the host probe reports it missing', () => {
    const probe = agentInstallProbe(codexEntry({ cliInstalled: false }))

    expect(probe.label).toBe('ACP not ready')
    expect(probe.detail).toContain('Codex CLI not installed')
    expect(probe.detail).not.toContain('Codex CLI installed')
  })
})
