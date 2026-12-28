import { Globe, Monitor } from '@/components/icons'
import { BrowserAppPolicy } from '@/components/settings/BrowserPolicySettings'
import { ComuAppPolicy } from '@/components/settings/ComuPolicySettings'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { useT } from '@/lib/i18n'

/**
 * Unified agent controls & permissions page: browser automation policies
 * followed by native desktop Computer Use policies, keeping every search
 * anchor mounted and directly reachable without hidden tab barriers.
 */
export function ControlsSection(): React.JSX.Element {
  const t = useT()
  return (
    <SettingsSection id="controls">
      <div className="flex flex-col gap-8 @[52rem]/settings:gap-6">
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-secondary-foreground">
            <Globe size={14} aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">{t('Browser')}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                'Which sites agents may browse without asking, and whether they keep logins between chats.'
              )}
            </p>
          </div>
        </div>
        <BrowserAppPolicy />
      </div>

      <div className="flex flex-col gap-8 border-t-[0.5px] border-border pt-8 @[52rem]/settings:gap-6 @[52rem]/settings:pt-6">
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-secondary-foreground">
            <Monitor size={14} aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">{t('Computer Use')}</h3>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(
                'Which desktop apps agents may operate on this machine, virtual cursor settings, and OS permissions.'
              )}
            </p>
          </div>
        </div>
        <ComuAppPolicy />
      </div>
    </SettingsSection>
  )
}
