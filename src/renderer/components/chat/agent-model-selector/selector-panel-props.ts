import type { MutableRefObject } from 'react'
import type { AgentCapabilities, SessionConfigOption, SessionUsage } from '@/lib/acp-api'
import type { OptionValues } from '@/stores/acp-store/composer-options'
import type { SelectorSource } from './selector-source'

export interface SelectorPanelProps {
  /** Where agents come from and where picks go (a chat, or the launcher). */
  source: SelectorSource
  touch: boolean
  disabled: boolean
  /** The composer's model option: the live agent, or the armed target. */
  modelOption: SessionConfigOption | null
  modelValue: string | undefined
  /** `values`: a favorite's option values, applied after the model. */
  onPickModel: (value: string, values?: OptionValues) => void
  thoughtLevel: SessionConfigOption | null
  effortValue: string | undefined
  onEffort: (value: string) => void
  fastMode: SessionConfigOption | null
  fastOn: boolean
  onToggleFast: (() => void) | null
  genericOptions: SessionConfigOption[]
  /** The effective agent's config id; keys persisted option-value rejections. */
  agentConfigId: string | null
  onSetConfig: (configId: string, valueId: string | boolean) => void | Promise<void>
  /** Session context usage for the summary row (chat only; launcher omits it). */
  usage?: SessionUsage | null
  messages?: ReadonlyArray<{ role: string }>
  /** What the chat's agent advertised (chat only; the launcher omits it). */
  capabilities?: AgentCapabilities | null
  onClose: () => void
  /** Set by the panel: clears its inner state on Escape; true when it did. */
  escapeRef: MutableRefObject<(() => boolean) | null>
}
