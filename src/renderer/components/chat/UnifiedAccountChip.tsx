import { UNASSIGNED_PROJECT_ID } from '@shared/types/web-projects.types'
import type { ComponentType } from 'react'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import { type ProviderAgentKind, providerForAgentConfigId } from '@/lib/agents/provider-agent-sync'
import { useAcpStore } from '@/stores/acp-store'
import { useCurrentAgentConfigId } from './agent-model-selector/use-agent-switch'
import {
  AntigravityAccountChip as ChatAntigravityAccountChip,
  ProjectAntigravityAccountChip
} from './antigravity-account/AntigravityAccountChip'
import {
  ClaudeAccountChip as ChatClaudeAccountChip,
  ProjectClaudeAccountChip
} from './claude-account/ClaudeAccountChip'
import {
  CodexAccountChip as ChatCodexAccountChip,
  ProjectCodexAccountChip
} from './codex-account/CodexAccountChip'
import {
  CommandCodeAccountChip as ChatCommandCodeAccountChip,
  ProjectCommandCodeAccountChip
} from './commandcode-account/CommandCodeAccountChip'

export interface UnifiedAccountChipProps {
  /** Chat surface: the session whose live agent (or armed switch target) picks the provider. */
  sessionId?: string
  /** Chat project override or launcher project; empty falls back to the default account scope. */
  projectId?: string | null
  /** Launcher: the selected agent config id (ignored for a chat). */
  configId?: string | null
}

type ChipContext = { kind: 'chat'; sessionId: string } | { kind: 'project'; projectId: string }

type ChipComponent = ComponentType<{ context: ChipContext }>

function ClaudeChip({ context }: { context: ChipContext }): React.JSX.Element | null {
  return context.kind === 'chat' ? (
    <ChatClaudeAccountChip sessionId={context.sessionId} />
  ) : (
    <ProjectClaudeAccountChip projectId={context.projectId} />
  )
}

function CodexChip({ context }: { context: ChipContext }): React.JSX.Element | null {
  return context.kind === 'chat' ? (
    <ChatCodexAccountChip sessionId={context.sessionId} />
  ) : (
    <ProjectCodexAccountChip projectId={context.projectId} />
  )
}

function AntigravityChip({ context }: { context: ChipContext }): React.JSX.Element | null {
  return context.kind === 'chat' ? (
    <ChatAntigravityAccountChip sessionId={context.sessionId} />
  ) : (
    <ProjectAntigravityAccountChip projectId={context.projectId} />
  )
}

function CommandCodeChip({ context }: { context: ChipContext }): React.JSX.Element | null {
  return context.kind === 'chat' ? (
    <ChatCommandCodeAccountChip sessionId={context.sessionId} />
  ) : (
    <ProjectCommandCodeAccountChip projectId={context.projectId} />
  )
}

const CHIPS: Record<ProviderAgentKind, ChipComponent> = {
  claude: ClaudeChip,
  codex: CodexChip,
  antigravity: AntigravityChip,
  commandcode: CommandCodeChip
}

/** Resolve a provider from its config id, falling back to a saved config's template. */
export function accountProviderForConfigId(
  configId: string | null | undefined,
  agentConfigs: readonly StoredAgentConfig[] | undefined
): ProviderAgentKind | null {
  const direct = providerForAgentConfigId(configId)
  if (direct) return direct
  if (!configId) return null
  const config = agentConfigs?.find((item) => item.id === configId)
  if (!config) return null
  return providerForAgentConfigId(config.templateId) ?? providerForAgentConfigId(config.configId)
}

function accountProjectId(projectId: string | null | undefined): string {
  const trimmed = projectId?.trim() ?? ''
  return trimmed.length > 0 ? trimmed : UNASSIGNED_PROJECT_ID
}

/**
 * The composer's one account/quota chip. It picks the provider from the agent
 * the composer is on — following an armed switch immediately — and renders
 * that provider's chip, or nothing for an agent with no account system.
 */
export function UnifiedAccountChip({
  sessionId,
  projectId,
  configId
}: UnifiedAccountChipProps): React.JSX.Element | null {
  const agentConfigs = useAcpStore((s) => s.agentConfigs)
  const storeProjectId = useAcpStore((s) =>
    sessionId ? (s.sessions?.[sessionId]?.projectId ?? '') : ''
  )
  const armedConfigId = useAcpStore((s) =>
    sessionId ? (s.sessions?.[sessionId]?.switching?.toConfigId ?? null) : null
  )
  const selectedConfigId = useAcpStore((s) => s.selectedAgentConfigId ?? null)
  const currentConfigId = useCurrentAgentConfigId(sessionId ?? '')
  const effectiveConfigId = sessionId
    ? (armedConfigId ?? currentConfigId)
    : (configId ?? selectedConfigId)
  const provider = accountProviderForConfigId(effectiveConfigId, agentConfigs)
  if (!provider) return null
  const Chip = CHIPS[provider]
  // An armed switch is about to start (or continue) a chat on the target, so
  // the chip shows the project/default account the target will run with — not
  // the old chat's own account.
  const useProjectScope = !sessionId || Boolean(armedConfigId)
  const context: ChipContext = useProjectScope
    ? { kind: 'project', projectId: accountProjectId(projectId ?? storeProjectId) }
    : { kind: 'chat', sessionId: sessionId as string }
  return <Chip context={context} />
}
