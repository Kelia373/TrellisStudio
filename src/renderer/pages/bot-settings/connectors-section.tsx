import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'

export function BotConnectorsSection(): React.JSX.Element {
  return (
    <SettingsSection id="connectors">
      <SettingsGroup
        title="Connectors"
        description="External chat and issue-tracker bridges for this bot."
      >
        <SettingsCard>
          <div className="flex flex-col gap-1.5 px-4 py-3.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-foreground">Connectors</span>
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                Not connected
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              A registry of connectors is coming. Until then nothing can be connected here, and a
              bot reaches other services only through the MCP servers under Tools.
            </p>
          </div>
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
