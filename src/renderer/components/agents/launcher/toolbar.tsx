import { useReducedMotion } from 'framer-motion'
import { ModeChip } from '@/components/chat/AgentHeader'
import {
  AgentModelSelector,
  type PhoneSelectorControls
} from '@/components/chat/agent-model-selector/AgentModelSelector'
import type { SelectorSource } from '@/components/chat/agent-model-selector/selector-source'
import type { ComposerToolbarMode } from '@/components/chat/chat-layout'
import { ComposerAddMenu } from '@/components/chat/composer/ComposerAddMenu'
import {
  type ComposerAddHandle,
  ComposerAddSheet
} from '@/components/chat/composer/ComposerAddSheet'
import { ComposerSendButton } from '@/components/chat/composer/ComposerSendButton'
import type { ComposerConnectorsProps } from '@/components/chat/composer/connectors-menu-model'
import { useTermulTools } from '@/components/chat/composer/use-termul-tools'
import { UnifiedAccountChip } from '@/components/chat/UnifiedAccountChip'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { SessionConfigOption } from '@/lib/acp-api'
import { CLAUDE_AGENT_CONFIG_ID } from '@/lib/agents/registry-config-id'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { cn } from '@/lib/utils'
import type { AcpSession } from '@/stores/acp-store'
import type { OptionValues } from '@/stores/acp-store/composer-options'

/** The launcher has no turn to stop: its send button never shows Stop. */
const noop = (): void => {}

/**
 * The composer card's bottom row (Composer V2): the + menu, the mode chip and
 * the account chip on the left; the agent/model selector (agent, model,
 * effort, Fast, agent options) and the launch button on the right. The
 * connectors are in the tray's foot row. On the phone shell it is the chat
 * composer's row: the + sheet (attachments, mentions, commands, connectors),
 * the model pill, the account chip, and launch. The Select model sheet holds
 * the mode and the Claude account.
 */
