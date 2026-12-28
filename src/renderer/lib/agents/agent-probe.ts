import type { SupportedAcpAgentEntry } from './supported-acp-agents'

/**
 * The one local-probe reading shared by onboarding Step 2 and the launcher
 * home. It keeps the host's vendor-CLI probe (`cliInstalled`) separate from
 * the ACP adapter's startability (`status`): an installed CLI with a missing
 * adapter is "ACP not ready", never "Not installed".
 */
export interface AgentInstallProbe {
  /** Status words for onboarding and banners. */
  label: string
  /** Short tag for compact picker rows. */
  tag: string | null
  /** One-line explanation under the status / banner. */
  detail: string
  /** null when the host did not report a separate CLI probe. */
  cliInstalled: boolean | null
}

function isAdapterBacked(entry: SupportedAcpAgentEntry): boolean {
  return (
    entry.id === 'claude-acp' || entry.id === 'codex-acp' || entry.install?.kind === 'managed-npm'
  )
}

function installPlanDetail(entry: SupportedAcpAgentEntry): string {
  if (entry.install?.kind === 'managed-npm') {
    return `Trellis will install the pinned ${entry.install.package} package in its host cache.`
  }
  if (entry.install?.kind === 'archive')
    return `Trellis downloads and installs ${entry.agent.name}.`
  return 'Install the ACP adapter to continue.'
}

function cliPrefix(entry: SupportedAcpAgentEntry, cliInstalled: boolean | null): string {
  if (cliInstalled === true) return `${entry.agent.name} CLI installed · `
  if (cliInstalled === false) return `${entry.agent.name} CLI not installed · `
  return ''
}

export function agentInstallProbe(entry: SupportedAcpAgentEntry): AgentInstallProbe {
  const cliInstalled = typeof entry.cliInstalled === 'boolean' ? entry.cliInstalled : null
  switch (entry.status) {
    case 'ready':
      return { label: 'Ready', tag: null, detail: '', cliInstalled }
    case 'install-required': {
      if (isAdapterBacked(entry)) {
        const base = installPlanDetail(entry)
        const prefix = cliPrefix(entry, cliInstalled)
        return {
          label: 'ACP not ready',
          tag: 'ACP not ready',
          detail: `${prefix}ACP adapter not installed yet. ${base}`,
          cliInstalled
        }
      }
      return {
        label: 'Install required',
        tag: 'Install',
        detail:
          entry.install?.kind === 'archive'
            ? 'Trellis downloads and installs it.'
            : installPlanDetail(entry),
        cliInstalled
      }
    }
    case 'manual-install': {
      if (cliInstalled === false) {
        return {
          label: 'CLI not installed',
          tag: 'CLI not installed',
          detail: entry.unavailableReason ?? 'Install it yourself, then check again',
          cliInstalled
        }
      }
      if (cliInstalled === true) {
        return {
          label: 'ACP not ready',
          tag: 'ACP not ready',
          detail:
            entry.unavailableReason ??
            `${entry.agent.name} CLI installed; the ACP adapter is not ready.`,
          cliInstalled
        }
      }
      return {
        label: 'Manual install',
        tag: 'Manual install',
        detail: 'Install it yourself, then check again',
        cliInstalled
      }
    }
    case 'needs-runtime': {
      const launcher = entry.runtimeLauncher === 'uvx' ? 'uv' : 'Node.js'
      return {
        label: `Needs ${launcher}`,
        tag: entry.runtimeLauncher === 'uvx' ? 'Needs uv' : 'Needs Node',
        detail: `Install ${launcher}, then restart Trellis`,
        cliInstalled
      }
    }
    case 'unavailable':
      return {
        label: 'Not available here',
        tag: 'Unavailable',
        detail: 'Not offered for this system',
        cliInstalled
      }
  }
}
