#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const requiredPlatformKeys = [
  'windows-x86_64',
  'windows-x86_64-msi',
  'windows-x86_64-nsis',
  'linux-x86_64',
  'linux-x86_64-appimage',
  'linux-x86_64-deb',
  'linux-x86_64-rpm',
  'darwin-aarch64',
  'darwin-aarch64-app',
  'darwin-x86_64',
  'darwin-x86_64-app',
  // Standalone `troupe-server` binaries (linux x64 and arm64). Each channel's
  // manifest covers both the desktop targets and both server targets so a
  // single manifest drives both updaters.
  'linux-x86_64-server',
  'linux-aarch64-server'
]

function assertNonEmptyString(value, description) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${description} must be a nonempty string`)
  }
}

// Updater platform keys each `--platforms` selector must produce. A preview
// release that only builds Windows x64 does not have to fabricate entries for
// platforms it never built.
export const platformSelectionKeys = {
  'windows-x64': ['windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']
}

function selectRequiredPlatformKeys(channel, platformSelection) {
  if (platformSelection !== undefined) {
    if (!Array.isArray(platformSelection) || platformSelection.length === 0) {
      throw new Error('platforms must be a nonempty list of platform names')
    }
    const keys = []
    for (const platform of platformSelection) {
      assertNonEmptyString(platform, 'platform name')
      const mapped = platformSelectionKeys[platform]
      if (!mapped) {
        throw new Error(`Unsupported platform selector: ${platform}`)
      }
      for (const key of mapped) {
        if (!keys.includes(key)) keys.push(key)
      }
    }
    return keys
  }
  return channel === 'nightly'
    ? requiredPlatformKeys.filter((key) => key !== 'windows-x86_64-msi')
    : requiredPlatformKeys
}

function assertPlainObject(value, description) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${description} must be an object`)
  }
}

function assertStringArray(value, description) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry === '')) {
    throw new Error(`${description} must be an array of nonempty strings`)
  }
}

/**
 * Validate the optional `notes_i18n` map written into update manifests. Both
 * supported UI languages must be present and nonempty so the renderer can
 * switch languages locally without falling back mid-release.
 */
export function validateLocalizedNotes(value, description = 'Localized release notes') {
  assertPlainObject(value, description)
  const localized = {}
  for (const locale of ['zh-CN', 'en']) {
    const text = value[locale]
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`${description} ${locale} must be a nonempty string`)
    }
    localized[locale] = text.trim()
  }
  return localized
}

function releaseUrlAssetName(url, tag, description) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${description} must be a valid URL`)
  }
  // The TrellisStudio repo is the only accepted origin; the legacy
  // `gnoviawan/termul` path 0.4.x servers used is gone.
  const expectedPrefix = `/Kelia373/TrellisStudio/releases/download/${encodeURIComponent(tag)}/`
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'github.com' ||
    !parsed.pathname.startsWith(expectedPrefix)
  ) {
    throw new Error(
      `${description} must target the current ${tag} GitHub release under https://github.com/Kelia373/TrellisStudio/`
    )
  }
  const encodedName = parsed.pathname.slice(expectedPrefix.length)
  if (!encodedName || encodedName.includes('/')) {
    throw new Error(`${description} must identify one release asset`)
  }
  try {
    return decodeURIComponent(encodedName)
  } catch {
    throw new Error(`${description} contains an invalid encoded asset name`)
  }
}

// The public Cloudflare R2 mirror that serves the same signed assets for fast
// downloads in mainland China. Only this HTTPS origin and release layout is a
// valid R2 manifest target.
export const R2_PUBLIC_ORIGIN = 'https://dl.marginworks.org'
export const R2_PUBLIC_RELEASE_PREFIX = '/trellis/releases/'

function normalizeR2BaseUrl(baseUrl, version) {
  assertNonEmptyString(baseUrl, 'R2 base URL')
  let parsed
  try {
    parsed = new URL(baseUrl)
  } catch {
    throw new Error('R2 base URL must be a valid URL')
  }
  const expectedPath = `${R2_PUBLIC_RELEASE_PREFIX}${encodeURIComponent(version)}/`
  const normalizedPath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'dl.marginworks.org' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    normalizedPath !== expectedPath
  ) {
    throw new Error(`R2 base URL must be ${R2_PUBLIC_ORIGIN}${expectedPath} for version ${version}`)
  }
  return `${parsed.origin}${normalizedPath}`
}

function r2ReleaseUrlAssetName(url, baseUrl, description) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`${description} must be a valid URL`)
  }
  const base = new URL(baseUrl)
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'dl.marginworks.org' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !parsed.pathname.startsWith(base.pathname)
  ) {
    throw new Error(`${description} must target the R2 mirror under ${baseUrl}`)
  }
  const encodedName = parsed.pathname.slice(base.pathname.length)
  if (!encodedName || encodedName.includes('/')) {
    throw new Error(`${description} must identify one R2 release asset`)
  }
  let assetName
  try {
    assetName = decodeURIComponent(encodedName)
  } catch {
    throw new Error(`${description} contains an invalid encoded asset name`)
  }
  if (basename(assetName) !== assetName) {
    throw new Error(`${description} asset name must not contain a path`)
  }
  return assetName
}

