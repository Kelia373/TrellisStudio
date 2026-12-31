/**
 * Route-level lazy entry points for the full-window settings modals.
 *
 * Kept at the renderer root so layouts compose pages without importing them
 * directly (enforced by the Biome `noRestrictedImports` page boundary).
 */
import { lazy } from 'react'

export const ProjectSettingsModal = lazy(() =>
  import('@/pages/ProjectSettings').then((m) => ({ default: m.ProjectSettingsModal }))
)
export const AppPreferencesModal = lazy(() =>
  import('@/pages/AppPreferences').then((m) => ({ default: m.AppPreferencesModal }))
)
export const BotSettingsModal = lazy(() =>
  import('@/pages/BotSettings').then((m) => ({ default: m.BotSettingsModal }))
)
