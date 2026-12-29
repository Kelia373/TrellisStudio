import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
// biome-ignore format: keep @ts-expect-error attached to the import line
// @ts-expect-error The production helper is intentionally plain ESM for direct workflow use.
import { buildUploadPlan, contentTypeFor, createR2Request, credentialsFromEnv, DEFAULT_BUCKET, DEFAULT_PREFIX, formatUploadPlan, MANIFEST_CACHE_CONTROL, MANIFEST_CONTENT_TYPE, parseArgs, publicMirrorReleaseBaseUrl, RELEASE_CACHE_CONTROL, uploadPlan, validateMirrorManifest } from './upload-r2-release.mjs'

const version = '1.2.3'
const mirrorBase = `https://dl.marginworks.org/trellis/releases/${version}/`

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'trellis-r2-upload-'))
  const assetsDir = join(root, 'release-assets')
  await mkdir(assetsDir)
  const files: Record<string, string> = {
    'Trellis_1.2.3_x64-setup.exe': 'exe-bytes',
    'Trellis_1.2.3_x64-setup.exe.sig': 'exe-sig',
    'Trellis_1.2.3_x64_en-US.msi': 'msi-bytes',
    'Trellis_1.2.3_x64_en-US.msi.sig': 'msi-sig',
    'Trellis_1.2.3_x64-portable.zip': 'portable-zip-bytes',
    'SHA256SUMS.txt': 'checksums\n'
  }
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(assetsDir, name), content)
  }
  const manifest = {
    version,
    notes: 'release notes',
    pub_date: '2026-01-01T00:00:00.000Z',
    platforms: {
      'windows-x86_64': {
        url: `${mirrorBase}Trellis_1.2.3_x64-setup.exe`,
        signature: 'exe-signature'
      },
      'windows-x86_64-msi': {
        url: `${mirrorBase}Trellis_1.2.3_x64_en-US.msi`,
        signature: 'msi-signature'
      }
    }
  }
  const latestStablePath = join(root, 'latest-stable.r2.json')
  const latestPath = join(root, 'latest.r2.json')
  await writeFile(latestStablePath, `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(latestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return { root, assetsDir, latestStablePath, latestPath, files }
}

function mockFetch(plan: Array<{ bucket: string; key: string; size: number }>, failKey?: string) {
  const sizes = new Map(plan.map((step) => [`/${step.bucket}/${step.key}`, String(step.size)]))
  return vi.fn(
    async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      const method = init?.method
      const decodedPath = decodeURIComponent(new URL(url).pathname)
      if (failKey && method === 'PUT' && decodedPath.endsWith(`/${failKey}`)) {
        return {
          ok: false,
          status: 500,
          text: async () => 'simulated upload failure'
        }
      }
      if (method === 'HEAD') {
        const length = sizes.get(decodedPath)
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-length' ? (length ?? null) : null
          }
        }
      }
      return { ok: true, status: 200, text: async () => '' }
    }
  )
}

const credentials = {
  accountId: 'testaccountid',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key'
}

describe('buildUploadPlan', () => {
  test('uploads release assets first with immutable caching and manifests last with no-cache', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({
      assetsDir,
      version,
      latestStablePath,
      latestPath,
      bucket: DEFAULT_BUCKET,
      prefix: DEFAULT_PREFIX
    })

    const assets = plan.filter((step: { kind: string }) => step.kind === 'asset')
    const manifests = plan.filter((step: { kind: string }) => step.kind === 'manifest')
    expect(assets).toHaveLength(6)
    expect(manifests).toHaveLength(2)
    expect(plan.slice(0, assets.length)).toEqual(assets)
    expect(plan.slice(-2)).toEqual(manifests)

    for (const step of assets) {
      expect(step.key.startsWith(`trellis/releases/${version}/`)).toBe(true)
      expect(step.cacheControl).toBe(RELEASE_CACHE_CONTROL)
      expect(step.cacheControl).toBe('public, max-age=31536000, immutable')
    }
    const byName = Object.fromEntries(
      assets.map((step: { key: string; contentType: string; size: number }) => [
        step.key.split('/').at(-1),
        step
      ])
    )
    expect(byName['Trellis_1.2.3_x64-setup.exe'].contentType).toBe('application/octet-stream')
    expect(byName['Trellis_1.2.3_x64-portable.zip'].contentType).toBe('application/zip')
    expect(byName['SHA256SUMS.txt'].contentType).toBe('text/plain; charset=utf-8')
    expect(byName['Trellis_1.2.3_x64-setup.exe'].size).toBe(Buffer.byteLength('exe-bytes'))

    expect(manifests.map((step: { key: string }) => step.key)).toEqual([
      'trellis/latest-stable.json',
      'trellis/latest.json'
    ])
    for (const step of manifests) {
      expect(step.cacheControl).toBe(MANIFEST_CACHE_CONTROL)
      expect(step.cacheControl).toBe('no-cache, max-age=0, must-revalidate')
      expect(step.contentType).toBe(MANIFEST_CONTENT_TYPE)
      expect(step.contentType).toBe('application/json; charset=utf-8')
    }
  })

  test('rejects manifests whose URLs are outside the mirror release path or uncollected', async () => {
    const { assetsDir } = await makeFixture()
    const collected = new Set(['Trellis_1.2.3_x64-setup.exe', 'Trellis_1.2.3_x64-setup.exe.sig'])
    const baseManifest = {
      version,
      notes: '',
      pub_date: '2026-01-01T00:00:00.000Z',
      platforms: {
        'windows-x86_64': {
          url: `${mirrorBase}Trellis_1.2.3_x64-setup.exe`,
          signature: 'sig'
        }
      }
    }
    expect(() =>
      validateMirrorManifest(baseManifest, { label: 'latest', version, collectedAssets: collected })
    ).not.toThrow()

    const cases: Array<[string, unknown, string]> = [
      [
        'github URL',
        {
          ...baseManifest,
          platforms: {
            'windows-x86_64': {
              url: `https://github.com/Kelia373/TrellisStudio/releases/download/v${version}/Trellis_1.2.3_x64-setup.exe`,
              signature: 'sig'
            }
          }
        },
        'must target'
      ],
      [
        'another version',
        {
          ...baseManifest,
          platforms: {
            'windows-x86_64': {
              url: 'https://dl.marginworks.org/trellis/releases/9.9.9/Trellis_1.2.3_x64-setup.exe',
              signature: 'sig'
            }
          }
        },
        'must target'
      ],
      [
        'uncollected asset',
        {
          ...baseManifest,
          platforms: {
            'windows-x86_64': {
              url: `${mirrorBase}missing.exe`,
              signature: 'sig'
            }
          }
        },
        'not present in release assets'
      ],
      ['wrong manifest version', { ...baseManifest, version: '9.9.9' }, 'version mismatch']
    ]
    for (const [_name, manifest, expected] of cases) {
      expect(() =>
        validateMirrorManifest(manifest, { label: 'latest', version, collectedAssets: collected })
      ).toThrow(expected)
    }

    const { latestStablePath, latestPath } = await makeFixture()
    await writeFile(
      latestStablePath,
      JSON.stringify({
        ...baseManifest,
        platforms: {
          'windows-x86_64': {
            url: `${mirrorBase}missing.exe`,
            signature: 'sig'
          }
        }
      })
    )
    await expect(
      buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    ).rejects.toThrow('not present in release assets')
  })

  test('validates manifest URLs against the configured R2_PREFIX instead of hardcoded trellis', async () => {
    const customBase = publicMirrorReleaseBaseUrl(version, 'apps/trellis')
    expect(customBase).toBe(`https://dl.marginworks.org/apps/trellis/releases/${version}/`)
    const collected = new Set(['Trellis_1.2.3_x64-setup.exe', 'Trellis_1.2.3_x64-setup.exe.sig'])
    const manifest = {
      version,
      notes: '',
      pub_date: '2026-01-01T00:00:00.000Z',
      platforms: {
        'windows-x86_64': {
          url: `${customBase}Trellis_1.2.3_x64-setup.exe`,
          signature: 'sig'
        }
      }
    }
    expect(() =>
      validateMirrorManifest(manifest, {
        label: 'latest',
        version,
        collectedAssets: collected,
        prefix: 'apps/trellis'
      })
    ).not.toThrow()
    expect(() =>
      validateMirrorManifest(manifest, {
        label: 'latest',
        version,
        collectedAssets: collected,
        prefix: DEFAULT_PREFIX
      })
    ).toThrow('must target')

    const { root, assetsDir } = await makeFixture()
    const customStable = join(root, 'custom-latest-stable.r2.json')
    const customLatest = join(root, 'custom-latest.r2.json')
    await writeFile(customStable, JSON.stringify(manifest))
    await writeFile(customLatest, JSON.stringify(manifest))
    const plan = await buildUploadPlan({
      assetsDir,
      version,
      latestStablePath: customStable,
      latestPath: customLatest,
      prefix: 'apps/trellis'
    })
    expect(plan[0].key.startsWith('apps/trellis/releases/1.2.3/')).toBe(true)
    expect(plan.at(-1).key).toBe('apps/trellis/latest.json')
  })

  test('rejects an empty release assets directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trellis-r2-empty-'))
    const assetsDir = join(root, 'release-assets')
    await mkdir(assetsDir)
    await expect(
      buildUploadPlan({
        assetsDir,
        version,
        latestStablePath: join(root, 'latest-stable.r2.json'),
        latestPath: join(root, 'latest.r2.json')
      })
    ).rejects.toThrow('No release assets found')
  })
})

