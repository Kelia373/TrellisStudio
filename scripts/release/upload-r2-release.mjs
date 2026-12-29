#!/usr/bin/env node

import { createHash, createHmac } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const DEFAULT_BUCKET = 'marginworks-dl'
export const DEFAULT_PREFIX = 'trellis'
export const PUBLIC_MIRROR_ORIGIN = 'https://dl.marginworks.org'
export const PUBLIC_MIRROR_BASE_URL = `${PUBLIC_MIRROR_ORIGIN}/${DEFAULT_PREFIX}/releases/`
export const RELEASE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
export const MANIFEST_CACHE_CONTROL = 'no-cache, max-age=0, must-revalidate'
export const MANIFEST_CONTENT_TYPE = 'application/json; charset=utf-8'
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex')
const R2_REGION = 'auto'
const R2_SERVICE = 's3'

function assertNonEmptyString(value, description) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${description} must be a nonempty string`)
  }
}

function assertPlainObject(value, description) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${description} must be an object`)
  }
}

function compareNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function validateVersion(version) {
  assertNonEmptyString(version, 'version')
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) || version.includes('..')) {
    throw new Error(`Invalid release version: ${version}`)
  }
  return version
}

export function normalizeBucket(bucket) {
  assertNonEmptyString(bucket, 'bucket')
  const trimmed = bucket.trim()
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(trimmed)) {
    throw new Error(`Invalid R2 bucket name: ${trimmed}`)
  }
  return trimmed
}

