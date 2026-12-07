import { useEffect } from 'react'
import { syncDocumentLanguage } from '../lib/i18n'
import { useAppLanguage } from '../stores/app-settings-store'

/**
 * Keeps the document language metadata and live UI localization synchronizer
 * aligned with `AppSettings.language` across both Tauri and web renderer roots.
 */
export function useAppliedLanguageSync(): void {
  const language = useAppLanguage()

  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.lang = language
    document.documentElement.dataset.language = language
    syncDocumentLanguage(language)
  }, [language])
}
