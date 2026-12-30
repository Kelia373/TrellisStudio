/**
 * Built-in single-bot templates, from the renderer's side.
 *
 * The host owns the catalog (`src-tauri/src/bots/templates.rs`) and serves it
 * as plain JSON through `GET /bots/templates` (web) and the `bots_templates`
 * Tauri command (desktop). This module only caches and localizes that data:
 * no template copy lives in the components, and no template names a model
 * vendor or repository.
 */

import { invoke } from '@tauri-apps/api/core'
import { type BotAvatarStyle, defaultBotAvatar, encodeBotAvatar } from '@/lib/bot-avatar'
import type { PermissionBias } from '@/lib/bots-api'
import { getJson } from '@/lib/ipc/http'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import type { AppLanguage } from '@/types/settings'

export type BotTemplateCategory = 'engineering' | 'general'

export interface BotTemplateText {
  en: string
  zh: string
}

export interface BotTemplateCollaboration {
  upstream: BotTemplateText
  downstream: BotTemplateText
}

export interface BotTemplateAvatar {
  style: BotAvatarStyle
  seed: string
}

export interface BotTemplate {
  id: string
  category: BotTemplateCategory
  name: BotTemplateText
  subtitle: BotTemplateText
  summary: BotTemplateText
  /** Capability hint only: never a vendor or concrete model name. */
  modelTierHint: BotTemplateText
  defaultPermissionBias: PermissionBias
  collaboration: BotTemplateCollaboration
  avatar: BotTemplateAvatar
  soulMd: string
  starterPrompt: BotTemplateText
}

export const BOT_TEMPLATE_CATEGORY_ORDER: readonly BotTemplateCategory[] = [
  'engineering',
  'general'
]

export const BOT_TEMPLATE_CATEGORY_LABEL: Record<BotTemplateCategory, BotTemplateText> = {
  engineering: { en: 'Engineering', zh: '研发协作' },
  general: { en: 'General', zh: '日常通用' }
}

/** Pick the copy for the active application language. */
export function localizedTemplateText(
  text: BotTemplateText | null | undefined,
  language: AppLanguage
): string {
  if (!text) return ''
  return language === 'zh-CN' ? text.zh || text.en : text.en || text.zh
}

/** The deterministic encoded avatar a template presets for its bot. */
export function templateAvatar(template: Pick<BotTemplate, 'avatar'>): string {
  return encodeBotAvatar(defaultBotAvatar(template.avatar.seed, template.avatar.style))
}

let cachedTemplates: BotTemplate[] | null = null
let inflight: Promise<BotTemplate[]> | null = null

/**
 * Load the host catalog once; concurrent callers share the same request and a
 * successful answer stays cached for the rest of the session.
 */
export async function loadBotTemplates(): Promise<BotTemplate[]> {
  if (cachedTemplates) return cachedTemplates
  if (inflight) return inflight
  inflight = (async () => {
    try {
      if (isTauriContext()) {
        const templates = await invoke<BotTemplate[]>('bots_templates')
        cachedTemplates = templates
        return templates
      }
      const result = await getJson<BotTemplate[]>('/bots/templates')
      if (!result.success) {
        throw new Error(result.error || result.code || 'Could not load bot templates')
      }
      if (!Array.isArray(result.data)) {
        throw new Error('Could not load bot templates')
      }
      cachedTemplates = result.data
      return result.data
    } catch (error) {
      void logFrontendError({
        level: 'error',
        source: 'bots.templates',
        message: `Bot template catalog request failed: ${error instanceof Error ? error.message : String(error)}`
      })
      throw error
    } finally {
      inflight = null
    }
  })()
  return inflight
}

/** The cached catalog, when it has already loaded. */
export function cachedBotTemplates(): BotTemplate[] | null {
  return cachedTemplates
}

/** Find one template by the id persisted on a bot. */
export function findBotTemplate(
  id: string | null | undefined,
  templates: readonly BotTemplate[] | null = cachedTemplates
): BotTemplate | undefined {
  if (!id || !templates) return undefined
  return templates.find((template) => template.id === id)
}

/** Drop the cache between unit tests. */
export function resetBotTemplatesCacheForTests(): void {
  cachedTemplates = null
  inflight = null
}
