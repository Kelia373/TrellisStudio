import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AcpAgentsSettings } from '@/components/settings/AcpAgentsSettings'
import { rowId } from '@/components/settings/row-id'
import { SettingsDisclosure } from '@/components/settings/SettingsDisclosure'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { SettingsRow, settingsDescriptionId } from '@/components/settings/SettingsRow'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { SettingsStepper } from '@/components/settings/SettingsStepper'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { applyGroupMaxHopsSetting, useUpdateAppSetting } from '@/hooks/use-app-settings'
import type { AgentIdleWindowStatus } from '@/lib/acp-api'
import { acpApi } from '@/lib/api'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useGroupMaxHops, useSuggestAutomations } from '@/stores/app-settings-store'
import {
  ACP_SESSION_NEW_TIMEOUT_OPTIONS,
  ACP_SESSION_REOPEN_TIMEOUT_OPTIONS,
  ACP_TURN_IDLE_TIMEOUT_OPTIONS,
  ACP_TURN_TIMEOUT_OPTIONS,
  AGENT_IDLE_WINDOW_OPTIONS,
  DEFAULT_AGENT_IDLE_WINDOW_SECS,
  formatAgentIdleWindow
} from '@/types/settings'

interface AiAgentsSectionProps {
  acpTurnTimeoutSecs: number | null
  acpTurnIdleTimeoutSecs: number | null
  acpSessionNewTimeoutSecs: number | null
  acpSessionReopenTimeoutSecs: number | null
  agentIdleWindowSecs: number | null
  handleAcpTurnTimeoutChange: (value: number | null) => void
  handleAcpTurnIdleTimeoutChange: (value: number | null) => void
  handleAcpSessionNewTimeoutChange: (value: number | null) => void
  handleAcpSessionReopenTimeoutChange: (value: number | null) => void
  handleAgentIdleWindowChange: (value: number | null) => void
}

interface TimeoutChoice {
  value: number | null
  label: string
}

function formatLimit(secs: number | null, fallback: string): string {
  if (secs === null) return fallback
  return formatAgentIdleWindow(secs)
}

const toOptions = (options: TimeoutChoice[]) =>
  options.map((option) => ({
    value: option.value === null ? 'none' : String(option.value),
    label: option.label
  }))

function TimeoutRow({
  id,
  label,
  value,
  options,
  help,
  onChange
}: {
  id: string
  label: string
  value: number | null
  options: TimeoutChoice[]
  help: string
  onChange: (value: number | null) => void
}): React.JSX.Element {
  const t = useT()
  return (
    <SettingsRow id={rowId(id)} htmlFor={id} label={t(label)} description={t(help)}>
      <SettingsSelect
        id={id}
        aria-describedby={settingsDescriptionId(id)}
        options={toOptions(options).map((option) => ({ ...option, label: t(option.label) }))}
        value={value === null ? 'none' : String(value)}
        onValueChange={(next) => onChange(next === 'none' ? null : Number.parseInt(next, 10))}
      />
    </SettingsRow>
  )
}

