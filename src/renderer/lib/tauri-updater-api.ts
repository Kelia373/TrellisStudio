import type { IpcResult } from '@shared/types/ipc.types'
import {
  type DownloadProgress,
  type UpdateInfo,
  UpdaterErrorCodes,
  type UpdateState
} from '@shared/types/updater.types'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type DownloadEvent, Update } from '@tauri-apps/plugin-updater'
import { logFrontendError } from './log-api'
import { BackupErrorCodes, createBackup, setAppVersion } from './tauri-backup-api'
import { keepPreviousVersion, setCurrentVersion } from './tauri-rollback-api'
import {
  clearPendingUpdateInstall,
  readPendingUpdateInstall,
  recordPendingUpdateInstall
} from './updater-pending-install'

// Stable signed-manifest alias published alongside `latest-stable.json` so the
// Tauri updater plugin's build-time `endpoints` config (which cannot be
// overridden per check from the renderer) keeps resolving for stable users.
// The R2 mirror at dl.marginworks.org is the primary source; GitHub Releases
// is the built-in second endpoint fallback.
const STABLE_UPDATE_MANIFEST_URL = 'https://dl.marginworks.org/trellis/latest.json'
const UPSTREAM_LATEST_RELEASE_URL =
  'https://api.github.com/repos/Kelia373/TrellisStudio/releases/latest'
const AUR_UPDATE_CHECK_TIMEOUT_MS = 8000
// Total cap on the signed package download (reqwest's request timeout covers
// the whole body). Without one, a stalled connection or proxy left the download
// at 0% with no error (#1431). Long enough for the installer at ~25 KB/s.
const UPDATE_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000
const LOG_SOURCE = 'tauri-updater-api'

function logUpdater(level: 'info' | 'warn' | 'error', message: string): void {
  void logFrontendError({ level, source: LOG_SOURCE, message: `[updater] ${message}` })
}

/**
 * Release channel selection for the desktop updater. The persisted preference
 * selects which per-channel manifest the facade consults. Stable reuses the
 * signed `@tauri-apps/plugin-updater` `check()` flow (the plugin's endpoint
 * resolves to the stable manifest alias). Nightly runs the same signed
 * download/install flow against its own manifest through the
 * `updater_check_channel` command, because the plugin's JS `check()` cannot
 * take a runtime endpoint (the Rust `updater_builder().endpoints()` can).
 */
export type UpdateChannel = 'stable' | 'nightly'

export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'stable'

// The fetch source of truth is `server_update::UpdateChannel::manifest_urls()`
// (src-tauri/src/server_update.rs); these constants are now only the
// error-message + release-page source. Keep them in sync when editing. Stable
// prefers the R2 mirror and falls back to GitHub Releases inside the Rust
// `updater_fetch_channel_manifest` command.
const CHANNEL_MANIFEST_URLS: Record<UpdateChannel, string> = {
  stable: 'https://dl.marginworks.org/trellis/latest-stable.json',
  nightly: 'https://github.com/Kelia373/TrellisStudio/releases/download/nightly/nightly.json'
}

const CHANNEL_MANIFEST_FALLBACK_URLS: Record<UpdateChannel, readonly string[]> = {
  stable: ['https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest-stable.json'],
  nightly: []
}

const CHANNEL_RELEASE_PAGE_URLS: Record<UpdateChannel, string> = {
  stable: 'https://github.com/Kelia373/TrellisStudio/releases/latest',
  nightly: 'https://github.com/Kelia373/TrellisStudio/releases/tag/nightly'
}

export function getChannelManifestUrl(channel: UpdateChannel): string {
  return CHANNEL_MANIFEST_URLS[channel]
}

export function getChannelManifestUrls(channel: UpdateChannel): readonly string[] {
  return [CHANNEL_MANIFEST_URLS[channel], ...CHANNEL_MANIFEST_FALLBACK_URLS[channel]]
}

export function getChannelReleasePageUrl(channel: UpdateChannel): string {
  return CHANNEL_RELEASE_PAGE_URLS[channel]
}

export function normalizeUpdateChannel(value: string | null | undefined): UpdateChannel {
  return value === 'nightly' ? 'nightly' : DEFAULT_UPDATE_CHANNEL
}

/**
 * The Early Access (nightly) pipeline is not open yet. The option stays in the
 * UI as a disabled preview, and any old persisted `nightly` value is migrated
 * back to stable instead of fetching a channel that has no published builds.
 */
export function isUpdateChannelAvailable(channel: UpdateChannel): boolean {
  return channel === DEFAULT_UPDATE_CHANNEL
}

export type UpdateMode = 'tauri' | 'aur'

const UPDATE_MODE: UpdateMode = import.meta.env.VITE_TERMUL_UPDATE_MODE === 'aur' ? 'aur' : 'tauri'

const PORTABLE_MANIFEST_ORIGIN = 'https://dl.marginworks.org'
const GITHUB_RELEASES_ORIGIN = 'https://github.com/Kelia373/TrellisStudio/releases'

/**
 * High-speed R2 mirror URL for the Windows portable zip of `version`.
 * Matches the release asset name published by the release workflow
 * (`Trellis_<version>_x64-portable.zip`).
 */
