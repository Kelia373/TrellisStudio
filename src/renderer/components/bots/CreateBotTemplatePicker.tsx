/**
 * Grouped picker for the built-in single-bot templates shown in the "New bot"
 * dialog. Pure presentation: the catalog, selection and prefill live in the
 * caller so this component holds no template copy of its own.
 */

import { BotAvatar } from '@/components/bots/BotAvatar'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import {
  BOT_TEMPLATE_CATEGORY_LABEL,
  BOT_TEMPLATE_CATEGORY_ORDER,
  type BotTemplate,
  localizedTemplateText,
  templateAvatar
} from '@/lib/bot-templates'
import { PERMISSION_BIAS_LABEL } from '@/lib/bots-api'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'

export interface CreateBotTemplatePickerProps {
  templates: readonly BotTemplate[]
  selectedId: string | null
  loading?: boolean
  failed?: boolean
  disabled?: boolean
  onSelect: (template: BotTemplate) => void
}

export function CreateBotTemplatePicker({
  templates,
  selectedId,
  loading = false,
  failed = false,
  disabled = false,
  onSelect
}: CreateBotTemplatePickerProps): React.JSX.Element {
  const language = useAppLanguage()
  const t = useT()

  if (loading && templates.length === 0) {
    return (
      <div
        role="status"
        className="rounded-lg border border-border bg-muted/40 px-3 py-6 text-center text-xs text-muted-foreground"
      >
        {t('Loading templates…')}
      </div>
    )
  }

  if (failed && templates.length === 0) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-border bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground"
      >
        {t('Could not load templates. You can still create a blank bot.')}
      </div>
    )
  }

  const groups = BOT_TEMPLATE_CATEGORY_ORDER.map((category) => ({
    category,
    label: localizedTemplateText(BOT_TEMPLATE_CATEGORY_LABEL[category], language),
    templates: templates.filter((template) => template.category === category)
  })).filter((group) => group.templates.length > 0)

  return (
    <div data-testid="bot-template-picker" className="flex flex-col gap-4">
      {groups.map((group) => (
        <section key={group.category} aria-label={group.label} className="flex flex-col gap-2">
          <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {group.label}
          </h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {group.templates.map((template) => {
              const selected = template.id === selectedId
              return (
                <button
                  key={template.id}
                  type="button"
                  data-testid={`bot-template-${template.id}`}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() => onSelect(template)}
                  className={cn(
                    'group/template flex h-full w-full items-start gap-3 rounded-lg border-[0.5px] p-3 text-left transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60',
                    FOCUS_RING_CLASS,
                    selected
                      ? 'border-foreground/20 bg-foreground/[0.04] shadow-control ring-1 ring-inset ring-foreground/[0.12]'
                      : 'border-border bg-card hover:bg-foreground/[0.03]'
                  )}
                >
                  <BotAvatar
                    avatar={templateAvatar(template)}
                    seed={template.avatar.seed}
                    size="md"
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="text-sm font-medium text-foreground">
                        {localizedTemplateText(template.name, language)}
                      </span>
                      <span className="text-2xs text-muted-foreground">
                        {localizedTemplateText(template.subtitle, language)}
                      </span>
                    </span>
                    <span className="text-xs leading-relaxed text-muted-foreground">
                      {localizedTemplateText(template.summary, language)}
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="inline-flex items-center rounded-md border border-border bg-muted px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground">
                        {t(PERMISSION_BIAS_LABEL[template.defaultPermissionBias])}
                      </span>
                      <span className="inline-flex items-center rounded-md border border-border bg-card px-1.5 py-0.5 text-2xs text-muted-foreground">
                        {localizedTemplateText(template.modelTierHint, language)}
                      </span>
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}