describe('formatUploadPlan', () => {
  test('prints the strict order, key, size, cache-control and content-type without credentials', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const output = formatUploadPlan(plan, {
      bucket: DEFAULT_BUCKET,
      prefix: DEFAULT_PREFIX,
      dryRun: true
    })
    const lines = output.split('\n')
    expect(lines.join('\n')).toContain('dry-run')
    const stepLines = lines.filter((line: string) => /^\[upload-r2\] \d+\. PUT /.test(line))
    expect(stepLines).toHaveLength(8)
    for (const line of stepLines.slice(0, 6)) {
      expect(line).toContain('key=trellis/releases/1.2.3/')
      expect(line).toContain('cache-control=public, max-age=31536000, immutable')
    }
    expect(stepLines.at(-2)).toContain('key=trellis/latest-stable.json')
    expect(stepLines.at(-2)).toContain('cache-control=no-cache, max-age=0, must-revalidate')
    expect(stepLines.at(-2)).toContain('content-type=application/json; charset=utf-8')
    expect(stepLines.at(-1)).toContain('key=trellis/latest.json')
    expect(stepLines.at(-1)).toContain('cache-control=no-cache, max-age=0, must-revalidate')
    expect(output).not.toContain('test-secret-key')
  })
})

describe('uploadPlan', () => {
  test('uploads and verifies every release asset before touching the pointer manifests', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = mockFetch(plan)
    const log = vi.fn()
    const result = await uploadPlan(plan, {
      credentials,
      fetchImpl,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      log
    })
    expect(result).toEqual({ uploaded: 8, assets: 6, manifests: 2 })
    expect(fetchImpl).toHaveBeenCalledTimes(16)
    const calls = fetchImpl.mock.calls.map((call) => ({
      url: call[0],
      method: call[1]?.method
    }))
    const manifestPutIndexes = calls
      .map((call: { url: string; method?: string }, index: number) =>
        call.method === 'PUT' && call.url.includes('/trellis/latest') ? index : -1
      )
      .filter((index: number) => index !== -1)
    expect(manifestPutIndexes).toHaveLength(2)
    // Every earlier call (all asset PUT + HEAD pairs) precedes the first manifest PUT.
    expect(manifestPutIndexes[0]).toBe(12)
    expect(manifestPutIndexes[1]).toBe(14)
    expect(calls[12].url).toContain('/trellis/latest-stable.json')
    expect(calls[14].url).toContain('/trellis/latest.json')
    expect(calls[13].method).toBe('HEAD')
    expect(calls[15].method).toBe('HEAD')
  })

  test('aborts non-zero without uploading any manifest when an installer upload fails', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = mockFetch(plan, `trellis/releases/${version}/Trellis_1.2.3_x64_en-US.msi`)
    await expect(
      uploadPlan(plan, {
        credentials,
        fetchImpl,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        log: () => {}
      })
    ).rejects.toThrow('R2 upload failed for trellis/releases/1.2.3/Trellis_1.2.3_x64_en-US.msi')
    const requestedUrls = fetchImpl.mock.calls.map((call) => call[0])
    expect(requestedUrls.some((url: string) => url.includes('/trellis/latest'))).toBe(false)
  })

  test('fails verification when the remote object size does not match', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => '1' }
        }
      }
      return { ok: true, status: 200, text: async () => '' }
    })
    await expect(
      uploadPlan(plan, {
        credentials,
        fetchImpl,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        log: () => {}
      })
    ).rejects.toThrow('remote size')
    const requestedUrls = fetchImpl.mock.calls.map((call) => call[0])
    expect(requestedUrls.some((url: string) => url.includes('/trellis/latest'))).toBe(false)
  })

  test('accepts a matching ETag when R2 omits content-length for compressible types', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const uploadedBodies = new Map<string, Buffer>()
    const fetchImpl = vi.fn(
      async (url: string, init?: { method?: string; body?: Buffer | string }) => {
        const decodedPath = decodeURIComponent(new URL(url).pathname)
        if (init?.method === 'PUT') {
          uploadedBodies.set(decodedPath, Buffer.from(init.body ?? ''))
          return { ok: true, status: 200, text: async () => '' }
        }
        const body = uploadedBodies.get(decodedPath) ?? Buffer.alloc(0)
        const etag = `"${createHash('md5').update(body).digest('hex')}"`
        const omitLength =
          decodedPath.endsWith('.sig') ||
          decodedPath.endsWith('.json') ||
          decodedPath.endsWith('.txt')
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name: string) => {
              const lower = name.toLowerCase()
              if (lower === 'content-length') return omitLength ? null : String(body.length)
              if (lower === 'etag') return etag
              return null
            }
          }
        }
      }
    )
    const result = await uploadPlan(plan, {
      credentials,
      fetchImpl,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      log: () => {}
    })
    expect(result).toEqual({ uploaded: 8, assets: 6, manifests: 2 })
  })

  test('fails verification when the remote ETag does not match local MD5', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') {
        return {
          ok: true,
          status: 200,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'etag' ? '"00000000000000000000000000000000"' : null
          }
        }
      }
      return { ok: true, status: 200, text: async () => '' }
    })
    await expect(
      uploadPlan(plan, {
        credentials,
        fetchImpl,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        log: () => {}
      })
    ).rejects.toThrow('remote etag')
    const requestedUrls = fetchImpl.mock.calls.map((call) => call[0])
    expect(requestedUrls.some((url: string) => url.includes('/trellis/latest'))).toBe(false)
  })

  test('fails verification when both content-length and ETag are missing', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null }
        }
      }
      return { ok: true, status: 200, text: async () => '' }
    })
    await expect(
      uploadPlan(plan, {
        credentials,
        fetchImpl,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
        log: () => {}
      })
    ).rejects.toThrow('missing content-length and verifiable etag')
    const requestedUrls = fetchImpl.mock.calls.map((call) => call[0])
    expect(requestedUrls.some((url: string) => url.includes('/trellis/latest'))).toBe(false)
  })

  test('sends accept-encoding: identity on HEAD verification requests', async () => {
    const { assetsDir, latestStablePath, latestPath } = await makeFixture()
    const plan = await buildUploadPlan({ assetsDir, version, latestStablePath, latestPath })
    const fetchImpl = mockFetch(plan)
    await uploadPlan(plan, {
      credentials,
      fetchImpl,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      log: () => {}
    })
    const headCalls = fetchImpl.mock.calls.filter((call) => call[1]?.method === 'HEAD')
    expect(headCalls).toHaveLength(8)
    for (const call of headCalls) {
      expect(call[1]?.headers?.['accept-encoding']).toBe('identity')
    }
  })
})

