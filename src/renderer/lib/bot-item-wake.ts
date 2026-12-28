/**
 * Shared recognition for host-authored item wakes and background bot-wake
 * turns. Kept dependency-free so both the timeline parser and the ACP store
 * ownership guards agree on exactly what a wake looks like.
 */

export const ORCA_ITEM_WAKE_PREFIX = '[Orca:ITEMS]'

export function isOrcaItemWakeText(text: string): boolean {
  return text.trimStart().startsWith(ORCA_ITEM_WAKE_PREFIX)
}

export function isBotWakeTurnId(turnId: string | null | undefined): boolean {
  return typeof turnId === 'string' && turnId.startsWith('bot-wake-')
}
