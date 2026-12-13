import { useEffect, useState } from 'react'
import { rowId } from '@/components/settings/row-id'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow, settingsDescriptionId } from '@/components/settings/SettingsRow'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useUpdateAppSetting } from '@/hooks/use-app-settings'
import { isTauriContext } from '@/lib/tauri-runtime'
import { useAppSettingsStore } from '@/stores/app-settings-store'
import { ApiProvidersSection } from './api-providers-section'
import { BotsSection } from './bots-section'

/** The address that moves this device to the Rune web client. */
export const TRY_RUNE_URL = '/?ui=rune'

/**
 * Whether this server serves the Rune web client, from `/health`'s
 * `runeClient`. `false` on desktop, before the answer, and when the probe
 * fails. The choice itself is a per-device cookie the server sets on
 * `/?ui=rune`, so nothing here touches synced settings.
 */
export function useServerHasRuneClient(): boolean {
  const [runeClient, setRuneClient] = useState(false)
  useEffect(() => {
    if (isTauriContext()) return
    let alive = true
    void fetch(`${window.location.origin}/health`, { method: 'GET' })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { runeClient?: unknown } | null) => {
        if (alive) setRuneClient(body?.runeClient === true)
      })
      .catch(() => {
        // No probe answer: keep the row hidden.
      })
    return () => {
      alive = false
    }
  }, [])
  return runeClient
}

function navigateTo(url: string): void {
  window.location.assign(url)
}

interface ExperimentalSectionProps {
  /** Test seam: replaces the page navigation. */
  navigate?: (url: string) => void
}

/** Settings → Experimental: early clients and features to try on this device. */
export function ExperimentalSection({
  navigate = navigateTo
}: ExperimentalSectionProps): React.JSX.Element {
  const runeClient = useServerHasRuneClient()
  const apiViaOpenCode = useAppSettingsStore((state) => state.settings.experimentalApiViaOpenCode)
  const experimentalBot = useAppSettingsStore((state) => state.settings.experimentalBot)
  const updateSetting = useUpdateAppSetting()
  const rows: React.ReactNode[] = []
  if (runeClient) rows.push(<TryRuneRow key="try-rune" navigate={navigate} />)
  return (
    <SettingsSection id="experimental">
      <SettingsGroup
        title="Features"
        description="Off by default. Turning one on adds its entry points; turning it off hides them and leaves the rest of the app as it was."
      >
        <SettingsCard>
          <SettingsRow
            id={rowId('experimental-api-via-opencode')}
            describes="experimental-api-via-opencode"
            label="Model API providers through OpenCode"
            description="Configure OpenAI-compatible or Anthropic providers as API keys and let OpenCode 2.x run the model channel. Needs OpenCode 2.0 or newer."
            layout="inline"
          >
            <Switch
              id="experimental-api-via-opencode"
              aria-describedby={settingsDescriptionId('experimental-api-via-opencode')}
              checked={apiViaOpenCode}
              onCheckedChange={(next) => updateSetting('experimentalApiViaOpenCode', next)}
            />
          </SettingsRow>
          <SettingsRow
            id={rowId('experimental-bot')}
            describes="experimental-bot"
            label="Bot"
            description="The bot surface, in preview. Nothing else in the app changes while it is off."
            layout="inline"
          >
            <Switch
              id="experimental-bot"
              aria-describedby={settingsDescriptionId('experimental-bot')}
              checked={experimentalBot}
              onCheckedChange={(next) => updateSetting('experimentalBot', next)}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>
      {apiViaOpenCode ? <ApiProvidersSection /> : null}
      {experimentalBot ? <BotsSection /> : null}
      {rows.length > 0 ? (
        <SettingsGroup
          title="Clients"
          description="Applies to this device only. Other devices keep their own choice."
        >
          <SettingsCard>{rows}</SettingsCard>
        </SettingsGroup>
      ) : null}
    </SettingsSection>
  )
}

function TryRuneRow({ navigate }: { navigate: (url: string) => void }): React.JSX.Element {
  return (
    <SettingsRow
      id={rowId('try-rune')}
      label="Try the Rune client"
      description="Open the new Rune client on this device. Settings, About has the way back."
      layout="inline"
    >
      <Button asChild size="xs" variant="secondary">
        <a
          href={TRY_RUNE_URL}
          aria-label="Try the Rune client"
          onClick={(event) => {
            // A modified or middle click keeps the browser's own link behaviour.
            if (
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            ) {
              return
            }
            event.preventDefault()
            navigate(TRY_RUNE_URL)
          }}
        >
          Try
        </a>
      </Button>
    </SettingsRow>
  )
}