export function normalizePrefix(prefix) {
  assertNonEmptyString(prefix, 'prefix')
  const normalized = prefix.trim().replace(/^\/+|\/+$/g, '')
  if (
    !normalized ||
    normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Invalid R2 prefix: ${prefix}`)
  }
  return normalized
}

export function contentTypeFor(name) {
  const lower = name.toLowerCase()
  if (lower.endsWith('.json')) return MANIFEST_CONTENT_TYPE
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.sig') || lower.endsWith('.txt')) return 'text/plain; charset=utf-8'
  if (lower.endsWith('.dmg')) return 'application/x-apple-diskimage'
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'application/gzip'
  return 'application/octet-stream'
}

/**
 * Public mirror release base for the configured R2 prefix, e.g.
 * `https://dl.marginworks.org/<prefix>/releases/<version>/`.
 */
export function publicMirrorReleaseBaseUrl(version, prefix = DEFAULT_PREFIX) {
  const normalizedPrefix = normalizePrefix(prefix)
  return `${PUBLIC_MIRROR_ORIGIN}/${normalizedPrefix}/releases/${encodeURIComponent(validateVersion(version))}/`
}

/**
 * Validate that every platform URL in a manifest points at an asset we
 * actually collected for this version under the configured public mirror
 * prefix and release path.
 */
export function validateMirrorManifest(
  manifest,
  { label, version, collectedAssets, prefix = DEFAULT_PREFIX }
) {
  assertPlainObject(manifest, `${label} must be a JSON object`)
  if (manifest.version !== version) {
    throw new Error(
      `${label} version mismatch: has ${String(manifest.version)}, expected ${version}`
    )
  }
  assertPlainObject(manifest.platforms, `${label} platforms`)
  const entries = Object.entries(manifest.platforms)
  if (entries.length === 0) {
    throw new Error(`${label} has no platform entries`)
  }
  const baseUrl = publicMirrorReleaseBaseUrl(version, prefix)
  const base = new URL(baseUrl)
  for (const [key, record] of entries) {
    assertPlainObject(record, `${label} platform ${key}`)
    assertNonEmptyString(record.url, `${label} platform ${key} url`)
    assertNonEmptyString(record.signature, `${label} platform ${key} signature`)
    let parsed
    try {
      parsed = new URL(record.url.trim())
    } catch {
      throw new Error(`${label} platform ${key} url is not a valid URL`)
    }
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
      throw new Error(`${label} platform ${key} url must target ${baseUrl}`)
    }
    const encodedName = parsed.pathname.slice(base.pathname.length)
    if (!encodedName || encodedName.includes('/')) {
      throw new Error(`${label} platform ${key} url must identify one release asset`)
    }
    let assetName
    try {
      assetName = decodeURIComponent(encodedName)
    } catch {
      throw new Error(`${label} platform ${key} url contains an invalid encoded asset name`)
    }
    if (!collectedAssets.has(assetName)) {
      throw new Error(
        `${label} platform ${key} references asset not present in release assets: ${assetName}`
      )
    }
    if (!collectedAssets.has(`${assetName}.sig`)) {
      throw new Error(`${label} platform ${key} is missing signature asset ${assetName}.sig`)
    }
  }
}

/**
 * Build the ordered upload plan. Release assets are always first (sorted by
 * name for deterministic output) and the two moving manifests are always last.
 * Nothing here touches the network.
 */
export async function buildUploadPlan({
  assetsDir,
  version,
  latestStablePath,
  latestPath,
  bucket = DEFAULT_BUCKET,
  prefix = DEFAULT_PREFIX
}) {
  validateVersion(version)
  const normalizedBucket = normalizeBucket(bucket)
  const normalizedPrefix = normalizePrefix(prefix)

  let entries
  try {
    entries = await readdir(assetsDir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`Cannot read release assets directory ${assetsDir}: ${error.message}`)
  }
  const assetNames = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort(compareNames)
  if (assetNames.length === 0) {
    throw new Error(`No release assets found in ${assetsDir}`)
  }
  const collectedAssets = new Set(assetNames)

  const latestStableRaw = await readFile(latestStablePath, 'utf8')
  const latestRaw = await readFile(latestPath, 'utf8')
  let latestStableManifest
  let latestManifest
  try {
    latestStableManifest = JSON.parse(latestStableRaw)
  } catch (error) {
    throw new Error(`Invalid JSON in ${latestStablePath}: ${error.message}`)
  }
  try {
    latestManifest = JSON.parse(latestRaw)
  } catch (error) {
    throw new Error(`Invalid JSON in ${latestPath}: ${error.message}`)
  }
  validateMirrorManifest(latestStableManifest, {
    label: latestStablePath,
    version,
    collectedAssets,
    prefix: normalizedPrefix
  })
  validateMirrorManifest(latestManifest, {
    label: latestPath,
    version,
    collectedAssets,
    prefix: normalizedPrefix
  })

  const releaseKeyPrefix = `${normalizedPrefix}/releases/${version}/`
  const steps = []
  for (const name of assetNames) {
    const sourcePath = join(assetsDir, name)
    const info = await stat(sourcePath)
    if (!info.isFile() || info.size <= 0) {
      throw new Error(`Release asset is empty or not a regular file: ${sourcePath}`)
    }
    steps.push({
      kind: 'asset',
      bucket: normalizedBucket,
      key: `${releaseKeyPrefix}${name}`,
      sourcePath,
      size: info.size,
      contentType: contentTypeFor(name),
      cacheControl: RELEASE_CACHE_CONTROL
    })
  }

  // Moving manifests are uploaded strictly after every release asset.
  const manifestKeyPrefix = `${normalizedPrefix}/`
  steps.push({
    kind: 'manifest',
    bucket: normalizedBucket,
    key: `${manifestKeyPrefix}latest-stable.json`,
    sourcePath: latestStablePath,
    body: Buffer.from(latestStableRaw, 'utf8'),
    size: Buffer.byteLength(latestStableRaw, 'utf8'),
    contentType: MANIFEST_CONTENT_TYPE,
    cacheControl: MANIFEST_CACHE_CONTROL
  })
  steps.push({
    kind: 'manifest',
    bucket: normalizedBucket,
    key: `${manifestKeyPrefix}latest.json`,
    sourcePath: latestPath,
    body: Buffer.from(latestRaw, 'utf8'),
    size: Buffer.byteLength(latestRaw, 'utf8'),
    contentType: MANIFEST_CONTENT_TYPE,
    cacheControl: MANIFEST_CACHE_CONTROL
  })

  return steps
}

export function formatUploadPlan(
  plan,
  { bucket, prefix, endpoint = 'https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com', dryRun = false }
) {
  const assetCount = plan.filter((step) => step.kind === 'asset').length
  const manifestCount = plan.filter((step) => step.kind === 'manifest').length
  const lines = [
    `[upload-r2] ${dryRun ? 'dry-run (no network requests, no credentials required)' : 'upload'}`,
    `[upload-r2] bucket=${bucket} prefix=${prefix} endpoint=${endpoint}`,
    `[upload-r2] ordered plan (${plan.length} steps: ${assetCount} release asset(s) first, ${manifestCount} manifest(s) last):`
  ]
  plan.forEach((step, index) => {
    lines.push(
      `[upload-r2] ${index + 1}. PUT key=${step.key} size=${step.size} content-type=${step.contentType} cache-control=${step.cacheControl}`
    )
  })
  return lines.join('\n')
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data).digest()
}

