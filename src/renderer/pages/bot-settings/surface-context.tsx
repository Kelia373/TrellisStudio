/**
 * Visual surface mode for Bot Settings sections:
 * - `'card'` (default): full-window `BotSettingsModal` keeps raised `SettingsCard`
 *   containers aligned with Project Settings and App Preferences.
 * - `'flat'`: narrow right-side `BotSettingsPanel` strips outer card boxes and
 *   uses hairline-separated sections directly on the panel canvas so inputs and
 *   editors never suffer from three-layer box-in-box nesting.
 */

import { createContext, useContext } from 'react'
import { SettingsCard } from '@/components/settings/SettingsGroup'
import { cn } from '@/lib/utils'

export type BotSettingsSurface = 'card' | 'flat'

const BotSettingsSurfaceContext = createContext<BotSettingsSurface>('card')

export function BotSettingsSurfaceProvider({
  surface,
  children
}: {
  surface: BotSettingsSurface
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <BotSettingsSurfaceContext.Provider value={surface}>
      {children}
    </BotSettingsSurfaceContext.Provider>
  )
}

export function useBotSettingsSurface(): BotSettingsSurface {
  return useContext(BotSettingsSurfaceContext)
}

/**
 * Container for rows/controls inside a Bot Settings group:
 * - `'card'` renders the standard raised `SettingsCard`.
 * - `'flat'` renders a borderless, shadowless hairline-divided list directly
 *   on the side-panel canvas (no nested card chrome).
 */
export function BotSettingsSurfaceBox({
  className,
  flatClassName,
  children
}: {
  className?: string
  flatClassName?: string
  children: React.ReactNode
}): React.JSX.Element {
  const surface = useBotSettingsSurface()
  if (surface === 'flat') {
    return (
      <div
        className={cn('@container flex flex-col divide-y-[0.5px] divide-border/70', flatClassName)}
      >
        {children}
      </div>
    )
  }
  return <SettingsCard className={className}>{children}</SettingsCard>
}