describe('createR2Request (SigV4)', () => {
  test('signs a path-style PUT with cache-control, content-type and payload hash', () => {
    const body = Buffer.from('exe-bytes')
    const request = createR2Request({
      method: 'PUT',
      bucket: 'marginworks-dl',
      key: 'trellis/releases/1.2.3/Trellis_1.2.3_x64-setup.exe',
      accountId: 'testaccountid',
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      body,
      contentType: 'application/octet-stream',
      cacheControl: RELEASE_CACHE_CONTROL,
      now: new Date('2026-01-01T00:00:00.000Z')
    })
    expect(request.url).toBe(
      'https://testaccountid.r2.cloudflarestorage.com/marginworks-dl/trellis/releases/1.2.3/Trellis_1.2.3_x64-setup.exe'
    )
    expect(request.host).toBe('testaccountid.r2.cloudflarestorage.com')
    expect(request.headers['x-amz-date']).toBe('20260101T000000Z')
    expect(request.headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update(body).digest('hex')
    )
    expect(request.headers['cache-control']).toBe(RELEASE_CACHE_CONTROL)
    expect(request.headers['content-type']).toBe('application/octet-stream')
    expect(request.signedHeaders).toBe('content-type;host;x-amz-content-sha256;x-amz-date')
    expect(request.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access-key\/20260101\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    )
    expect(JSON.stringify(request.headers)).not.toContain(credentials.secretAccessKey)
  })

  test('signs HEAD requests with the empty payload hash and no content-type', () => {
    const request = createR2Request({
      method: 'HEAD',
      bucket: 'marginworks-dl',
      key: 'trellis/latest.json',
      accountId: 'testaccountid',
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      now: new Date('2026-01-01T00:00:00.000Z')
    })
    expect(request.headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update('').digest('hex')
    )
    expect(request.headers['content-type']).toBeUndefined()
    expect(request.signedHeaders).toBe('host;x-amz-content-sha256;x-amz-date')
    expect(request.headers.Authorization).toContain(
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date'
    )
  })
})

