import type { SessionConfigOption } from '@/lib/acp-api'
import { flattenConfigOptionValues } from '../chat-input-bar-config'
import type { ChoiceSection, OptionChoice } from './SelectorOptionRows'
import type { SelectorPanelProps } from './selector-panel-props'

/**
 * A select option's choices, labelled from the option data. A value the agent
 * rejected is dropped, or kept disabled while it is still the current one.
 */
export function optionChoices(
  option: SessionConfigOption,
  isRejected?: (optionId: string, value: string) => boolean
): OptionChoice[] {
  const current = typeof option.currentValue === 'string' ? option.currentValue : undefined
  return flattenConfigOptionValues(option).flatMap(({ value, name, description }) => {
    const unavailable = isRejected?.(option.id, value) ?? false
    if (unavailable && value !== current) return []
    return [{ value, name, description: description ?? undefined, unavailable }]
  })
}

/**
 * The selector is intentionally model + thinking only: Speed/Fast mode,
 * collaboration mode and context usage rows are not part of the shared picker
 * in Bot settings, Bot chats or project chats.
 */
export function editSections(
  props: Pick<SelectorPanelProps, 'thoughtLevel' | 'effortValue' | 'onEffort'>
): ChoiceSection[] {
  const thinking = props.thoughtLevel ? optionChoices(props.thoughtLevel) : []
  if (thinking.length === 0) return []
  return [
    {
      kind: 'radio',
      id: 'thinking',
      label: 'Thinking',
      value: props.effortValue,
      choices: thinking,
      onPick: props.onEffort
    }
  ]
}