export function getPortableDownloadUrl(version: string): string {
  const normalized = normalizeVersion(version)
  return `${PORTABLE_MANIFEST_ORIGIN}/trellis/releases/${encodeURIComponent(normalized)}/Trellis_${encodeURIComponent(normalized)}_x64-portable.zip`
}

export function getPortableDownloadFallbackUrl(version: string): string {
  const normalized = normalizeVersion(version)
  return `${GITHUB_RELEASES_ORIGIN}/download/v${encodeURIComponent(normalized)}/Trellis_${encodeURIComponent(normalized)}_x64-portable.zip`
}

/**
 * Validate/normalize a manifest's optional `notes_i18n` field. Non-object,
 * empty, or non-string entries are dropped; `null` means fall back to the
 * standard `notes` string.
 */
export function normalizeNotesI18n(value: unknown): Record<string, string> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const result: Record<string, string> = {}
  for (const [locale, text] of Object.entries(value as Record<string, unknown>)) {
    if (!locale.trim() || typeof text !== 'string') continue
    const trimmed = text.trim()
    if (!trimmed) continue
    result[locale.trim()] = trimmed
  }
  return Object.keys(result).length > 0 ? result : null
}

// The AUR package is still named termul-manager: no `troupe` package exists on
// the AUR yet (publish-aur.yml fails for it until a maintainer creates it).
// Change this to 'yay -S troupe' once that package is published.
export const AUR_UPDATE_COMMAND = 'yay -S termul-manager'

/**
 * Default mode uses Tauri's signed updater manifest and self-update flow.
 * AUR mode only checks upstream GitHub Releases and asks users to update with yay.
 */

let pendingTauriUpdate: Update | null = null
let downloadedUpdate: Update | null = null
// The handle a download is running on, so a re-check can't close it mid-flight.
let downloadingUpdate: Update | null = null
// Bumped whenever the pending update is discarded (channel switch / explicit
// clear). Async checks and downloads compare their captured generation and
// discard results that arrive after the reset, closing any native handle.
let updaterOperationGeneration = 0

/**
 * Close a signed-update handle once nothing refers to it. Each signed check
 * registers a Rust resource that stays in the webview until it is closed.
 */
function closeHandle(handle: Update | null): void {
  if (!handle) return
  Promise.resolve()
    .then(() => handle.close())
    .catch(() => {})
}

function closeIfUnused(handle: Update | null): void {
  if (
    !handle ||
    handle === pendingTauriUpdate ||
    handle === downloadedUpdate ||
    handle === downloadingUpdate
  ) {
    return
  }
  closeHandle(handle)
}

/**
 * Drop any downloaded (or partially downloaded) package reference. Used on
 * download/install failure so an unverified or incomplete package can never be
 * installed; the running old version stays untouched.
 */
function clearDownloadedHandle(): void {
  const previous = downloadedUpdate
  downloadedUpdate = null
  downloadedVersion = null
  if (previous && previous !== pendingTauriUpdate && previous !== downloadingUpdate) {
    closeIfUnused(previous)
  }
}
let pendingAurUpdate: UpdateInfo | null = null
let manualUpdateInfo: UpdateInfo | null = null
let autoUpdateEnabled = true
let lastCheckedAt: string | null = null
let downloadedVersion: string | null = null
let preparedUpdateVersion: string | null = null
let isManualUpdateMode = false
// Set by the store after querying the Rust portable-build detector. Portable
// zips have no NSIS install location: never download/install in-app over them.
// `unknown` is the conservative state when the probe failed/timed out: treat
// it like a manual update so a portable build can never receive the installer.
export type PortableInstallStatus = 'installed' | 'portable' | 'unknown'
let portableInstallStatus: PortableInstallStatus = 'installed'

export interface TauriUpdaterEventHandlers {
  onUpdateAvailable?: (update: Update) => void
  onDownloadProgress?: (progress: DownloadProgress) => void
  onUpdateDownloaded?: (update: Update) => void
  onError?: (error: string) => void
}

export function getUpdateMode(): UpdateMode {
  return UPDATE_MODE
}

export function isAurUpdateMode(): boolean {
  return UPDATE_MODE === 'aur'
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message
  }

  if (typeof error === 'string' && error.trim()) {
    return error
  }

  try {
    const serialized = JSON.stringify(error)
    if (serialized && serialized !== '{}') {
      return serialized
    }
  } catch {
    // Ignore serialization failures and use the fallback below.
  }

  return fallback
}

function createUpdaterCheckError(error: unknown, sourceUrl: string): Error {
  const details = getErrorMessage(error, 'Unknown updater error')
  return new Error(`Failed to check for updates from ${sourceUrl}: ${details}`)
}

async function syncRecoveryVersionMetadata(): Promise<string> {
  const currentVersion = await getVersion()
  await Promise.all([setAppVersion(currentVersion), setCurrentVersion(currentVersion)])
  return currentVersion
}

