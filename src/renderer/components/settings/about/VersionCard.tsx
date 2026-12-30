import { useState } from 'react'
import { toast } from 'sonner'
import trellisIcon from '@/assets/trellis-app-icon.png'
import { ChevronDown, ExternalLink, RefreshCw } from '@/components/icons'
import { rowId } from '@/components/settings/row-id'
import { SETTINGS_CARD_CLASS } from '@/components/settings/SettingsGroup'
import type { StatusTone } from '@/components/settings/StatusWord'
import { Button } from '@/components/ui/button'
import { ProgressBar } from '@/components/ui/progress-bar'
import { Spinner } from '@/components/ui/spinner'
import { confirmInstallAndRestart } from '@/lib/confirm-install-update'
import { translateText } from '@/lib/i18n'
import { parseReleaseNoteLines, resolveLocalizedReleaseNotes } from '@/lib/localized-release-notes'
import { logFrontendError } from '@/lib/log-api'
import { AUR_UPDATE_COMMAND, openManualDownloadPage } from '@/lib/tauri-updater-api'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'
import { type UpdaterErrorSource, useUpdaterActions, useUpdaterState } from '@/stores/updater-store'

export const APP_VERSION = `v${import.meta.env.PACKAGE_VERSION || '0.1.0'}`

const ERROR_COPY: Record<UpdaterErrorSource, string> = {
  check: 'Trellis could not check for updates. Check your connection, then try again.',
  backup:
    'Trellis could not back up your data before the update, so the update was not downloaded. Check free disk space and try again.',
  download: 'Trellis could not download the update. Check your connection, then try again.',
  install: 'Trellis could not install the update. Try again, or download it from the release page.'
}

const ERROR_STATUS: Record<UpdaterErrorSource, string> = {
  check: 'Could not check',
  backup: 'Backup failed',
  download: 'Download failed',
  install: 'Install failed'
}

const PORTABLE_NOTICE =
  "You're using the portable version. Download the new zip and extract it over the current folder to update."

const formatChecked = (date: Date): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)

interface CardState {
  dot: StatusTone | 'primary' | null
  line: string
  lineIsProblem?: boolean
  action: React.ReactNode
  band: React.ReactNode
  bandTone?: 'danger'
}

/**
 * Your Trellis version and the whole update flow in one card: one action slot
 * at the right (Check for updates, Download, Install and restart, Try again,
 * or a disabled button with a spinner while it works) and one detail band
 * under the row. Desktop only; the update toasts read the same store.
 */