/**
 * Build the R2-specific manifest from the already-validated GitHub manifest.
 * Every platform URL is rewritten to
 * `https://dl.marginworks.org/trellis/releases/<version>/<assetName>` and
 * revalidated against the collected asset list so the mirror manifest can
 * never point at a file that is not part of this release. `signature`,
 * `version`, `notes`, and `pub_date` are preserved unchanged.
 */
export function buildR2Manifest({ manifest, version, baseUrl, assetNames, releaseTag }) {
  assertPlainObject(manifest, 'Merged updater manifest')
  assertNonEmptyString(version, 'version')
  if (manifest.version !== version) {
    throw new Error(
      `Updater manifest version mismatch: has ${String(manifest.version)}, expected ${version}`
    )
  }
  if (typeof manifest.notes !== 'string') throw new Error('notes must be a string')
  assertNonEmptyString(manifest.pub_date, 'pub_date')
  assertPlainObject(manifest.platforms, 'Merged updater manifest platforms')
  if (!assetNames || typeof assetNames[Symbol.iterator] !== 'function') {
    throw new Error('Collected asset names are required to build the R2 manifest')
  }
  const collected = new Set(assetNames)
  const normalizedBaseUrl = normalizeR2BaseUrl(baseUrl, version)
  const platforms = {}
  for (const [key, record] of Object.entries(manifest.platforms)) {
    assertPlainObject(record, `Updater record ${key}`)
    assertNonEmptyString(record.url, `Updater record ${key} url`)
    assertNonEmptyString(record.signature, `Updater record ${key} signature`)
    const assetName = releaseUrlAssetName(
      record.url.trim(),
      releaseTag,
      `Updater record ${key} url`
    )
    if (!collected.has(assetName)) {
      throw new Error(`R2 updater record ${key} references uncollected release asset ${assetName}`)
    }
    if (!collected.has(`${assetName}.sig`)) {
      throw new Error(
        `R2 updater record ${key} is missing collected signature asset ${assetName}.sig`
      )
    }
    const url = `${normalizedBaseUrl}${encodeURIComponent(assetName)}`
    const validatedName = r2ReleaseUrlAssetName(
      url,
      normalizedBaseUrl,
      `R2 updater record ${key} url`
    )
    if (validatedName !== assetName || !collected.has(validatedName)) {
      throw new Error(
        `R2 updater record ${key} references uncollected release asset ${validatedName}`
      )
    }
    platforms[key] = { url, signature: record.signature.trim() }
  }
  const r2Manifest = {
    version,
    notes: manifest.notes,
    pub_date: manifest.pub_date,
    platforms
  }
  if (manifest.notes_i18n !== undefined) {
    r2Manifest.notes_i18n = validateLocalizedNotes(
      manifest.notes_i18n,
      'Merged updater manifest notes_i18n'
    )
  }
  return r2Manifest
}

/**
 * Resolve the GitHub release tag the channel's assets live under.
 *
 * Stable assets live under the versioned tag (`v<version>`). Nightly
 * assets live under the moving `nightly` tag regardless of the synthesized
 * `0.0.0-nightly.*` version, so the URL validator must use `nightly` as the
 * tag prefix for that channel. An explicit `tag` override wins.
 */
function resolveReleaseTag(channel, tag, version) {
  if (tag) return tag
  if (channel === 'nightly') return 'nightly'
  return `v${version}`
}