async function prepareUpdateRecovery(): Promise<IpcResult<void>> {
  let currentVersion: string

  try {
    currentVersion = await syncRecoveryVersionMetadata()
  } catch (error) {
    return {
      success: false,
      error: `Failed to determine current app version: ${getErrorMessage(error, 'Unknown error')}`,
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }

  const backupResult = await createBackup()
  if (!backupResult.success) {
    return {
      success: false,
      error: backupResult.error ?? 'Failed to create backup before update',
      code:
        backupResult.code === BackupErrorCodes.DISK_SPACE_ERROR
          ? UpdaterErrorCodes.DISK_SPACE_INSUFFICIENT
          : UpdaterErrorCodes.INSTALL_FAILED
    }
  }

  const preserveResult = await keepPreviousVersion(currentVersion)
  if (!preserveResult.success) {
    return {
      success: false,
      error: preserveResult.error ?? 'Failed to preserve current version before update',
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }

  return { success: true, data: undefined }
}

export function isUpdateAvailable(update: Update | null): update is Update {
  return Boolean(update)
}

function notesI18nFromUpdate(update: Update): Record<string, string> | null {
  const metadata = update as unknown as {
    notesI18n?: unknown
    rawJson?: Record<string, unknown>
  }
  return normalizeNotesI18n(metadata.notesI18n ?? metadata.rawJson?.notes_i18n)
}

export function mapTauriUpdateToInfo(update: Update): UpdateInfo {
  return {
    version: update.version,
    releaseDate: update.date ?? new Date().toISOString(),
    releaseNotes: update.body ?? undefined,
    releaseNotesI18n: notesI18nFromUpdate(update),
    isSecurityUpdate: false,
    installMode: 'in-app'
  }
}

function mapDownloadEventToProgress(
  event: DownloadEvent,
  downloadedSoFar: number,
  totalBytes: number
): { progress: DownloadProgress; downloadedSoFar: number; totalBytes: number } {
  if (event.event === 'Started') {
    const total = event.data.contentLength ?? totalBytes
    return {
      progress: {
        bytesPerSecond: 0,
        percent: 0,
        transferred: 0,
        total
      },
      downloadedSoFar: 0,
      totalBytes: total
    }
  }

  if (event.event === 'Progress') {
    const nextDownloaded = downloadedSoFar + event.data.chunkLength
    const percent = totalBytes > 0 ? Math.min(100, (nextDownloaded / totalBytes) * 100) : 0

    return {
      progress: {
        bytesPerSecond: 0,
        percent,
        transferred: nextDownloaded,
        total: totalBytes
      },
      downloadedSoFar: nextDownloaded,
      totalBytes
    }
  }

  return {
    progress: {
      bytesPerSecond: 0,
      percent: 100,
      transferred: totalBytes,
      total: totalBytes
    },
    downloadedSoFar,
    totalBytes
  }
}

interface GitHubRelease {
  tag_name?: string
  name?: string
  body?: string
  html_url?: string
  published_at?: string
}

interface ParsedSemver {
  core: number[]
  prerelease: string[]
}

/**
 * Parse a normalized version into core numeric components (padded to 3) and a
 * dot-separated prerelease identifier list (empty when the version is a release).
 * The first `-` separates the prerelease from the core; build metadata (`+`)
 * is stripped upstream by `normalizeVersion`.
 */
function parseSemver(version: string): ParsedSemver {
  const dashIndex = version.indexOf('-')
  const coreStr = dashIndex === -1 ? version : version.slice(0, dashIndex)
  const preStr = dashIndex === -1 ? '' : version.slice(dashIndex + 1)
  const core = coreStr.split('.').map((part) => Number.parseInt(part, 10) || 0)
  while (core.length < 3) core.push(0)
  const prerelease = preStr ? preStr.split('.') : []
  return { core, prerelease }
}

function isNumericIdentifier(value: string): boolean {
  return value.length > 0 && /^\d+$/.test(value)
}

/**
 * Compare two prerelease identifier lists per SemVer 2.0 precedence:
 * numeric identifiers compare numerically and always precede alphanumeric ones;
 * alphanumeric identifiers compare lexically (ASCII); a smaller identifier
 * count precedes a larger one when all preceding identifiers are equal.
 */
function comparePrerelease(a: string[], b: string[]): number {
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ai = a[index]
    const bi = b[index]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const aNum = isNumericIdentifier(ai)
    const bNum = isNumericIdentifier(bi)
    if (aNum && bNum) {
      const diff = Number.parseInt(ai, 10) - Number.parseInt(bi, 10)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (ai < bi) {
      return -1
    } else if (ai > bi) {
      return 1
    }
  }
  return 0
}

/**
 * Normalize a version string for comparison: trim, strip the leading `v`, and
 * drop build metadata (`+...`). The prerelease segment (`-rc.1`, `-nightly.*`)
 * is preserved so SemVer prerelease precedence is honored across channels.
 */
export function normalizeVersion(version: string): string {
  const trimmed = version.trim().replace(/^v/i, '')
  return trimmed.split('+')[0] ?? trimmed
}

/**
 * Compare two versions with full SemVer 2.0 prerelease precedence.
 *
 * Core version components (major.minor.patch) are compared numerically first.
 * A release version (no prerelease) is always greater than one with a
 * prerelease (`0.5.0` > `0.5.0-rc.1`), and prerelease identifiers are compared
 * per SemVer rules. This guarantees `0.0.0-nightly.*` (core `0.0.0` + prerelease)
 * is less than any real release, so a nightly user that later switches to
 * Stable is always offered the stable build.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(normalizeVersion(a))
  const pb = parseSemver(normalizeVersion(b))

  for (let index = 0; index < 3; index += 1) {
    const diff = pa.core[index] - pb.core[index]
    if (diff !== 0) return diff
  }

  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && bHasPre) return 1
  if (aHasPre && !bHasPre) return -1
  if (aHasPre && bHasPre) return comparePrerelease(pa.prerelease, pb.prerelease)
  return 0
}

function mapGitHubReleaseToInfo(release: GitHubRelease): UpdateInfo {
  const version = normalizeVersion(release.tag_name ?? release.name ?? '')
  return {
    version,
    releaseDate: release.published_at ?? new Date().toISOString(),
    releaseNotes: release.body ?? undefined,
    releaseNotesI18n: null,
    isSecurityUpdate: false,
    downloadUrl: release.html_url
  }
}

async function checkAurUpdate(): Promise<UpdateInfo | null> {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => {
    controller.abort()
  }, AUR_UPDATE_CHECK_TIMEOUT_MS)

  const [currentVersion, response] = await Promise.all([
    getVersion(),
    fetch(UPSTREAM_LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json'
      },
      signal: controller.signal
    })
  ]).finally(() => {
    window.clearTimeout(timeoutId)
  })

  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status}`)
  }

  const release = (await response.json()) as GitHubRelease
  const latestVersion = normalizeVersion(release.tag_name ?? release.name ?? '')

  if (!latestVersion) {
    throw new Error('Latest release has no version tag')
  }

  return compareVersions(latestVersion, currentVersion) > 0 ? mapGitHubReleaseToInfo(release) : null
}

interface ChannelManifest {
  version?: string
  notes?: string
  notes_i18n?: unknown
  pub_date?: string
  platforms?: Record<string, unknown>
}

async function fetchChannelManifest(channel: UpdateChannel): Promise<ChannelManifest> {
  const result = await invoke<IpcResult<unknown>>('updater_fetch_channel_manifest', { channel })
  if (!result.success) {
    throw new Error(result.error)
  }
  const body = result.data
  if (typeof body !== 'object' || body === null) {
    throw new Error('Channel manifest is not a JSON object')
  }
  const manifest = body as ChannelManifest
  if (manifest.version !== undefined && typeof manifest.version !== 'string') {
    throw new Error('Channel manifest `version` is not a string')
  }
  return manifest
}

/**
 * Manual channel check, the fallback when Nightly's signed check fails. Fetch
 * the per-channel manifest, compare against the current app version with
 * SemVer prerelease precedence, and offer the channel's GitHub release page
 * (`installMode: 'manual'`) instead of a signed in-app install.
 *
 * On manifest fetch failure (404 / network) the call throws so the store
 * surfaces the error and the periodic retry re-attempts next cycle.
 */
async function checkChannelUpdate(channel: UpdateChannel): Promise<UpdateInfo | null> {
  let manifest: ChannelManifest
  try {
    manifest = await fetchChannelManifest(channel)
  } catch (error) {
    lastCheckedAt = new Date().toISOString()
    throw createUpdaterCheckError(error, getChannelManifestUrl(channel))
  }

  const latestVersion = normalizeVersion(manifest.version ?? '')
  let updateInfo: UpdateInfo | null = null

  if (latestVersion) {
    const currentVersion = await getVersion()
    if (compareVersions(latestVersion, currentVersion) > 0) {
      updateInfo = {
        version: latestVersion,
        // Use the manifest's actual pub_date; do NOT fabricate a "now"
        // timestamp for a stale/undated manifest (it would masquerade as
        // just-published). Omit when the manifest lacks pub_date.
        releaseDate: manifest.pub_date,
        releaseNotes: manifest.notes ?? undefined,
        releaseNotesI18n: normalizeNotesI18n(manifest.notes_i18n),
        isSecurityUpdate: false,
        downloadUrl: getChannelReleasePageUrl(channel),
        installMode: 'manual'
      }
    }
  }

  pendingTauriUpdate = null
  isManualUpdateMode = updateInfo !== null
  manualUpdateInfo = updateInfo
  downloadedVersion = null
  preparedUpdateVersion = null
  lastCheckedAt = new Date().toISOString()
  return updateInfo
}

/**
 * Store a signed plugin `Update` (or its absence) as the pending update. The
 * already-downloaded instance (and its in-memory bytes) survives a periodic
 * re-check that returns the same version; otherwise it is dropped so a newer
 * version is re-downloaded before install.
 */
function adoptSignedUpdate(update: Update | null): UpdateInfo | null {
  const previousPending = pendingTauriUpdate
  const previousDownloaded = downloadedUpdate
  pendingTauriUpdate = update
  isManualUpdateMode = false
  manualUpdateInfo = null
  downloadedVersion = update && downloadedVersion === update.version ? downloadedVersion : null
  downloadedUpdate =
    update && downloadedUpdate && downloadedUpdate.version === update.version
      ? downloadedUpdate
      : null
  preparedUpdateVersion =
    update && preparedUpdateVersion === update.version ? preparedUpdateVersion : null
  lastCheckedAt = new Date().toISOString()
  closeIfUnused(previousPending)
  if (previousDownloaded !== previousPending) closeIfUnused(previousDownloaded)
  return update ? mapTauriUpdateToInfo(update) : null
}

type SignedUpdateMetadata = ConstructorParameters<typeof Update>[0] & {
  notesI18n?: Record<string, string> | null
}

const PORTABLE_PROBE_TIMEOUT_MS = 5000

/**
 * Probe the Rust portable-build detector. Any IPC error, malformed response or
 * timeout resolves to `unknown` (never `installed`): failing closed keeps a
 * portable zip from ever being offered the in-app NSIS installer.
 */
async function probePortableInstall(): Promise<PortableInstallStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      invoke<IpcResult<boolean>>('updater_is_portable_install'),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('portable install probe timed out')),
          PORTABLE_PROBE_TIMEOUT_MS
        )
      })
    ])
    if (
      !result ||
      typeof result !== 'object' ||
      result.success !== true ||
      typeof result.data !== 'boolean'
    ) {
      return 'unknown'
    }
    return result.data ? 'portable' : 'installed'
  } catch {
    return 'unknown'
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Resolve the portable-install status. `null` means the probe failed/timed out
 * and callers must conservatively fall back to manual updates.
 */
export async function isPortableInstall(): Promise<boolean | null> {
  const status = await probePortableInstall()
  return status === 'unknown' ? null : status === 'portable'
}

export function setPortableInstallStatus(status: PortableInstallStatus): void {
  portableInstallStatus = status
}

export function setPortableInstallMode(enabled: boolean): void {
  portableInstallStatus = enabled ? 'portable' : 'installed'
}

export function isPortableInstallMode(): boolean {
  return portableInstallStatus === 'portable'
}

export function getPortableInstallStatus(): PortableInstallStatus {
  return portableInstallStatus
}

/**
 * Reconcile a pending-install marker from a previous launch. Returns the
 * target version when the running app is still older (installer was denied,
 * cancelled or failed), after clearing the marker; clears silently when the
 * app reached/passed the target version or when no marker exists.
 */
export async function reconcilePendingUpdateInstall(): Promise<string | null> {
  const pending = readPendingUpdateInstall()
  if (!pending) return null
  try {
    const currentVersion = await getVersion()
    if (compareVersions(currentVersion, pending.targetVersion) >= 0) {
      clearPendingUpdateInstall()
      return null
    }
  } catch {
    // If the version cannot be read, keep the marker until a later launch
    // rather than claiming the install failed.
    return null
  }
  clearPendingUpdateInstall()
  return pending.targetVersion
}

export async function resolvePortableDownloadUrl(version: string): Promise<string> {
  try {
    const result = await invoke<IpcResult<string>>('updater_resolve_portable_download_url', {
      version
    })
    if (result.success && typeof result.data === 'string' && result.data.trim()) {
      return result.data
    }
  } catch {
    // Fall back to the R2 URL below; openPortableDownload also falls back to
    // GitHub if opening the primary URL itself fails.
  }
  return getPortableDownloadUrl(version)
}

async function openPortableDownload(version: string): Promise<void> {
  const url = await resolvePortableDownloadUrl(version)
  try {
    await openUrl(url)
  } catch (error) {
    logUpdater(
      'warn',
      `could not open portable download URL ${url} (${getErrorMessage(error, 'Unknown error')}); trying GitHub fallback`
    )
    await openUrl(getPortableDownloadFallbackUrl(version))
  }
}

/** Open the channel's Release download page for a manual/fallback update. */
export async function openManualDownloadPage(
  channel: UpdateChannel = DEFAULT_UPDATE_CHANNEL
): Promise<void> {
  await openUrl(getChannelReleasePageUrl(channel))
}

/**
 * Signed in-app check for a non-stable channel. The Rust command runs the
 * updater plugin against the channel's own manifest (same pubkey) and
 * registers the plugin `Update` resource, so download/install/relaunch reuse
 * the exact stable path. Any check failure (missing or invalid manifest, no
 * entry for this platform) falls back to the manual release-page flow.
 */
async function checkSignedChannelUpdate(
  channel: UpdateChannel,
  generation: number
): Promise<UpdateInfo | null> {
  let metadata: SignedUpdateMetadata | null
  try {
    metadata = await invoke<SignedUpdateMetadata | null>('updater_check_channel', { channel })
  } catch {
    if (generation !== updaterOperationGeneration) return null
    // Logged durably by the Rust command (`[updater] signed channel check failed`).
    return checkChannelUpdate(channel)
  }
  if (generation !== updaterOperationGeneration) {
    if (metadata) closeHandle(new Update(metadata))
    return null
  }
  if (metadata?.notesI18n && !metadata.rawJson?.notes_i18n) {
    metadata = {
      ...metadata,
      rawJson: { ...(metadata.rawJson ?? {}), notes_i18n: metadata.notesI18n }
    }
  }
  return adoptSignedUpdate(metadata ? new Update(metadata) : null)
}

function isManifestFallbackError(errorMessage: string): boolean {
  const lower = errorMessage.toLowerCase()
  return (
    errorMessage.includes('valid release JSON') ||
    errorMessage.includes('Could not fetch') ||
    errorMessage.includes('404') ||
    lower.includes('expected value') ||
    lower.includes('eof while parsing') ||
    lower.includes('trailing characters') ||
    lower.includes('invalid type') ||
    lower.includes('error decoding response body') ||
    lower.includes('failed to deserialize') ||
    lower.includes('not found on the response') ||
    lower.includes('was not found') ||
    lower.includes('targetsnotfound') ||
    lower.includes('did not find a release')
  )
}

export async function checkForUpdates(
  channel: UpdateChannel = DEFAULT_UPDATE_CHANNEL
): Promise<UpdateInfo | null> {
  const generation = updaterOperationGeneration
  // AUR mode is orthogonal to the channel preference: AUR users update via yay,
  // so the channel selection does not redirect their check.
  if (isAurUpdateMode()) {
    try {
      const update = await checkAurUpdate()
      if (generation !== updaterOperationGeneration) return null
      pendingAurUpdate = update
      lastCheckedAt = new Date().toISOString()
      return update
    } catch (error) {
      lastCheckedAt = new Date().toISOString()
      throw createUpdaterCheckError(error, UPSTREAM_LATEST_RELEASE_URL)
    }
  }

  if (channel === 'nightly') {
    return checkSignedChannelUpdate(channel, generation)
  }

  // Stable: reuse the signed `@tauri-apps/plugin-updater` `check()` flow so the
  // existing signed download/install path and its backward compatibility are
  // preserved (the plugin endpoint resolves to the stable manifest alias).
  try {
    const update = await check()
    if (generation !== updaterOperationGeneration) {
      closeHandle(update)
      return null
    }
    return adoptSignedUpdate(update)
  } catch (error) {
    lastCheckedAt = new Date().toISOString()
    if (generation !== updaterOperationGeneration) return null

    const errorMsg = getErrorMessage(error, '')
    // R2 primary can return 200 with HTML/an invalid body, or a manifest whose
    // platform entry is missing. Fall back to the GitHub release metadata so
    // the user can still get the update instead of hitting a dead end.
    if (isManifestFallbackError(errorMsg)) {
      try {
        const fallback = await checkGitHubFallback()
        if (generation !== updaterOperationGeneration) return null
        if (fallback) {
          const manualFallback: UpdateInfo = { ...fallback, installMode: 'manual' }
          isManualUpdateMode = true
          manualUpdateInfo = manualFallback
          pendingTauriUpdate = null
          return manualFallback
        }
        return null
      } catch (fallbackError) {
        throw createUpdaterCheckError(fallbackError, UPSTREAM_LATEST_RELEASE_URL)
      }
    }

    throw createUpdaterCheckError(error, STABLE_UPDATE_MANIFEST_URL)
  }
}

async function checkGitHubFallback(): Promise<UpdateInfo | null> {
  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => {
    controller.abort()
  }, AUR_UPDATE_CHECK_TIMEOUT_MS)

  const [currentVersion, response] = await Promise.all([
    getVersion(),
    fetch(UPSTREAM_LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json'
      },
      signal: controller.signal
    })
  ]).finally(() => {
    window.clearTimeout(timeoutId)
  })

  if (!response.ok) {
    throw new Error(`GitHub returned HTTP ${response.status}`)
  }

  const release = (await response.json()) as GitHubRelease
  const latestVersion = normalizeVersion(release.tag_name ?? release.name ?? '')

  if (!latestVersion) {
    throw new Error('Latest release has no version tag')
  }

  return compareVersions(latestVersion, currentVersion) > 0 ? mapGitHubReleaseToInfo(release) : null
}

