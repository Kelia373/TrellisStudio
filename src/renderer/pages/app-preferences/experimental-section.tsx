import { useEffect, useState } from 'react'
import { describeComuFailure } from '@/components/settings/ComuPolicySettings'
import { rowId } from '@/components/settings/row-id'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { SettingsRow } from '@/components/settings/SettingsRow'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { useComuPolicy } from '@/hooks/use-comu-policy'
import { isTauriContext } from '@/lib/tauri-runtime'
import { ExperimentalGroup } from './experimental-group'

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

/**
 * Whether the Experimental preferences page has at least one visible control
 * in the current runtime. When false, the sidebar hides Experimental so users
 * never land on an empty dead page.
 */
export function useHasExperimentalSettings(): boolean {
  const isDesktop = isTauriContext()
  // The desktop Experimental page always hosts the Turbo Comu switch now, so
  // it must stay reachable even when the nightly Rune handoff is unavailable.
  const webRune = useServerHasRuneClient()
  return isDesktop ? true : webRune
}

/** Row id for the experimental Turbo Comu switch (also a settings search anchor). */
export const TURBO_COMU_ANCHOR = rowId('turbo-comu')

/**
 * Experimental Turbo Comu switch. Reads and writes the app-wide Computer Use
 * policy so toggling persists immediately and applies to the next desktop call.
 */
function TurboComputerUseRow(): React.JSX.Element {
  const { state, turboMode, setTurboMode } = useComuPolicy()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const ready = state.status === 'ready'
  const locked = ready && state.policy.readOnly
  const feedback = error ?? (state.status === 'error' ? describeComuFailure(state.failure) : null)

  const toggle = (enabled: boolean): void => {
    if (!ready || locked || busy) return
    setBusy(true)
    setError(null)
    void setTurboMode(enabled)
      .then((failure) => {
        if (failure) setError(describeComuFailure(failure))
      })
      .finally(() => setBusy(false))
  }

  return (
    <>
      <SettingsSwitchRow
        id="turbo-comu"
        label="Turbo Computer Use"
        description="Attaches a compact UIA tree as an auto-receipt after each desktop action, keeps screenshots for visual clarity, and batches steps with robust wait handling for faster desktop control. Turn off to restore the default mode."
        checked={ready ? turboMode : false}
        disabled={!ready || locked || busy}
        onToggle={toggle}
      />
      {feedback && (
        <SettingsNotice tone="danger" role="alert" className="m-3">
          {feedback}
        </SettingsNotice>
      )}
    </>
  )
}

function navigateTo(url: string): void {
  window.location.assign(url)
}

interface ExperimentalSectionProps {
  /** Test seam: replaces the page navigation. */
  navigate?: (url: string) => void
}

/** Settings -> Experimental: unified home for early clients/features on this device. */
export function ExperimentalSection({
  navigate = navigateTo
}: ExperimentalSectionProps): React.JSX.Element {
  const isDesktop = isTauriContext()
  const runeClient = useServerHasRuneClient()
  return (
    <SettingsSection id="experimental">
      {isDesktop ? (
        <ExperimentalGroup>
          <TurboComputerUseRow />
        </ExperimentalGroup>
      ) : runeClient ? (
        <SettingsGroup
          title="Clients"
          description="Applies to this device only. Other devices keep their own choice."
        >
          <SettingsCard>
            <TryRuneRow navigate={navigate} />
          </SettingsCard>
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