export function LauncherToolbar({
  addHandle,
  isMobileShell,
  connectors,
  activeConfigId,
  activeProjectId,
  selectedEntry,
  selectedConfig,
  installingConfigId,
  savingManualPath,
  selectorSource,
  modelOption,
  modelSource,
  optionsInteractive,
  handleSetModel,
  thoughtLevel,
  modelConfig,
  handleSetConfig,
  fastMode,
  nonFastGenericOptions,
  modePreviewSession,
  handleSetMode,
  canLaunch,
  launch,
  onSelectorCloseAutoFocus,
  toolbarMode
}: {
  /** The + sheet's and + menu's handle into the launcher's attachments and editor. */
  addHandle: ComposerAddHandle
  isMobileShell: boolean
  connectors: ComposerConnectorsProps
  toolbarMode: ComposerToolbarMode
  activeConfigId: string
  activeProjectId: string
  selectedEntry: SupportedAcpAgentEntry | null
  selectedConfig: StoredAgentConfig | null
  installingConfigId: string | null
  savingManualPath: boolean
  selectorSource: SelectorSource
  modelOption: SessionConfigOption | null
  modelSource: 'config' | 'models' | null
  optionsInteractive: boolean
  handleSetModel: (valueId: string, values?: OptionValues) => Promise<void>
  thoughtLevel: SessionConfigOption | null
  modelConfig: SessionConfigOption[]
  handleSetConfig: (configId: string, valueId: string | boolean) => Promise<void>
  fastMode: SessionConfigOption | null
  nonFastGenericOptions: SessionConfigOption[]
  modePreviewSession: AcpSession | null
  handleSetMode: (modeId: string) => Promise<void>
  canLaunch: boolean
  launch: () => Promise<void>
  /**
   * Deferred composer focus after an in-popover agent pick (see
   * AgentLauncher.handleSelectorCloseAutoFocus): fires when the selector
   * finishes closing, after Radix's own close-focus pass.
   */
  onSelectorCloseAutoFocus?: (event: Event) => void
}): React.JSX.Element {
  const reduced = useReducedMotion() ?? false
  const termulTools = useTermulTools(activeProjectId || null)
  const claudeProjectId =
    selectedEntry?.configId === CLAUDE_AGENT_CONFIG_ID && activeProjectId ? activeProjectId : null
  const accountChip = (
    <UnifiedAccountChip
      projectId={activeProjectId}
      configId={selectedConfig?.id ?? selectedEntry?.configId ?? activeConfigId ?? null}
    />
  )
  // One control for agent, model, effort, Fast, and agent options: the same
  // selector as a chat, with the launcher's draft as its source.
  const selector = (phone?: PhoneSelectorControls) => (
    <AgentModelSelector
      draft={{
        source: selectorSource,
        agentName: selectedConfig?.name ?? selectedEntry?.agent.name ?? null
      }}
      disabled={Boolean(installingConfigId) || savingManualPath}
      busy={false}
      modelOption={modelOption}
      modelSource={modelSource}
      thoughtLevel={optionsInteractive ? thoughtLevel : null}
      fastMode={optionsInteractive ? fastMode : null}
      agentTemplateId={selectedConfig?.templateId ?? selectedEntry?.agent.id ?? null}
      agentIcon={selectedConfig?.icon ?? null}
      genericOptions={optionsInteractive ? [...modelConfig, ...nonFastGenericOptions] : []}
      onSetConfig={handleSetConfig}
      onSetModel={handleSetModel}
      onCloseAutoFocus={onSelectorCloseAutoFocus}
      phone={phone}
    />
  )
  // The chat composer's send button: 32px on every surface (Paper "2.2 New chat").
  const launchButton = (
    <ComposerSendButton
      showStop={false}
      canSend={canLaunch}
      busy={false}
      reduced={reduced}
      onCancel={noop}
      onSubmit={launch}
      sendLabel="Start agent chat"
      size={isMobileShell ? 'phone' : 'default'}
    />
  )

  if (isMobileShell) {
    return (
      // Composer V2 phone (Paper "2.6b"): 4px left, 6px right, 6px bottom.
      <div
        className="flex items-center justify-between pb-1.5 pl-1 pr-1.5"
        data-composer-toolbar={toolbarMode}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1" data-composer-toolbar-row="mobile">
          <ComposerAddSheet
            handle={addHandle}
            disabled={!addHandle.canPick}
            termulTools={termulTools}
            connectorsHost="launcher"
            connectors={connectors}
          />
          {selector({
            modes: optionsInteractive ? (modePreviewSession?.modes ?? null) : null,
            hostPermissionTier: optionsInteractive
              ? modePreviewSession?.hostPermissionTier
              : undefined,
            hostFullAccess: optionsInteractive ? modePreviewSession?.hostFullAccess : undefined,
            onSetMode: handleSetMode,
            compact: null,
            claudeProjectId
          })}
          {accountChip}
          <div className="flex-1" />
          {launchButton}
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex items-center justify-between gap-3 px-2 pb-2"
      data-composer-toolbar={toolbarMode}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <ComposerAddMenu
          handle={addHandle}
          disabled={!addHandle.canPick}
          termulTools={termulTools}
        />
        {/* Composer V2: the mode chip sits right of `+`. */}
        {modePreviewSession && (
          <ModeChip
            session={modePreviewSession}
            disabled={!optionsInteractive}
            onSelect={handleSetMode}
          />
        )}
        {accountChip}
      </div>
      <div
        className={cn(
          'flex min-w-0 items-center justify-end gap-2.5',
          toolbarMode === 'narrow' && 'flex-1'
        )}
      >
        {(() => {
          // The chat composer's #859 pattern: a narrow toolbar scrolls its
          // chip rows horizontally instead of wrapping into stacked lines.
          // The launch button stays a fixed sibling so it never scrolls away.
          const chips = <>{selector()}</>
          return toolbarMode === 'narrow' ? (
            <div
              className="flex min-w-0 max-w-full items-center justify-end gap-2 overflow-x-auto scrollbar-hide"
              data-composer-toolbar-row="1"
            >
              {chips}
            </div>
          ) : (
            <div
              className="flex min-w-0 flex-wrap items-center justify-end gap-2.5"
              data-composer-toolbar-row="single"
            >
              {chips}
            </div>
          )
        })()}
        {launchButton}
      </div>
    </div>
  )
}
