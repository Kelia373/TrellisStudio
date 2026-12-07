import { useCallback } from 'react'
import { useAppLanguage, useAppSettingsStore } from '../../stores/app-settings-store'
import type { AppLanguage } from '../../types/settings'
import { translateZhCn } from './zh-cn'

/**
 * Translates a UI string for the requested application language.
 * English is the canonical source language and always passes through unchanged.
 */
export function translateText(text: string, language: AppLanguage): string {
  if (language !== 'zh-CN') return text
  return translateZhCn(text)
}

/**
 * Imperative UI string translator reading the active language from the app settings store
 * unless an explicit language override is supplied.
 */
export function t(text: string, language?: AppLanguage): string {
  const activeLanguage = language ?? useAppSettingsStore.getState().settings.language
  return translateText(text, activeLanguage)
}

/**
 * Reactive UI string translator hook for React components.
 */
export function useT(): (text: string) => string {
  const language = useAppLanguage()
  return useCallback((text: string) => translateText(text, language), [language])
}
