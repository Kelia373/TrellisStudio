import type { DetectedShells } from '@shared/types/ipc.types'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { SettingsLayout } from '@/components/settings/SettingsLayout'
import { SettingsWindow } from '@/components/settings/SettingsWindow'
import {
  queueAgentIdleWindowPush,
  useResetAppSettings,
  useUpdateAppSetting
} from '@/hooks/use-app-settings'
import {
  useResetAllShortcuts,
  useResetShortcut,
  useUpdateShortcut
} from '@/hooks/use-keyboard-shortcuts'
import { acpApi, shellApi } from '@/lib/api'
import { useT } from '@/lib/i18n'
import {
  useAcpSessionNewTimeout,
  useAcpSessionReopenTimeout,
  useAcpTurnIdleTimeout,
  useAcpTurnTimeout,
  useAgentIdleWindow,
  useAppLanguage
} from '@/stores/app-settings-store'
import { useKeyboardShortcutsStore } from '@/stores/keyboard-shortcuts-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { AboutSection } from './app-preferences/about-section'
import { AiAgentsSection } from './app-preferences/ai-agents-section'
import { appPrefCategories, appPrefSearchIndex } from './app-preferences/categories'
import { ControlsSection } from './app-preferences/controls-section'
import {
  ExperimentalSection,
  useHasExperimentalSettings
} from './app-preferences/experimental-section'
import { McpServersSection } from './app-preferences/mcp-servers-section'
import { ModelPoolsSection } from './app-preferences/model-pools-section'
import { PreferencesSection } from './app-preferences/preferences-section'
import { ProviderSection } from './app-preferences/provider-section'
import { ShortcutsSection } from './app-preferences/shortcuts-section'
import { SkillsSection } from './app-preferences/skills-section'
import { SubagentsSection } from './app-preferences/subagents-section'
import { TerminalSection } from './app-preferences/terminal-section'
import { TroupeMcpSection } from './app-preferences/troupe-mcp-section'
import { UsageAnalyticsSection } from './app-preferences/usage-analytics-section'