function awsUriEncode(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

/**
 * Build a SigV4-signed S3 request for Cloudflare R2 (region `auto`, service
 * `s3`, path-style `https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`).
 * No AWS SDK dependency; uses Node/Bun built-in crypto.
 */
export function createR2Request({
  method,
  bucket,
  key,
  accountId,
  accessKeyId,
  secretAccessKey,
  body = Buffer.alloc(0),
  contentType,
  cacheControl,
  now = new Date()
}) {
  assertNonEmptyString(accountId, 'R2_ACCOUNT_ID')
  assertNonEmptyString(accessKeyId, 'R2_ACCESS_KEY_ID')
  assertNonEmptyString(secretAccessKey, 'R2_SECRET_ACCESS_KEY')
  if (!/^[A-Za-z0-9]+$/.test(accountId)) {
    throw new Error('R2_ACCOUNT_ID has an unexpected format')
  }
  const host = `${accountId}.r2.cloudflarestorage.com`
  const canonicalUri = `/${awsUriEncode(bucket)}/${key
    .split('/')
    .map((segment) => awsUriEncode(segment))
    .join('/')}`
  const url = `https://${host}${canonicalUri}`
  const amzDate = formatAmzDate(now)
  const dateStamp = amzDate.slice(0, 8)
  const bodyBytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
  const payloadHash =
    method === 'PUT'
      ? sha256Hex(bodyBytes)
      : method === 'HEAD' || method === 'GET'
        ? EMPTY_SHA256
        : sha256Hex(bodyBytes)

  const canonicalHeaderValues = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  }
  if (contentType) canonicalHeaderValues['content-type'] = contentType
  const signedHeaderNames = Object.keys(canonicalHeaderValues).sort(compareNames)
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${String(canonicalHeaderValues[name]).trim()}\n`)
    .join('')
  const signedHeaders = signedHeaderNames.join(';')
  const canonicalRequest = [
    method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n')
  const credentialScope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n')

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, R2_REGION)
  const kService = hmacSha256(kRegion, R2_SERVICE)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = hmacSha256(kSigning, stringToSign).toString('hex')
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  }
  if (contentType) headers['content-type'] = contentType
  if (cacheControl) headers['cache-control'] = cacheControl
  headers.Authorization = authorization

  return { url, headers, host, canonicalUri, payloadHash, signedHeaders, canonicalRequest }
}

export function credentialsFromEnv(env = process.env) {
  const accountId = (env.R2_ACCOUNT_ID ?? '').trim()
  const accessKeyId = (env.R2_ACCESS_KEY_ID ?? '').trim()
  const secretAccessKey = (env.R2_SECRET_ACCESS_KEY ?? '').trim()
  const missing = []
  if (!accountId) missing.push('R2_ACCOUNT_ID')
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID')
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY')
  if (missing.length > 0) {
    throw new Error(`Missing required R2 environment variables: ${missing.join(', ')}`)
  }
  return { accountId, accessKeyId, secretAccessKey }
}

async function uploadAndVerify(step, credentials, { fetchImpl, now }) {
  const body = step.body ?? (await readFile(step.sourcePath))
  const putRequest = createR2Request({
    method: 'PUT',
    bucket: step.bucket,
    key: step.key,
    accountId: credentials.accountId,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    body,
    contentType: step.contentType,
    cacheControl: step.cacheControl,
    now: now()
  })
  let response
  try {
    response = await fetchImpl(putRequest.url, {
      method: 'PUT',
      headers: putRequest.headers,
      body
    })
  } catch (error) {
    throw new Error(`R2 upload failed for ${step.key}: ${error.message}`)
  }
  if (!response.ok) {
    let detail = ''
    try {
      detail = (await response.text()).slice(0, 500)
    } catch {
      // Ignore body read failures; the status still identifies the failure.
    }
    throw new Error(
      `R2 upload failed for ${step.key}: HTTP ${response.status}${detail ? ` ${detail}` : ''}`
    )
  }

  // Verify the stored object exists and matches the expected content before
  // moving on. Manifests are only ever uploaded after every release asset
  // passed this check. R2 may omit content-length for HEAD responses on
  // compressible content types (text/plain, application/json), so fall back
  // to the S3 ETag (MD5 of the single-part object) when available.
  const headRequest = createR2Request({
    method: 'HEAD',
    bucket: step.bucket,
    key: step.key,
    accountId: credentials.accountId,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    now: now()
  })
  let headResponse
  try {
    headResponse = await fetchImpl(headRequest.url, {
      method: 'HEAD',
      headers: {
        ...headRequest.headers,
        'accept-encoding': 'identity'
      }
    })
  } catch (error) {
    throw new Error(`R2 verification failed for ${step.key}: ${error.message}`)
  }
  if (!headResponse.ok) {
    throw new Error(`R2 verification failed for ${step.key}: HTTP ${headResponse.status}`)
  }
  const remoteLength = headResponse.headers?.get?.('content-length')
  const remoteEtag = headResponse.headers?.get?.('etag')
  const hasRemoteLength = remoteLength !== null && remoteLength !== undefined
  if (hasRemoteLength && Number(remoteLength) !== step.size) {
    throw new Error(
      `R2 verification failed for ${step.key}: remote size ${remoteLength} != local size ${step.size}`
    )
  }

  const localMd5 = createHash('md5').update(body).digest('hex')
  const normalizedEtag =
    typeof remoteEtag === 'string' ? remoteEtag.trim().replace(/^"|"$/g, '').toLowerCase() : null
  const hasVerifiableEtag =
    normalizedEtag !== null && normalizedEtag !== '' && !normalizedEtag.includes('-')
  if (hasVerifiableEtag && normalizedEtag !== localMd5) {
    throw new Error(
      `R2 verification failed for ${step.key}: remote etag ${normalizedEtag} != local md5 ${localMd5}`
    )
  }
  if (!hasRemoteLength && !hasVerifiableEtag) {
    throw new Error(
      `R2 verification failed for ${step.key}: missing content-length and verifiable etag`
    )
  }
}

export async function uploadPlan(
  plan,
  { credentials, fetchImpl = fetch, now = () => new Date(), log = console.log } = {}
) {
  const resolvedCredentials = credentials ?? credentialsFromEnv(process.env)
  const assets = plan.filter((step) => step.kind === 'asset')
  const manifests = plan.filter((step) => step.kind === 'manifest')
  if (assets.length + manifests.length !== plan.length) {
    throw new Error('Upload plan contains an unknown step kind')
  }
  const firstManifestIndex = plan.findIndex((step) => step.kind === 'manifest')
  if (
    firstManifestIndex !== -1 &&
    plan.slice(firstManifestIndex).some((step) => step.kind !== 'manifest')
  ) {
    throw new Error('Upload plan must list every release asset before any manifest')
  }

  // Strict ordering: upload and verify every immutable release asset first.
  for (const step of assets) {
    await uploadAndVerify(step, resolvedCredentials, { fetchImpl, now })
    log(`[upload-r2] uploaded+verified ${step.key} (${step.size} bytes)`)
  }
  // Only then move the two pointer manifests.
  for (const step of manifests) {
    await uploadAndVerify(step, resolvedCredentials, { fetchImpl, now })
    log(`[upload-r2] uploaded+verified ${step.key} (${step.size} bytes)`)
  }
  return {
    uploaded: assets.length + manifests.length,
    assets: assets.length,
    manifests: manifests.length
  }
}

const USAGE =
  'Usage: upload-r2-release.mjs --version <version> [--assets-dir <dir>] [--latest-stable <path>] [--latest <path>] [--bucket <name>] [--prefix <prefix>] [--dry-run]'

export function parseArgs(argv, env = process.env) {
  const options = {
    assetsDir: 'release-assets',
    version: undefined,
    latestStable: 'latest-stable.r2.json',
    latest: 'latest.r2.json',
    bucket: (env.R2_BUCKET ?? '').trim() || DEFAULT_BUCKET,
    prefix: (env.R2_PREFIX ?? '').trim() || DEFAULT_PREFIX,
    dryRun: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      index += 1
      return value
    }
    if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--assets-dir') {
      options.assetsDir = next()
    } else if (arg === '--version') {
      options.version = next()
    } else if (arg === '--latest-stable') {
      options.latestStable = next()
    } else if (arg === '--latest') {
      options.latest = next()
    } else if (arg === '--bucket') {
      options.bucket = next()
    } else if (arg === '--prefix') {
      options.prefix = next()
    } else {
      throw new Error(`Unknown argument: ${arg}\n${USAGE}`)
    }
  }
  if (!options.version) throw new Error(USAGE)
  return options
}

async function runCli() {
  const options = parseArgs(process.argv.slice(2))
  const bucket = normalizeBucket(options.bucket)
  const prefix = normalizePrefix(options.prefix)
  const plan = await buildUploadPlan({
    assetsDir: options.assetsDir,
    version: options.version,
    latestStablePath: options.latestStable,
    latestPath: options.latest,
    bucket,
    prefix
  })
  if (options.dryRun) {
    console.log(formatUploadPlan(plan, { bucket, prefix, dryRun: true }))
    return
  }
  const credentials = credentialsFromEnv(process.env)
  console.log(formatUploadPlan(plan, { bucket, prefix, dryRun: false }))
  const result = await uploadPlan(plan, { credentials })
  console.log(
    `[upload-r2] upload complete: ${result.assets} release asset(s) and ${result.manifests} manifest(s) verified`
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
