import { useCallback, useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { confirmInstallAndRestart } from '@/lib/confirm-install-update'
import {
  normalizeAppLanguage,
  resolveLocalizedReleaseNotes,
  summarizeReleaseNotes
} from '@/lib/localized-release-notes'
import { isTauriContext } from '@/lib/tauri-runtime'
import { AUR_UPDATE_COMMAND, isAurUpdateMode } from '@/lib/tauri-updater-api'
import { useAppLanguage, useAppSettingsStore } from '@/stores/app-settings-store'
import {
  updaterStore,
  useDownloadProgress,
  useIsDownloading,
  useUpdateDownloaded,
  useUpdaterActions,
  useUpdaterState,
  useUpdateVersion
} from '@/stores/updater-store'

// Local storage keys
const UPDATE_REMINDER_KEY = 'update-reminder-timestamp'

/**
 * Sonner lays out icon, text and buttons in one row; two buttons leave the
 * text about 30px wide. Wrap so the text keeps the full width (the basis
 * leaves room for the 16px icon and its margins) and the buttons take their
 * own row, and let long nightly versions break. Sonner gives every button
 * `margin-left: auto`, so the first one aligns the row right.
 */
const UPDATE_TOAST_CLASS_NAMES = {
  toast: 'flex-wrap',
  content: 'min-w-0 grow basis-[calc(100%-28px)]',
  description: '[overflow-wrap:anywhere]'
}

/** With a cancel button, the action sits 8px after it instead of taking the other auto margin. */
const UPDATE_TOAST_TWO_BUTTON_CLASS_NAMES = {
  ...UPDATE_TOAST_CLASS_NAMES,
  actionButton: 'ml-2!'
}

/** Stable ids, so a toast can be replaced in place and dismissed by version. */
function availableToastId(version: string): string {
  return `update-available-${version}`
}

function readyToastId(version: string): string {
  return `update-ready-${version}`
}

function progressToastId(version: string): string {
  return `download-progress-${version}`
}

/**
 * Dismiss a toast that may still have a create or update pending. sonner
 * applies a dismiss right away but defers each create/update to a
 * setTimeout(0), so a dismiss that runs first is lost and the late create
 * brings the toast back. The second dismiss is queued after any pending
 * create, so it lands last.
 */
function dismissUpdateToast(id: string): void {
  toast.dismiss(id)
  setTimeout(() => {
    toast.dismiss(id)
  }, 0)
}

/**
 * Check if the user has asked to be reminded tomorrow
 */
function shouldShowReminder(): boolean {
  const reminderTimestamp = localStorage.getItem(UPDATE_REMINDER_KEY)
  if (!reminderTimestamp) return true

  const reminderDate = new Date(reminderTimestamp)
  const now = new Date()
  const oneDayInMs = 24 * 60 * 60 * 1000

  return now.getTime() - reminderDate.getTime() >= oneDayInMs
}

/**
 * Set reminder for tomorrow
 */
function setReminderForTomorrow(): void {
  const now = new Date()
  localStorage.setItem(UPDATE_REMINDER_KEY, now.toISOString())
}

/**
 * Show a toast notification for available update
 */
export interface UpdateToastLifecycleCallbacks {
  /** Called when the toast is dismissed, times out, or the user picks "Remind me tomorrow". */
  onHidden?: () => void
}

export function showUpdateToast(
  version: string,
  releaseNotes?: string,
  callbacks?: UpdateToastLifecycleCallbacks
): void {
  const isAur = isAurUpdateMode()
  // Copy follows the update mode, not the channel: a signed nightly installs
  // in the app, while a fallback (any channel) opens the release page.
  const state = updaterStore.getState() as {
    updateChannel?: string
    isManualUpdateMode?: boolean
    releaseNotes?: string | null
    releaseNotesI18n?: Record<string, string> | null
    isPortableInstall?: boolean
  }
  const { updateChannel: channel, isManualUpdateMode: isManual } = state
  const isPortable = state.isPortableInstall === true
  const language = normalizeAppLanguage(useAppSettingsStore.getState().settings.language)
  const isZh = language === 'zh-CN'
  const localizedNotes = resolveLocalizedReleaseNotes(
    language,
    state.releaseNotesI18n ?? null,
    releaseNotes ?? state.releaseNotes ?? null
  )
  const summary = summarizeReleaseNotes(localizedNotes)
  const title = channel === 'nightly' ? 'Nightly update available' : 'Update available'
  const portableNotice = isZh
    ? '当前为便携绿色版，请下载新版压缩包覆盖运行。'
    : "You're using the portable version. Download the new zip and extract it over the current folder to update."

  let description: string
  if (summary) {
    description = isZh
      ? `版本 ${version}。更新内容：${summary}${isPortable ? ` ${portableNotice}` : ''}`
      : `Version ${version}. What's new: ${summary}${isPortable ? ` ${portableNotice}` : ''}`
  } else if (isAur) {
    description = `Version ${version} is available. Update with yay.`
  } else if (isPortable) {
    description = isZh
      ? `版本 ${version}。${portableNotice}`
      : `Version ${version}. ${portableNotice}`
  } else if (isManual) {
    description = `Version ${version}. Open the download page to install it manually.`
  } else {
    description = `Version ${version} is ready to download.`
  }

  toast.success(title, {
    id: availableToastId(version),
    duration: 30000,
    classNames: UPDATE_TOAST_TWO_BUTTON_CLASS_NAMES,
    description,
    onDismiss: () => callbacks?.onHidden?.(),
    onAutoClose: () => callbacks?.onHidden?.(),
    action: {
      label: isAur
        ? 'Use yay'
        : isPortable
          ? isZh
            ? '下载便携版压缩包'
            : 'Download portable zip'
          : isManual
            ? 'Open download page'
            : 'Download',
      onClick: async () => {
        if (isAur) {
          toast.info('Run in terminal', {
            description: AUR_UPDATE_COMMAND
          })
          return
        }

        const { downloadUpdate } = updaterStore.getState()
        try {
          await downloadUpdate()
          const downloadError = updaterStore.getState().error
          if (downloadError) {
            toast.error('Update download failed', {
              description: downloadError
            })
          }
        } catch (error) {
          toast.error('Update download failed', {
            description: error instanceof Error ? error.message : 'Unexpected error during download'
          })
        }
      }
    },
    cancel: {
      label: 'Remind me tomorrow',
      onClick: () => {
        setReminderForTomorrow()
        callbacks?.onHidden?.()
      }
    }
  })
}

/**
 * Show a toast notification when update is downloaded
 */
export function showUpdateDownloadedToast(version: string): void {
  toast.success('Update ready to install', {
    id: readyToastId(version),
    duration: 30000,
    classNames: UPDATE_TOAST_CLASS_NAMES,
    description: `Version ${version} is downloaded. Trellis restarts to install it, and running terminal sessions close.`,
    action: {
      label: 'Install and restart',
      onClick: () => confirmInstallAndRestart(version)
    }
  })
}

/**
 * Show a toast notification with download progress. Until the package download
 * starts, the pre-update backup runs, so the toast says so instead of 0%.
 */
function showDownloadProgressToast(version: string, progress: number, preparing: boolean): void {
  toast.loading(preparing ? `Preparing update ${version}...` : `Downloading update ${version}...`, {
    id: progressToastId(version),
    description: preparing
      ? 'Backing up your Trellis data before the download starts.'
      : `${progress.toFixed(0)}% complete`,
    duration: Infinity
  })
}

/**
 * Hook to manage update toast notifications
 * Listens to updater state changes and shows appropriate toasts
 *
 * Desktop-only (issue #843): the web client is updated together with the
 * server, so update-available/downloaded/progress toasts never show there.
 * The hook still subscribes to store state (stable hook order for both
 * roots) but every toast effect no-ops on web.
 */
export function useUpdateToast(): void {
  const isDesktop = isTauriContext()
  const language = useAppLanguage()
  const {
    updateAvailable,
    downloaded,
    isDownloading,
    isPreparingDownload,
    skippedVersion,
    isManualUpdateMode,
    manualUpdatePromptId = 0
  } = useUpdaterState()
  const version = useUpdateVersion()
  const _updateDownloaded = useUpdateDownloaded()
  const downloading = useIsDownloading()
  const downloadProgress = useDownloadProgress()

  // Two separate facts: which version was ever announced (dedupe across
  // background checks) and which "available" toast is actually on screen right
  // now (language refresh only touches a still-visible toast).
  const notifiedAvailableFor = useRef<string | null>(null)
  const visibleAvailableFor = useRef<string | null>(null)
  const shownReadyFor = useRef<string | null>(null)
  const lastManualPrompt = useRef(manualUpdatePromptId)
  const previousLanguage = useRef(language)

  const hideAvailable = useCallback((hiddenVersion: string): void => {
    if (visibleAvailableFor.current === hiddenVersion) {
      visibleAvailableFor.current = null
    }
  }, [])

  const presentAvailableToast = useCallback(
    (targetVersion: string): void => {
      notifiedAvailableFor.current = targetVersion
      visibleAvailableFor.current = targetVersion
      showUpdateToast(targetVersion, undefined, {
        onHidden: () => hideAvailable(targetVersion)
      })
    },
    [hideAvailable]
  )

  // Show toast when update becomes available. Background checks honor the
  // "remind me tomorrow" quiet period; a manual check from About/menu bumps
  // `manualUpdatePromptId` and shows the toast immediately regardless.
  useEffect(() => {
    if (!isDesktop) return
    const manualRequest = manualUpdatePromptId !== lastManualPrompt.current
    lastManualPrompt.current = manualUpdatePromptId
    if (!updateAvailable || !version || downloaded || downloading || skippedVersion === version) {
      return
    }
    if (manualRequest) {
      presentAvailableToast(version)
      return
    }
    if (notifiedAvailableFor.current !== version && shouldShowReminder()) {
      presentAvailableToast(version)
    }
  }, [
    isDesktop,
    updateAvailable,
    version,
    downloaded,
    downloading,
    skippedVersion,
    manualUpdatePromptId,
    presentAvailableToast
  ])

  // Re-render the visible update toast's localized release notes when the UI
  // language changes while the toast is still on screen. A toast already
  // closed/timeout/reminded is NOT resurrected by a language switch.
  useEffect(() => {
    if (previousLanguage.current === language) return
    previousLanguage.current = language
    const visible = visibleAvailableFor.current
    if (visible && updateAvailable && version === visible && !downloaded) {
      presentAvailableToast(visible)
    }
  }, [language, updateAvailable, version, downloaded, presentAvailableToast])

  // Take the "update available" toast down once it no longer matches the
  // state: a channel switch cleared the update, or a re-check replaced it.
  useEffect(() => {
    const visible = visibleAvailableFor.current
    if (!visible) {
      if (
        notifiedAvailableFor.current &&
        (!updateAvailable || version !== notifiedAvailableFor.current)
      ) {
        notifiedAvailableFor.current = null
      }
      return
    }
    if (!updateAvailable || version !== visible) {
      dismissUpdateToast(availableToastId(visible))
      visibleAvailableFor.current = null
      notifiedAvailableFor.current = null
    } else if (downloaded) {
      // The "ready to install" toast takes over for this version.
      dismissUpdateToast(availableToastId(visible))
      visibleAvailableFor.current = null
    }
  }, [updateAvailable, version, downloaded])

  // Show toast when update is downloaded and ready to install
  useEffect(() => {
    if (isDesktop && downloaded && version && shownReadyFor.current !== version) {
      showUpdateDownloadedToast(version)
      shownReadyFor.current = version
    }
  }, [isDesktop, downloaded, version])

  // Take the "ready to install" toast down once that version is no longer the
  // downloaded one, so its button never installs an update that is gone.
  useEffect(() => {
    const shown = shownReadyFor.current
    if (shown && !(downloaded && version === shown)) {
      dismissUpdateToast(readyToastId(shown))
      shownReadyFor.current = null
    }
  }, [downloaded, version])

  // Download progress shows only while a signed package downloads. A manual
  // update only opens the release page and reports no progress.
  const progressVersion =
    isDesktop && isDownloading && !downloaded && !isManualUpdateMode ? version : null

  // Update the progress toast in place. No cleanup here: dismissing and
  // re-creating it on every tick made it flicker and could leave it stuck.
  useEffect(() => {
    if (progressVersion) {
      showDownloadProgressToast(progressVersion, downloadProgress, isPreparingDownload)
    }
  }, [progressVersion, downloadProgress, isPreparingDownload])

  // Dismiss the progress toast once, when the download ends (or on unmount).
  useEffect(() => {
    if (!progressVersion) return
    return () => {
      dismissUpdateToast(progressToastId(progressVersion))
    }
  }, [progressVersion])
}

/**
 * Hook to manually trigger update toasts with options
 */
export function useManualUpdateToast() {
  const { updateAvailable, version, downloaded } = useUpdaterState()
  const { skipVersion } = useUpdaterActions()

  const showAvailable = () => {
    if (version) {
      showUpdateToast(version)
    }
  }

  const showDownloaded = () => {
    if (version) {
      showUpdateDownloadedToast(version)
    }
  }

  const skip = () => {
    if (version) {
      skipVersion(version)
      toast.info(`Skipped version ${version}`, {
        description: 'You will not be notified about this version again.'
      })
    }
  }

  const remindTomorrow = () => {
    setReminderForTomorrow()
    toast.info('Reminder set', {
      description: 'We will remind you about the update tomorrow.'
    })
  }

  return {
    showAvailable,
    showDownloaded,
    skip,
    remindTomorrow,
    canShow: updateAvailable && version !== null,
    isReady: downloaded
  }
}