export function AppPreferencesModal(): React.JSX.Element {
  const isOpen = useSettingsModalStore((state) => state.view === 'app')
  const close = useSettingsModalStore((state) => state.close)
  const appPage = useSettingsModalStore((state) => state.appPage)
  const language = useAppLanguage()
  const t = useT()
  const showExperimental = useHasExperimentalSettings()
  // Read on mount, runtime availability and language change so the web/desktop
  // split, empty-page auto-hide and labels stay live.
  const categories = useMemo(
    () => appPrefCategories(language, { showExperimental }),
    [language, showExperimental]
  )
  const searchIndex = useMemo(
    () => appPrefSearchIndex(language, { showExperimental }),
    [language, showExperimental]
  )
  const resolvedPage =
    appPage && categories.some((category) => category.id === appPage) ? appPage : categories[0]?.id
  const setAppPage = useSettingsModalStore((state) => state.setAppPage)
  const acpTurnTimeoutSecs = useAcpTurnTimeout()
  const acpTurnIdleTimeoutSecs = useAcpTurnIdleTimeout()
  const acpSessionNewTimeoutSecs = useAcpSessionNewTimeout()
  const acpSessionReopenTimeoutSecs = useAcpSessionReopenTimeout()
  const agentIdleWindowSecs = useAgentIdleWindow()
  const updateSetting = useUpdateAppSetting()
  const resetSettings = useResetAppSettings()

  const [availableShells, setAvailableShells] = useState<DetectedShells | null>(null)
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false)
  const [isResetShortcutsDialogOpen, setIsResetShortcutsDialogOpen] = useState(false)

  // Keyboard shortcuts
  const shortcuts = useKeyboardShortcutsStore((state) => state.shortcuts)
  const updateShortcut = useUpdateShortcut()
  const resetShortcut = useResetShortcut()
  const resetAllShortcuts = useResetAllShortcuts()

  // Profiles offer the detected shells.
  useEffect(() => {
    async function loadShells(): Promise<void> {
      try {
        const result = await shellApi.getAvailableShells()
        if (result.success && result.data) {
          setAvailableShells(result.data)
        }
      } catch {
        // Silently fail - the profile dialog still offers System default
      }
    }
    void loadShells()
  }, [])

  const handleAcpTurnTimeoutChange = async (value: number | null) => {
    await updateSetting('acpTurnTimeoutSecs', value)
    // Push to the Rust core so the next turn picks up the new hard cap.
    try {
      await acpApi.setTurnTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP turn timeout:', error)
    }
  }

  const handleAcpTurnIdleTimeoutChange = async (value: number | null) => {
    await updateSetting('acpTurnIdleTimeoutSecs', value)
    // Push to the Rust core so the next turn picks up the new idle window.
    try {
      await acpApi.setTurnIdleTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP turn idle timeout:', error)
    }
  }

  const handleAcpSessionNewTimeoutChange = async (value: number | null) => {
    await updateSetting('acpSessionNewTimeoutSecs', value)
    // Push to the Rust core so the next session/new picks up the new budget.
    try {
      await acpApi.setSessionNewTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP session/new timeout:', error)
    }
  }

  const handleAcpSessionReopenTimeoutChange = async (value: number | null) => {
    await updateSetting('acpSessionReopenTimeoutSecs', value)
    // Push to the Rust core so the next session/load|resume uses the new budget.
    try {
      await acpApi.setSessionReopenTimeout(value)
    } catch (error) {
      console.error('Failed to apply ACP session reopen timeout:', error)
    }
  }

  const handleAgentIdleWindowChange = async (value: number | null) => {
    const push = queueAgentIdleWindowPush(value)
    await updateSetting('agentIdleWindowSecs', value)
    await push
  }

  const handleResetConfirm = async () => {
    try {
      await resetSettings()
      await resetAllShortcuts()
      setIsResetDialogOpen(false)
    } catch (error) {
      toast.error('Could not reset settings', {
        description: error instanceof Error ? error.message : String(error)
      })
    }
  }

  const handleResetShortcutsConfirm = async () => {
    await resetAllShortcuts()
    setIsResetShortcutsDialogOpen(false)
  }

  return (
    <>
      <SettingsWindow isOpen={isOpen} onClose={close} title={t('Preferences')}>
        <SettingsLayout
          title={t('Preferences')}
          categories={categories}
          searchIndex={searchIndex}
          onClose={close}
          page={resolvedPage}
          onPageChange={setAppPage}
        >
          <PreferencesSection />
          <TerminalSection availableShells={availableShells} />
          <AiAgentsSection
            acpTurnTimeoutSecs={acpTurnTimeoutSecs}
            acpTurnIdleTimeoutSecs={acpTurnIdleTimeoutSecs}
            acpSessionNewTimeoutSecs={acpSessionNewTimeoutSecs}
            acpSessionReopenTimeoutSecs={acpSessionReopenTimeoutSecs}
            agentIdleWindowSecs={agentIdleWindowSecs}
            handleAcpTurnTimeoutChange={handleAcpTurnTimeoutChange}
            handleAcpTurnIdleTimeoutChange={handleAcpTurnIdleTimeoutChange}
            handleAcpSessionNewTimeoutChange={handleAcpSessionNewTimeoutChange}
            handleAcpSessionReopenTimeoutChange={handleAcpSessionReopenTimeoutChange}
            handleAgentIdleWindowChange={handleAgentIdleWindowChange}
          />
          <SubagentsSection />
          <SkillsSection />
          <ProviderSection />
          <ModelPoolsSection />
          <McpServersSection />
          <ControlsSection />
          <UsageAnalyticsSection />
          <TroupeMcpSection />
          <ShortcutsSection
            shortcuts={shortcuts}
            updateShortcut={updateShortcut}
            resetShortcut={resetShortcut}
            setIsResetShortcutsDialogOpen={setIsResetShortcutsDialogOpen}
          />
          <ExperimentalSection />
          <AboutSection onResetAll={() => setIsResetDialogOpen(true)} />
        </SettingsLayout>
      </SettingsWindow>

      {/* Reset Confirmation Dialog */}
      <ConfirmDialog
        isOpen={isResetDialogOpen}
        title={t('Reset all settings?')}
        message={t(
          'Every setting goes back to its default, including keyboard shortcuts. Terminal profiles stay. You cannot undo this.'
        )}
        confirmLabel={t('Reset settings')}
        cancelLabel={t('Cancel')}
        variant="danger"
        onConfirm={handleResetConfirm}
        onCancel={() => setIsResetDialogOpen(false)}
      />

      {/* Reset Shortcuts Confirmation Dialog */}
      <ConfirmDialog
        isOpen={isResetShortcutsDialogOpen}
        title={t('Reset all shortcuts?')}
        message={t('Every keyboard shortcut goes back to its default keys. You cannot undo this.')}
        confirmLabel={t('Reset shortcuts')}
        cancelLabel={t('Cancel')}
        variant="danger"
        onConfirm={handleResetShortcutsConfirm}
        onCancel={() => setIsResetShortcutsDialogOpen(false)}
      />
    </>
  )
}