export function AiAgentsSection({
  acpTurnTimeoutSecs,
  acpTurnIdleTimeoutSecs,
  acpSessionNewTimeoutSecs,
  acpSessionReopenTimeoutSecs,
  agentIdleWindowSecs,
  handleAcpTurnTimeoutChange,
  handleAcpTurnIdleTimeoutChange,
  handleAcpSessionNewTimeoutChange,
  handleAcpSessionReopenTimeoutChange,
  handleAgentIdleWindowChange
}: AiAgentsSectionProps): React.JSX.Element {
  const t = useT()
  const isDesktop = isTauriContext()
  const [liveWindow, setLiveWindow] = useState<AgentIdleWindowStatus | null>(null)
  const [liveWindowFailed, setLiveWindowFailed] = useState(false)

  useEffect(() => {
    // `agentIdleWindowSecs` is the refetch key. The host answer can differ
    // from the saved value when TERMUL_AGENT_IDLE_REAP_SECS is set.
    let cancelled = false
    void agentIdleWindowSecs
    void acpApi
      .getAgentIdleWindow()
      .then((status) => {
        if (cancelled) return
        setLiveWindow(status)
        setLiveWindowFailed(false)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLiveWindow(null)
        setLiveWindowFailed(true)
        void logFrontendError({
          level: 'warn',
          source: 'AiAgentsSection.idleWindow',
          message: `Failed to read the agent idle window: ${error instanceof Error ? error.message : String(error)}`
        })
      })
    return () => {
      cancelled = true
    }
  }, [agentIdleWindowSecs])

  const envLocksWindow = liveWindow?.source === 'env'
  const operatorLocksWindow = liveWindow?.source === 'operator'

  const idleOptions = (() => {
    const options = AGENT_IDLE_WINDOW_OPTIONS.map((option) => ({ ...option }))
    if (
      agentIdleWindowSecs !== null &&
      !options.some((option) => option.value === agentIdleWindowSecs)
    ) {
      options.push({
        value: agentIdleWindowSecs,
        label: formatAgentIdleWindow(agentIdleWindowSecs)
      })
    }
    return options
  })()

  const timeLimitsSummary = isDesktop
    ? `Quiet answer ${formatLimit(acpTurnIdleTimeoutSecs, 'no limit')} · longest answer ${formatLimit(acpTurnTimeoutSecs, 'no limit')} · new chat ${formatLimit(acpSessionNewTimeoutSecs, '1 minute')} · saved chat ${formatLimit(acpSessionReopenTimeoutSecs, '1 minute')}`
    : 'Set on the server.'

  const activeSecs = liveWindow?.activeSecs ?? liveWindow?.secs ?? DEFAULT_AGENT_IDLE_WINDOW_SECS
  const backgroundSecs = liveWindow?.backgroundSecs ?? liveWindow?.appBackgroundSecs
  const warmSecs = liveWindow?.warmSecs

  return (
    <SettingsSection id="ai-agents">
      <AcpAgentsSettings />
      <SettingsGroup title="Chats" description="Idle cleanup and automation suggestions.">
        <SettingsCard>
          <TimeoutRow
            id="agent-idle-window"
            label="Close idle chats after"
            value={
              agentIdleWindowSecs === DEFAULT_AGENT_IDLE_WINDOW_SECS ? null : agentIdleWindowSecs
            }
            options={idleOptions}
            onChange={handleAgentIdleWindowChange}
            help="How long the focused chat stays open while the app is visible and you are active. Background or minimized chats close after 3 minutes; pre-warmed chats after 1 minute. Running answers and waiting questions keep a chat open."
          />
          <SuggestAutomationsRow />
          <GroupMaxHopsRow />
        </SettingsCard>
        {liveWindow ? (
          <SettingsNotice>
            <span>{t('Effective idle policy')}: </span>
            <span>{t('Focused and active')} </span>
            <span>{t(formatAgentIdleWindow(activeSecs))}</span>
            {backgroundSecs != null ? (
              <>
                <span> · {t('Background or minimized')} </span>
                <span>
                  {t(
                    formatAgentIdleWindow(
                      Math.min(backgroundSecs, liveWindow.appBackgroundSecs ?? backgroundSecs)
                    )
                  )}
                </span>
              </>
            ) : null}
            {warmSecs != null ? (
              <>
                <span> · {t('Pre-warmed')} </span>
                <span>{t(formatAgentIdleWindow(warmSecs))}</span>
              </>
            ) : null}
            {liveWindow.maxPrewarmAgents != null ? (
              <>
                <span> · {t('Max pre-warm')} </span>
                <span>{liveWindow.maxPrewarmAgents}</span>
              </>
            ) : null}
            {liveWindow.maxIdleAgents != null ? (
              <>
                <span> · {t('Max idle')} </span>
                <span>{liveWindow.maxIdleAgents}</span>
              </>
            ) : null}
          </SettingsNotice>
        ) : null}
        {(envLocksWindow || operatorLocksWindow) && liveWindow ? (
          <SettingsNotice>
            <span>
              {envLocksWindow
                ? t('Server environment sets the idle window.')
                : t('Server setup sets the idle window.')}{' '}
            </span>
            <span>{t('Effective')} </span>
            <span>{t(formatAgentIdleWindow(liveWindow.secs))}. </span>
            <span>{t('This menu is saved but does not override it.')}</span>
          </SettingsNotice>
        ) : null}
        {liveWindowFailed ? (
          <SettingsNotice>
            {t('Could not read the current time. Your choice is still saved.')}
          </SettingsNotice>
        ) : null}
      </SettingsGroup>
      <SettingsDisclosure
        title="Advanced: time limits"
        description="Response and startup timeouts for agent chats."
        summary={timeLimitsSummary}
      >
        {isDesktop ? (
          <>
            <TimeoutRow
              id="acp-turn-idle-timeout"
              label="If an answer goes quiet"
              value={acpTurnIdleTimeoutSecs}
              options={ACP_TURN_IDLE_TIMEOUT_OPTIONS}
              onChange={handleAcpTurnIdleTimeoutChange}
              help="Cancel the answer after this long with no update."
            />
            <TimeoutRow
              id="acp-turn-timeout"
              label="Longest one answer"
              value={acpTurnTimeoutSecs}
              options={ACP_TURN_TIMEOUT_OPTIONS}
              onChange={handleAcpTurnTimeoutChange}
              help="Stop an answer that is still writing."
            />
            <TimeoutRow
              id="acp-session-new-timeout"
              label="Start a new chat"
              value={acpSessionNewTimeoutSecs === 60 ? null : acpSessionNewTimeoutSecs}
              options={ACP_SESSION_NEW_TIMEOUT_OPTIONS}
              onChange={handleAcpSessionNewTimeoutChange}
              help="How long to wait for the agent to start."
            />
            <TimeoutRow
              id="acp-session-reopen-timeout"
              label="Open a saved chat"
              value={acpSessionReopenTimeoutSecs === 60 ? null : acpSessionReopenTimeoutSecs}
              options={ACP_SESSION_REOPEN_TIMEOUT_OPTIONS}
              onChange={handleAcpSessionReopenTimeoutChange}
              help="How long to wait. A long chat can need more time."
            />
          </>
        ) : (
          <>
            <SettingsRow
              label="While an answer is running"
              description={`Goes quiet: ${formatLimit(acpTurnIdleTimeoutSecs, 'No limit')} · Still writing: ${formatLimit(acpTurnTimeoutSecs, 'No limit')}`}
            />
            <SettingsRow
              label="Starting a chat"
              description={`New chat: ${formatLimit(acpSessionNewTimeoutSecs, '1 minute')} · Saved chat: ${formatLimit(acpSessionReopenTimeoutSecs, '1 minute')}`}
            />
          </>
        )}
      </SettingsDisclosure>
    </SettingsSection>
  )
}