function staleUpdateResult(): IpcResult<void> {
  return {
    success: false,
    error: 'Update was superseded by a newer update operation',
    code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
  }
}

async function openManualFallbackDownload(
  code: string = UpdaterErrorCodes.DOWNLOAD_FAILED
): Promise<IpcResult<void>> {
  const url = manualUpdateInfo?.downloadUrl ?? getChannelReleasePageUrl(DEFAULT_UPDATE_CHANNEL)
  try {
    await openUrl(url)
    return { success: true, data: undefined }
  } catch (error) {
    return {
      success: false,
      error: getErrorMessage(error, 'Failed to open the manual download page'),
      code
    }
  }
}

async function tryGitHubManualFallback(targetVersion: string): Promise<IpcResult<void> | null> {
  try {
    const fallback = await checkGitHubFallback()
    if (!fallback || normalizeVersion(fallback.version) !== normalizeVersion(targetVersion)) {
      return null
    }
    const manual: UpdateInfo = { ...fallback, installMode: 'manual' }
    await openUrl(manual.downloadUrl ?? getChannelReleasePageUrl(DEFAULT_UPDATE_CHANNEL))
    pendingTauriUpdate = null
    downloadedVersion = null
    preparedUpdateVersion = null
    isManualUpdateMode = true
    manualUpdateInfo = manual
    return { success: true, data: undefined }
  } catch (error) {
    logUpdater(
      'warn',
      `GitHub manual fallback unavailable: ${getErrorMessage(error, 'Unknown error')}`
    )
    return null
  }
}

