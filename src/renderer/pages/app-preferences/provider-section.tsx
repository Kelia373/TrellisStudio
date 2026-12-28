import { Info } from '@/components/icons'
import { AntigravityProviderSettings } from '@/components/settings/provider/AntigravityProviderSettings'
import { CodexProviderSettings } from '@/components/settings/provider/CodexProviderSettings'
import { CommandCodeProviderSettings } from '@/components/settings/provider/CommandCodeProviderSettings'
import { OpenCodeProviderSettings } from '@/components/settings/provider/OpenCodeProviderSettings'
import { ProviderSettings } from '@/components/settings/provider/ProviderSettings'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow, settingsDescriptionId } from '@/components/settings/SettingsRow'
import { SettingsSelect } from '@/components/settings/SettingsSelect'
import { useUpdateAppSetting } from '@/hooks/use-app-settings'
import { useServerAdmitsRemoteWrites } from '@/hooks/use-server-admits-remote-writes'
import { useAppLanguage, useQuotaProbeInterval } from '@/stores/app-settings-store'
import { QUOTA_PROBE_INTERVAL_OPTIONS, type QuotaProbeInterval } from '@/types/settings'

function QuotaProbeIntervalRow(): React.JSX.Element {
  const language = useAppLanguage()
  const interval = useQuotaProbeInterval()
  const updateSetting = useUpdateAppSetting()
  const zh = language === 'zh-CN'
  return (
    <SettingsGroup
      title={zh ? '额度探测' : 'Quota probing'}
      description={
        zh
          ? '统一探测所有已激活的 OAuth 与 API 账号额度，并在首页与账号页共享同一份缓存。'
          : 'Probe every activated OAuth and API account on one shared cadence; the home popover and Accounts page share the same cache.'
      }
    >
      <SettingsCard>
        <SettingsRow
          id="quota-probe-interval"
          htmlFor="quota-probe-interval"
          label={zh ? '额度探测频率' : 'Quota probe frequency'}
          description={
            zh
              ? '启动后先执行一次同步探测，之后按此频率刷新。选择“手动”时仅手动刷新。'
              : 'Runs one initial probe at startup, then refreshes at this cadence. Manual disables scheduled probes.'
          }
        >
          <SettingsSelect
            id="quota-probe-interval"
            aria-label={zh ? '额度探测频率' : 'Quota probe frequency'}
            aria-describedby={settingsDescriptionId('quota-probe-interval')}
            value={interval}
            options={QUOTA_PROBE_INTERVAL_OPTIONS.map((option) => ({
              value: option.value,
              label: zh ? option.labelZh : option.label
            }))}
            onValueChange={(next) =>
              void updateSetting('quotaProbeInterval', next as QuotaProbeInterval)
            }
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsGroup>
  )
}

/**
 * Settings → Accounts: unified OAuth (Claude Code, Codex, Antigravity,
 * Command Code) and API account groups sharing one visual grammar, followed
 * by a single footnote pointing to per-project account selection.
 */
export function ProviderSection(): React.JSX.Element {
  const canManage = useServerAdmitsRemoteWrites()
  return (
    <SettingsSection id="provider">
      <QuotaProbeIntervalRow />
      <ProviderSettings />
      <CodexProviderSettings />
      <AntigravityProviderSettings />
      <CommandCodeProviderSettings />
      <OpenCodeProviderSettings />
      {canManage && (
        <div className="pt-1 text-xs leading-relaxed text-muted-foreground @[52rem]/settings:pl-[272px]">
          <p className="flex items-center gap-2 rounded-lg bg-muted/40 px-3 py-2 ring-1 ring-inset ring-border/70">
            <Info size={13} aria-hidden="true" className="shrink-0 text-muted-foreground/80" />
            <span>Choose an account per project in Project settings → Accounts.</span>
          </p>
        </div>
      )}
    </SettingsSection>
  )
}