function SuggestAutomationsRow(): React.JSX.Element {
  const enabled = useSuggestAutomations()
  const updateSetting = useUpdateAppSetting()
  return (
    <SettingsSwitchRow
      id="suggest-automations"
      label="Suggest automations from repeated chats"
      description="Offer to schedule something you ask on several days."
      checked={enabled}
      onToggle={(on) => void updateSetting('suggestAutomations', on)}
    />
  )
}

function GroupMaxHopsRow(): React.JSX.Element {
  const limit = useGroupMaxHops()
  const [error, setError] = useState<string | null>(null)
  const handleChange = async (next: number): Promise<void> => {
    if (!Number.isInteger(next) || next < 1) return
    setError(null)
    const result = await applyGroupMaxHopsSetting(next)
    if (!result.success) {
      const message = result.error || 'Could not save the group chat limit.'
      setError(message)
      toast.error('Could not save group chat limit', { description: message })
      void logFrontendError({
        level: 'warn',
        source: 'AiAgentsSection.groupMaxHops',
        message
      })
    }
  }
  return (
    <>
      <SettingsRow
        id={rowId('group-max-hops')}
        label="Group chat bot reply limit"
        describes="group-max-hops"
        description="Pause a group and ask you after this many consecutive bot replies. Applies to group chats only; peer mail keeps its own thread limit."
      >
        <SettingsStepper
          role="group"
          aria-label="Group chat bot reply limit"
          aria-describedby={settingsDescriptionId('group-max-hops')}
          value={limit}
          min={1}
          max={1000}
          onValueChange={(next) => void handleChange(next)}
          format={(next) => `${next}`}
          decrementLabel="Decrease group chat limit"
          incrementLabel="Increase group chat limit"
        />
      </SettingsRow>
      {error ? (
        <SettingsNotice tone="danger" role="alert">
          {error}
        </SettingsNotice>
      ) : null}
    </>
  )
}
