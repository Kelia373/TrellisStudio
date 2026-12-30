/**
 * The single starter-prompt card an empty chat shows for a Bot created from a
 * built-in template. Clicking it seeds the composer (or sends, in hosts that
 * wire it directly).
 */

import { ArrowRight } from '@/components/icons'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import type { BotTemplate } from '@/lib/bot-templates'
import { localizedTemplateText } from '@/lib/bot-templates'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'

export interface BotStarterPromptCardProps {
  template: BotTemplate
  onPick: (prompt: string) => void
}

export function BotStarterPromptCard({
  template,
  onPick
}: BotStarterPromptCardProps): React.JSX.Element {
  const language = useAppLanguage()
  const t = useT()
  const prompt = localizedTemplateText(template.starterPrompt, language)

  return (
    <button
      type="button"
      data-testid="bot-starter-prompt"
      aria-label={t('Use starter prompt')}
      onClick={() => onPick(prompt)}
      className={cn(
        'mt-1 flex max-w-md items-start gap-2.5 rounded-xl border border-border bg-card/80 px-3.5 py-2.5 text-left shadow-2xs',
        'transition-colors duration-150 ease-out hover:bg-muted/70',
        FOCUS_RING_CLASS
      )}
    >
      <span className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <ArrowRight size={12} aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          {t('Starter prompt')}
        </span>
        <span className="text-xs leading-relaxed text-secondary-foreground">{prompt}</span>
      </span>
    </button>
  )
}