export async function mergeUpdaterManifests({
  inputPaths,
  outputPath,
  version,
  notes,
  localizedNotes,
  pubDate,
  channel = 'stable',
  tag,
  platforms: platformSelection,
  r2BaseUrl,
  r2OutputPath
}) {
  assertNonEmptyString(version, 'version')
  assertNonEmptyString(pubDate, 'pub_date')
  if (typeof notes !== 'string') throw new Error('notes must be a string')
  const validatedLocalizedNotes =
    localizedNotes === undefined
      ? undefined
      : validateLocalizedNotes(localizedNotes, 'Localized release notes')
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('At least one updater manifest is required')
  }
  if ((r2BaseUrl === undefined) !== (r2OutputPath === undefined)) {
    throw new Error('r2BaseUrl and r2OutputPath must be provided together')
  }
  if (r2OutputPath !== undefined) {
    assertNonEmptyString(r2OutputPath, 'r2OutputPath')
    if (resolve(r2OutputPath) === resolve(outputPath)) {
      throw new Error('r2OutputPath must differ from outputPath')
    }
  }

  const releaseTag = resolveReleaseTag(channel, tag, version)
  const platforms = {}
  const collectedAssets = new Set()
  for (const inputPath of inputPaths) {
    const manifest = JSON.parse(await readFile(inputPath, 'utf8'))
    assertPlainObject(manifest, `Updater manifest ${inputPath}`)
    if (manifest.version !== version) {
      throw new Error(
        `Updater manifest version mismatch: ${inputPath} has ${String(manifest.version)}, expected ${version}`
      )
    }
    assertStringArray(manifest.assetNames, `Updater manifest assetNames in ${inputPath}`)
    const assetNames = new Set(manifest.assetNames)
    for (const name of manifest.assetNames) collectedAssets.add(name)
    assertPlainObject(manifest.platforms, `Updater manifest platforms in ${inputPath}`)

    for (const [key, record] of Object.entries(manifest.platforms)) {
      assertPlainObject(record, `Updater record ${key} in ${inputPath}`)
      assertNonEmptyString(record.url, `Updater record ${key} url`)
      assertNonEmptyString(record.signature, `Updater record ${key} signature`)
      const normalized = { url: record.url.trim(), signature: record.signature.trim() }
      const assetName = releaseUrlAssetName(normalized.url, releaseTag, `Updater record ${key} url`)
      if (!assetNames.has(assetName)) {
        throw new Error(`Updater record ${key} references uncollected release asset ${assetName}`)
      }
      if (!assetNames.has(`${assetName}.sig`)) {
        throw new Error(
          `Updater record ${key} is missing collected signature asset ${assetName}.sig`
        )
      }
      if (basename(assetName) !== assetName) {
        throw new Error(`Updater record ${key} asset name must not contain a path`)
      }
      if (platforms[key]) {
        if (
          platforms[key].url !== normalized.url ||
          platforms[key].signature !== normalized.signature
        ) {
          throw new Error(`Conflicting duplicate updater record for ${key}`)
        }
        continue
      }
      platforms[key] = normalized
    }
  }

  const requiredKeys = selectRequiredPlatformKeys(channel, platformSelection)
  const missing = requiredKeys.filter((key) => !platforms[key])
  if (missing.length > 0) {
    throw new Error(`Missing required updater platforms: ${missing.join(', ')}`)
  }

  const output = {
    version,
    notes,
    ...(validatedLocalizedNotes !== undefined ? { notes_i18n: validatedLocalizedNotes } : {}),
    pub_date: pubDate,
    platforms
  }
  const r2Output =
    r2BaseUrl !== undefined
      ? buildR2Manifest({
          manifest: output,
          version,
          baseUrl: r2BaseUrl,
          assetNames: collectedAssets,
          releaseTag
        })
      : undefined

  // Only write after both manifests pass validation so a bad R2 base URL or
  // missing asset never leaves a half-written pair behind.
  await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`)
  if (r2Output !== undefined) {
    await writeFile(r2OutputPath, `${JSON.stringify(r2Output, null, 2)}\n`)
  }
  return output
}

async function runCli() {
  const argv = process.argv.slice(2)
  const options = {
    channel: undefined,
    tag: undefined,
    platforms: undefined,
    localizedNotesPath: undefined,
    r2BaseUrl: undefined,
    r2OutputPath: undefined
  }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--channel') {
      options.channel = argv[index + 1]
      index += 1
    } else if (arg === '--tag') {
      options.tag = argv[index + 1]
      index += 1
    } else if (arg === '--platforms') {
      options.platforms = (argv[index + 1] ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
      index += 1
    } else if (arg === '--localized-notes') {
      options.localizedNotesPath = argv[index + 1]
      index += 1
    } else if (arg === '--base-url') {
      options.r2BaseUrl = argv[index + 1]
      index += 1
    } else if (arg === '--r2-output') {
      options.r2OutputPath = argv[index + 1]
      index += 1
    } else {
      positional.push(arg)
    }
  }

  const [outputPath, version, notesPath, pubDate, ...inputPaths] = positional
  if (!outputPath || !version || !notesPath || !pubDate || inputPaths.length === 0) {
    throw new Error(
      'Usage: merge-updater-manifests.mjs [--channel <stable|nightly>] [--tag <tag>] [--platforms <csv>] [--localized-notes <json>] [--base-url <r2-release-base-url> --r2-output <r2-manifest>] <output> <version> <notes-file> <pub-date> <manifest> [manifest...]'
    )
  }
  let localizedNotes
  if (options.localizedNotesPath !== undefined) {
    assertNonEmptyString(options.localizedNotesPath, '--localized-notes path')
    let parsed
    try {
      parsed = JSON.parse(await readFile(options.localizedNotesPath, 'utf8'))
    } catch (error) {
      throw new Error(
        `Invalid localized release notes JSON in ${options.localizedNotesPath}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
    localizedNotes = validateLocalizedNotes(
      parsed,
      `Localized release notes ${options.localizedNotesPath}`
    )
  }
  await mergeUpdaterManifests({
    inputPaths,
    outputPath,
    version,
    notes: await readFile(notesPath, 'utf8'),
    localizedNotes,
    pubDate,
    channel: options.channel,
    tag: options.tag,
    platforms: options.platforms,
    r2BaseUrl: options.r2BaseUrl,
    r2OutputPath: options.r2OutputPath
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