export function VersionCard({ isAurUpdater }: { isAurUpdater: boolean }): React.JSX.Element {
  const {
    updateAvailable,
    version,
    downloaded,
    downloadProgress,
    skippedVersion,
    isChecking,
    isDownloading,
    isPreparingDownload,
    error,
    errorSource,
    lastChecked,
    releaseNotes,
    releaseNotesI18n,
    isManualUpdateMode,
    isPortableInstall,
    failedUpdateVersion,
    updateChannel
  } = useUpdaterState()
  const { checkForUpdates, downloadUpdate, installAndRestart, skipVersion } = useUpdaterActions()
  const language = useAppLanguage()
  const tr = (text: string): string => translateText(text, language)
  const isZh = language === 'zh-CN'
  const [notesExpanded, setNotesExpanded] = useState(false)

  const resolvedNotes = resolveLocalizedReleaseNotes(language, releaseNotesI18n, releaseNotes)
  const noteLines = parseReleaseNoteLines(resolvedNotes)
  const toggleNotesLabel = notesExpanded
    ? isZh
      ? '收起更新内容'
      : 'Hide details'
    : isZh
      ? '查看更新内容'
      : "What's new"
  const notesBlock =
    noteLines.length > 0 ? (
      <div className="flex flex-col gap-1.5" data-i18n-ignore="true">
        <button
          type="button"
          aria-expanded={notesExpanded}
          onClick={() => setNotesExpanded((expanded) => !expanded)}
          className="flex w-fit items-center gap-1 text-xs font-medium text-secondary-foreground transition-colors hover:text-foreground"
        >
          <ChevronDown
            size={12}
            className={cn('transition-transform', !notesExpanded && '-rotate-90')}
          />
          {toggleNotesLabel}
        </button>
        {notesExpanded && (
          <ul className="flex flex-col gap-1 text-xs leading-4 text-secondary-foreground">
            {noteLines.map((line, index) => (
              <li key={`${index}-${line}`} className="flex gap-1.5">
                <span aria-hidden className="text-muted-foreground">
                  •
                </span>
                <span>{line}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    ) : null

  const download = (): void => {
    void downloadUpdate().catch((err: unknown) => {
      toast.error('Update download failed')
      void logFrontendError({
        level: 'warn',
        source: 'VersionCard.download',
        message: `Update download failed: ${err instanceof Error ? err.message : String(err)}`
      })
    })
  }
  const install = (): void =>
    isManualUpdateMode || isPortableInstall
      ? void installAndRestart()
      : void confirmInstallAndRestart(version)
  const checkManually = (): void => {
    void checkForUpdates({ manual: true })
  }
  const installRetryReady = downloaded || isManualUpdateMode || isPortableInstall
  const retry =
    errorSource === 'download' || errorSource === 'backup'
      ? download
      : errorSource === 'install'
        ? installRetryReady
          ? install
          : download
        : checkManually
  const openManualDownload = (): void => {
    void openManualDownloadPage(updateChannel).catch((err: unknown) => {
      void logFrontendError({
        level: 'warn',
        source: 'VersionCard.manualDownload',
        message: `Manual download page failed: ${err instanceof Error ? err.message : String(err)}`
      })
    })
  }

  const checkButton = (
    <Button
      type="button"
      size="xs"
      variant="secondary"
      className="min-w-36"
      onClick={checkManually}
    >
      <RefreshCw size={12} />
      {tr('Check for updates')}
    </Button>
  )
  const busyButton = (label: string): React.JSX.Element => (
    <Button type="button" size="xs" variant="secondary" className="min-w-36" disabled>
      <Spinner size={12} decorative />
      {label}
    </Button>
  )
  const primaryButton = (label: string, onClick: () => void, icon?: React.ReactNode) => (
    <Button type="button" size="xs" className="min-w-36" onClick={onClick}>
      {icon}
      {label}
    </Button>
  )
  const quietBand = (text: React.ReactNode): React.JSX.Element => (
    <p className="text-xs leading-4 text-muted-foreground">{text}</p>
  )

  const lastCheckedLine = lastChecked
    ? tr(`last checked ${formatChecked(lastChecked)}`)
    : tr('Not checked yet')
  const restLine = lastChecked ? `${tr('Up to date')} · ${lastCheckedLine}` : lastCheckedLine

  const state: CardState = (() => {
    if (error && errorSource) {
      return {
        dot: 'danger',
        line: tr(ERROR_STATUS[errorSource]),
        lineIsProblem: true,
        action: (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="min-w-36"
              disabled={isChecking}
              onClick={retry}
            >
              <RefreshCw size={12} />
              {tr('Try again')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="min-w-36"
              onClick={openManualDownload}
            >
              <ExternalLink size={12} />
              {tr('Go to manual download')}
            </Button>
          </div>
        ),
        bandTone: 'danger',
        band: (
          <>
            <p className="text-xs leading-4 text-foreground">{tr(ERROR_COPY[errorSource])}</p>
            <p className="break-words font-mono text-xs leading-4 text-muted-foreground">{error}</p>
          </>
        )
      }
    }
    if (isChecking) {
      return {
        dot: null,
        line: lastChecked ? restLine : tr('Not checked yet'),
        action: busyButton(tr('Checking…')),
        band: null
      }
    }
    if (failedUpdateVersion && !updateAvailable) {
      return {
        dot: null,
        line: tr(`The update to ${failedUpdateVersion} did not finish.`),
        action: (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="min-w-36"
              onClick={checkManually}
            >
              <RefreshCw size={12} />
              {tr('Try again')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="secondary"
              className="min-w-36"
              onClick={openManualDownload}
            >
              <ExternalLink size={12} />
              {tr('Go to manual download')}
            </Button>
          </div>
        ),
        band: quietBand(
          tr(
            'The installer may have been cancelled or blocked. Trellis is still on the previous version.'
          )
        )
      }
    }
    if (updateAvailable && version) {
      if (isAurUpdater) {
        return {
          dot: 'primary',
          line: tr(`Version ${version} is available.`),
          action: null,
          band: (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {tr('Update through the AUR with:')}
              </span>
              <code className="rounded bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                {AUR_UPDATE_COMMAND}
              </code>
            </div>
          )
        }
      }
      if (isPortableInstall) {
        return {
          dot: 'primary',
          line: tr(`Version ${version} is available.`),
          action: primaryButton(tr('Download portable zip'), download, <ExternalLink size={12} />),
          band: (
            <>
              {quietBand(tr(PORTABLE_NOTICE))}
              {notesBlock}
            </>
          )
        }
      }
      if (downloaded) {
        return {
          dot: 'success',
          line: tr(`Version ${version} is downloaded.`),
          action: primaryButton(tr('Install and restart'), install),
          band: (
            <>
              {quietBand(
                tr('Trellis restarts to install it, and running terminal sessions close.')
              )}
              {notesBlock}
            </>
          )
        }
      }
      if (isPreparingDownload) {
        return {
          dot: null,
          line: tr(`Version ${version} is available.`),
          action: busyButton(tr('Preparing…')),
          band: (
            <>
              {quietBand(tr('Backing up your Trellis data before the download starts.'))}
              <ProgressBar label={tr('Preparing the update')} />
            </>
          )
        }
      }
      if (isDownloading) {
        const percent = Math.round(downloadProgress)
        return {
          dot: null,
          line: tr(`Version ${version} · ${percent}% complete`),
          action: busyButton(tr('Downloading…')),
          band: (
            <ProgressBar
              label={tr('Download progress')}
              value={percent}
              valueText={`${percent}% complete`}
              minVisible={1.5}
            />
          )
        }
      }
      if (isManualUpdateMode) {
        return {
          dot: 'primary',
          line: tr(`Version ${version} is available.`),
          action: primaryButton(
            tr('Open download page'),
            () => void installAndRestart(),
            <ExternalLink size={12} />
          ),
          band: (
            <>
              {quietBand(
                tr(
                  'Automatic update is not available. Download and install it from the release page.'
                )
              )}
              {notesBlock}
            </>
          )
        }
      }
      return {
        dot: 'primary',
        line: tr(`Version ${version} is available.`),
        action: primaryButton(tr('Download'), download),
        band: (
          <>
            {notesBlock}
            <button
              type="button"
              onClick={() => void skipVersion(version)}
              className="w-fit text-xs font-medium text-secondary-foreground underline underline-offset-[3px] hover:text-foreground"
            >
              {tr('Skip this version')}
            </button>
          </>
        )
      }
    }
    return {
      dot: lastChecked ? 'success' : null,
      line: restLine,
      action: checkButton,
      band: skippedVersion ? (
        <p className="text-xs leading-4 text-muted-foreground">
          {tr('You skipped version')} <span className="font-mono">{skippedVersion}</span>.{' '}
          {tr('Trellis offers updates again when a newer version is out.')}
        </p>
      ) : null
    }
  })()

  return (
    <div
      id={rowId('check-updates')}
      data-settings-row=""
      className={cn(
        'scroll-mt-4 overflow-hidden data-[settings-target]:shadow-[inset_2px_0_0_oklch(var(--foreground))]',
        SETTINGS_CARD_CLASS
      )}
    >
      <div className="flex items-center gap-3 p-4">
        <img
          src={trellisIcon}
          alt=""
          width={40}
          height={40}
          draggable={false}
          className="size-10 shrink-0 rounded-lg"
        />
        <div className="min-w-0 flex-1">
          <p className="flex items-baseline gap-1.5">
            <span className="text-sm font-medium text-foreground">Trellis</span>
            <span className="font-mono text-xs text-secondary-foreground">{APP_VERSION}</span>
          </p>
          <p className="flex min-w-0 items-center gap-1.5 text-xs leading-4" aria-live="polite">
            {state.dot && (
              <span
                aria-hidden
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  state.dot === 'primary'
                    ? 'bg-primary'
                    : state.dot === 'success'
                      ? 'bg-success'
                      : state.dot === 'danger'
                        ? 'bg-destructive'
                        : 'bg-muted-foreground/60'
                )}
              />
            )}
            <span
              className={cn(
                'truncate tabular-nums',
                state.lineIsProblem
                  ? 'text-destructive'
                  : state.dot === 'primary' || state.dot === 'success'
                    ? state.line.startsWith('Up to date')
                      ? 'text-muted-foreground'
                      : 'text-foreground'
                    : 'text-muted-foreground'
              )}
            >
              {state.line}
            </span>
          </p>
        </div>
        {state.action}
      </div>
      {state.band && (
        <div
          className={cn(
            'flex flex-col gap-2 border-t-[0.5px] border-border px-4 py-3',
            state.bandTone === 'danger' && 'bg-destructive/[0.08]'
          )}
        >
          {state.band}
        </div>
      )}
    </div>
  )
}