/**
 * Download the pending signed update. A first download of a version runs the
 * pre-update backup before the package download; `onProgress` gets its first
 * (0%) event only once that preparation is over.
 */
export async function downloadUpdate(
  onProgress?: (progress: DownloadProgress) => void
): Promise<IpcResult<void>> {
  if (isAurUpdateMode()) {
    if (!pendingAurUpdate) {
      return {
        success: false,
        error: 'No update available to download',
        code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
      }
    }

    return {
      success: false,
      error: `AUR build cannot self-update. Update with: ${AUR_UPDATE_COMMAND}`,
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  // Portable zip builds must never run the in-app NSIS installer: open the
  // portable zip download instead (R2 mirror first, GitHub Releases fallback).
  if (portableInstallStatus === 'portable') {
    const portableVersion = pendingTauriUpdate?.version ?? manualUpdateInfo?.version ?? null
    if (portableVersion) {
      try {
        await openPortableDownload(portableVersion)
        return { success: true, data: undefined }
      } catch (error) {
        return {
          success: false,
          error: getErrorMessage(error, 'Failed to open the portable download page'),
          code: UpdaterErrorCodes.DOWNLOAD_FAILED
        }
      }
    }
  }

  // Probe failed/timed out: conservatively treat as a manual update rather
  // than letting an unknown install reach the in-app installer.
  if (portableInstallStatus === 'unknown') {
    return openManualFallbackDownload()
  }

  if (isManualUpdateMode && manualUpdateInfo) {
    await openUrl(manualUpdateInfo.downloadUrl ?? UPSTREAM_LATEST_RELEASE_URL)
    return { success: true, data: undefined }
  }

  if (!pendingTauriUpdate) {
    return {
      success: false,
      error: 'No update available to download',
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  // Capture the handle before any await: a concurrent periodic checkForUpdates()
  // can reassign the module-scoped pendingTauriUpdate mid-download, which would
  // otherwise make the post-await assignments point at the wrong Update.
  const updateHandle = pendingTauriUpdate
  const generation = updaterOperationGeneration
  downloadingUpdate = updateHandle
  const isStale = (): boolean => generation !== updaterOperationGeneration

  try {
    const updateVersion = updateHandle.version

    if (preparedUpdateVersion !== updateVersion) {
      logUpdater('info', `backing up app data before downloading ${updateVersion}`)
      const preparationStartedAt = Date.now()
      const preparationResult = await prepareUpdateRecovery()
      if (isStale()) {
        return staleUpdateResult()
      }
      if (!preparationResult.success) {
        logUpdater('error', `update preparation failed: ${preparationResult.error}`)
        return preparationResult
      }
      logUpdater('info', `backup finished in ${Date.now() - preparationStartedAt} ms`)
      preparedUpdateVersion = updateVersion
    }

    let downloadedSoFar = 0
    let totalBytes = 0

    // The first progress event marks the end of preparation: the package
    // download starts now.
    if (onProgress) {
      onProgress({
        bytesPerSecond: 0,
        percent: 0,
        transferred: 0,
        total: 0
      })
    }

    logUpdater('info', `downloading ${updateVersion}`)
    const downloadStartedAt = Date.now()
    await updateHandle.download(
      (event) => {
        if (isStale()) return
        const mapped = mapDownloadEventToProgress(event, downloadedSoFar, totalBytes)
        downloadedSoFar = mapped.downloadedSoFar
        totalBytes = mapped.totalBytes
        onProgress?.(mapped.progress)
      },
      { timeout: UPDATE_DOWNLOAD_TIMEOUT_MS }
    )
    logUpdater(
      'info',
      `downloaded ${updateVersion} (${downloadedSoFar} bytes) in ${Date.now() - downloadStartedAt} ms`
    )
    if (isStale()) {
      return staleUpdateResult()
    }

    downloadedUpdate = updateHandle
    downloadedVersion = updateVersion

    return { success: true, data: undefined }
  } catch (error) {
    // Network interruption, bad signature, etc.: drop any downloaded handle so
    // installAndRestart can never consume an unverified/incomplete package.
    clearDownloadedHandle()
    if (isStale()) {
      return staleUpdateResult()
    }
    const message = getErrorMessage(error, 'Failed to download update')
    logUpdater('error', `download failed: ${message}`)
    // The R2 package asset failed even though its manifest was valid. Try the
    // GitHub release for the SAME target version and fall back to the verified
    // manual download flow instead of dead-ending the update.
    const fallback = await tryGitHubManualFallback(updateHandle.version)
    if (fallback) {
      return fallback
    }
    return {
      success: false,
      error: message,
      code: UpdaterErrorCodes.DOWNLOAD_FAILED
    }
  } finally {
    if (downloadingUpdate === updateHandle) downloadingUpdate = null
    // A re-check may have superseded this handle while it downloaded.
    closeIfUnused(updateHandle)
  }
}

export async function installAndRestart(): Promise<IpcResult<void>> {
  if (isAurUpdateMode()) {
    return {
      success: false,
      error: `AUR build cannot self-install updates. Update with: ${AUR_UPDATE_COMMAND}`,
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  // Re-probe the portable state immediately before installing: a probe that
  // failed at startup (or a zip unpacked over an install) must never let the
  // in-app NSIS installer run over a portable build.
  const probedPortableStatus = await probePortableInstall()
  portableInstallStatus = probedPortableStatus
  const portableStatus = probedPortableStatus

  if (portableStatus === 'portable') {
    const portableVersion = pendingTauriUpdate?.version ?? manualUpdateInfo?.version ?? null
    if (portableVersion) {
      try {
        await openPortableDownload(portableVersion)
        return { success: true, data: undefined }
      } catch (error) {
        return {
          success: false,
          error: getErrorMessage(error, 'Failed to open the portable download page'),
          code: UpdaterErrorCodes.INSTALL_FAILED
        }
      }
    }
  }

  if (portableStatus === 'unknown') {
    return openManualFallbackDownload(UpdaterErrorCodes.INSTALL_FAILED)
  }

  if (isManualUpdateMode && manualUpdateInfo) {
    await openUrl(manualUpdateInfo.downloadUrl ?? UPSTREAM_LATEST_RELEASE_URL)
    return { success: true, data: undefined }
  }

  if (
    !pendingTauriUpdate ||
    downloadedVersion !== pendingTauriUpdate.version ||
    !downloadedUpdate
  ) {
    return {
      success: false,
      error: 'No downloaded update ready to install',
      code: UpdaterErrorCodes.UPDATE_NOT_AVAILABLE
    }
  }

  const targetVersion = downloadedUpdate.version
  try {
    // Persist the target version right before the installer launches so the
    // next startup can reconcile whether the install actually took effect.
    recordPendingUpdateInstall(targetVersion)
    // Apply the already-downloaded package, then restart into the new version.
    // Split from download so the app is never force-restarted during download.
    await downloadedUpdate.install()
    await relaunch()
    return { success: true, data: undefined }
  } catch (error) {
    // Install/relaunch failed in this process: the marker is not needed.
    clearPendingUpdateInstall()
    // Install/relaunch failed: drop the staged package so a retry downloads
    // and verifies again instead of reusing a potentially broken package.
    clearDownloadedHandle()
    return {
      success: false,
      error: getErrorMessage(error, 'Failed to install and restart after update'),
      code: UpdaterErrorCodes.INSTALL_FAILED
    }
  }
}

/**
 * Whether `version` is the pending signed update and its package is already
 * downloaded, so it can be installed without downloading again. A re-check that
 * returns the same version keeps the downloaded package (see adoptSignedUpdate).
 */
export function isUpdateDownloaded(version: string): boolean {
  return (
    !isAurUpdateMode() &&
    portableInstallStatus === 'installed' &&
    !isManualUpdateMode &&
    pendingTauriUpdate !== null &&
    pendingTauriUpdate.version === version &&
    downloadedUpdate !== null &&
    downloadedVersion === version
  )
}

export async function getUpdaterState(): Promise<IpcResult<UpdateState>> {
  const updateAvailable = isAurUpdateMode()
    ? pendingAurUpdate !== null
    : pendingTauriUpdate !== null || isManualUpdateMode
  const version = isAurUpdateMode()
    ? (pendingAurUpdate?.version ?? null)
    : (pendingTauriUpdate?.version ?? manualUpdateInfo?.version ?? null)
  const downloaded = isAurUpdateMode()
    ? false
    : portableInstallStatus === 'installed' &&
      !isManualUpdateMode &&
      pendingTauriUpdate !== null &&
      downloadedVersion === pendingTauriUpdate.version

  return {
    success: true,
    data: {
      updateAvailable,
      downloaded,
      version,
      isChecking: false,
      isDownloading: false,
      downloadProgress: null,
      error: null,
      lastChecked: lastCheckedAt,
      isManualUpdateMode:
        !isAurUpdateMode() &&
        (isManualUpdateMode ||
          (portableInstallStatus !== 'installed' &&
            (pendingTauriUpdate !== null || manualUpdateInfo !== null)))
    }
  }
}

export async function setAutoUpdateEnabled(enabled: boolean): Promise<IpcResult<void>> {
  autoUpdateEnabled = enabled
  return { success: true, data: undefined }
}

export async function getAutoUpdateEnabled(): Promise<IpcResult<boolean>> {
  return { success: true, data: autoUpdateEnabled }
}

export function registerUpdateEventHandlers(handlers: TauriUpdaterEventHandlers): () => void {
  void syncRecoveryVersionMetadata().catch((error) => {
    handlers.onError?.(
      `Failed to initialize updater recovery metadata: ${getErrorMessage(error, 'Unknown error')}`
    )
  })

  return () => {
    // no-op cleanup
  }
}

export async function clearPendingUpdate(): Promise<void> {
  updaterOperationGeneration += 1
  const handles = [pendingTauriUpdate, downloadedUpdate].filter(
    (handle, index, all): handle is Update =>
      handle !== null && handle !== downloadingUpdate && all.indexOf(handle) === index
  )
  pendingTauriUpdate = null
  downloadedUpdate = null
  pendingAurUpdate = null
  manualUpdateInfo = null
  downloadedVersion = null
  preparedUpdateVersion = null
  isManualUpdateMode = false
  // Every signed check registers a Rust resource; close the ones that the
  // reset just dropped instead of leaking them until the webview exits.
  for (const handle of handles) closeHandle(handle)
}

export function _resetUpdaterStateForTesting(): void {
  updaterOperationGeneration += 1
  downloadingUpdate = null
  pendingTauriUpdate = null
  downloadedUpdate = null
  pendingAurUpdate = null
  manualUpdateInfo = null
  downloadedVersion = null
  preparedUpdateVersion = null
  lastCheckedAt = null
  autoUpdateEnabled = true
  isManualUpdateMode = false
  portableInstallStatus = 'installed'
  clearPendingUpdateInstall()
}

export function isInManualUpdateMode(): boolean {
  return !isAurUpdateMode() && isManualUpdateMode
}
