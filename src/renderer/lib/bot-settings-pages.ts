/** Stable page ids for a Bot's Settings form, shared by the form and shell layout. */
export const BOT_SETTINGS_PAGES = [
  'general',
  'model',
  'soul',
  'memory',
  'connectors',
  'tools',
  'skills'
] as const

export type BotSettingsPage = (typeof BOT_SETTINGS_PAGES)[number]

export function isBotSettingsPage(value: unknown): value is BotSettingsPage {
  return typeof value === 'string' && (BOT_SETTINGS_PAGES as readonly string[]).includes(value)
}