describe('CLI helpers', () => {
  test('dry-run parses without requiring credentials or R2 environment variables', () => {
    const options = parseArgs(['--version', version, '--dry-run'], {})
    expect(options.dryRun).toBe(true)
    expect(options.assetsDir).toBe('release-assets')
    expect(options.latestStable).toBe('latest-stable.r2.json')
    expect(options.latest).toBe('latest.r2.json')
    expect(options.bucket).toBe(DEFAULT_BUCKET)
    expect(options.prefix).toBe(DEFAULT_PREFIX)
  })

  test('credentialsFromEnv names every missing R2 variable and never prints values', () => {
    expect(() => credentialsFromEnv({})).toThrow(
      'Missing required R2 environment variables: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY'
    )
    expect(() => credentialsFromEnv({ R2_ACCOUNT_ID: 'acct' })).toThrow(
      'R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY'
    )
    const parsed = credentialsFromEnv({
      R2_ACCOUNT_ID: 'acct',
      R2_ACCESS_KEY_ID: 'key',
      R2_SECRET_ACCESS_KEY: 'secret'
    })
    expect(parsed).toEqual({ accountId: 'acct', accessKeyId: 'key', secretAccessKey: 'secret' })
  })

  test('contentTypeFor covers release asset extensions', () => {
    expect(contentTypeFor('a.exe')).toBe('application/octet-stream')
    expect(contentTypeFor('a.msi')).toBe('application/octet-stream')
    expect(contentTypeFor('a.sig')).toBe('text/plain; charset=utf-8')
    expect(contentTypeFor('a.zip')).toBe('application/zip')
  })
})
