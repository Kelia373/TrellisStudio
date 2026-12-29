import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
// biome-ignore format: keep @ts-expect-error attached to the import line
// @ts-expect-error The production helper is intentionally plain ESM for direct workflow use.
import { buildR2Manifest, mergeUpdaterManifests, requiredPlatformKeys, validateLocalizedNotes } from './merge-updater-manifests.mjs'

const version = '1.2.3'
const assetName = (suffix: string) => `Termul-${version}-${suffix}.bin`
const record = (suffix: string) => ({
  url: `https://github.com/Kelia373/TrellisStudio/releases/download/v${version}/${assetName(suffix)}`,
  signature: `signature-${suffix}`
})

async function fixtureDir() {
  return mkdtemp(join(tmpdir(), 'termul-updater-manifest-'))
}

async function writeManifest(
  path: string,
  platforms: Record<string, unknown>,
  manifestVersion = version,
  assetNames = Object.keys(platforms).flatMap((key) => [assetName(key), `${assetName(key)}.sig`])
) {
  await writeFile(path, JSON.stringify({ version: manifestVersion, assetNames, platforms }))
}

function completePlatforms() {
  return Object.fromEntries(requiredPlatformKeys.map((key: string) => [key, record(key)]))
}

function completeAssetNames() {
  return requiredPlatformKeys.flatMap((key: string) => [assetName(key), `${assetName(key)}.sig`])
}

describe('mergeUpdaterManifests', () => {
  test('authoritatively merges all historical Tauri platform keys', async () => {
    const dir = await fixtureDir()
    const inputs = await Promise.all(
      Object.entries(completePlatforms()).map(async ([key, value], index) => {
        const path = join(dir, `${index}.json`)
        await writeManifest(path, { [key]: value })
        return path
      })
    )
    const outputPath = join(dir, 'latest.json')

    const merged = await mergeUpdaterManifests({
      inputPaths: inputs,
      outputPath,
      version,
      notes: 'notes',
      pubDate: '2026-01-01T00:00:00.000Z'
    })

    expect(Object.keys(merged.platforms).sort()).toEqual([...requiredPlatformKeys].sort())
    expect(JSON.parse(await readFile(outputPath, 'utf8'))).toEqual(merged)
  })

  test('rejects a missing updater platform', async () => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    delete platforms['darwin-x86_64-app']
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms)

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow('Missing required updater platforms: darwin-x86_64-app')
  })

  test.each([
    ['empty url', { url: '', signature: 'signature' }, 'url must be a nonempty string'],
    [
      'missing signature',
      { url: record('linux-x86_64').url },
      'signature must be a nonempty string'
    ],
    ['non-object record', 'broken', 'must be an object']
  ])('rejects malformed updater entries: %s', async (_name, malformed, error) => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    platforms['linux-x86_64'] = malformed as never
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms, version, completeAssetNames())

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow(error)
  })

  test('rejects conflicting duplicate updater records', async () => {
    const dir = await fixtureDir()
    const first = join(dir, 'first.json')
    const second = join(dir, 'second.json')
    await writeManifest(first, completePlatforms(), version, completeAssetNames())
    await writeManifest(second, { 'windows-x86_64': record('different') }, version, [
      assetName('different'),
      `${assetName('different')}.sig`
    ])

    await expect(
      mergeUpdaterManifests({
        inputPaths: [first, second],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow('Conflicting duplicate updater record for windows-x86_64')
  })

  test.each([
    [
      'a different release tag',
      `https://github.com/Kelia373/TrellisStudio/releases/download/v9.9.9/${assetName('linux-x86_64')}`,
      'must target the current v1.2.3 GitHub release'
    ],
    [
      'an uncollected asset',
      `https://github.com/Kelia373/TrellisStudio/releases/download/v${version}/uncollected.bin`,
      'references uncollected release asset uncollected.bin'
    ]
  ])('rejects updater URLs referencing %s', async (_name, url, error) => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    platforms['linux-x86_64'] = { ...record('linux-x86_64'), url }
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms, version, completeAssetNames())

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow(error)
  })

  test.each([
    'windows-x86_64',
    'windows-x86_64-server'
  ])('rejects a %s URL under the legacy gnoviawan/troupe repo', async (key) => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    platforms[key] = {
      ...record(key),
      url: `https://github.com/gnoviawan/troupe/releases/download/v${version}/${assetName(key)}`
    }
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms, version, completeAssetNames())

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow(
      `Updater record ${key} url must target the current v1.2.3 GitHub release under https://github.com/Kelia373/TrellisStudio/`
    )
  })

  test('rejects a manifest without the collected signature asset', async () => {
    const dir = await fixtureDir()
    const input = join(dir, 'manifest.json')
    const assets = completeAssetNames().filter(
      (name: string) => name !== `${assetName('linux-x86_64')}.sig`
    )
    await writeManifest(input, completePlatforms(), version, assets)

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow(
      `Updater record linux-x86_64 is missing collected signature asset ${assetName('linux-x86_64')}.sig`
    )
  })

  test('requires the linux-x86_64-server platform key covering the server target', async () => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    delete platforms['linux-x86_64-server']
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms, version, completeAssetNames())

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow('Missing required updater platforms: linux-x86_64-server')
  })

  test('requires the linux-aarch64-server platform key covering the arm64 server target', async () => {
    const dir = await fixtureDir()
    const platforms = completePlatforms()
    delete platforms['linux-aarch64-server']
    const input = join(dir, 'manifest.json')
    await writeManifest(input, platforms, version, completeAssetNames())

    await expect(
      mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z'
      })
    ).rejects.toThrow('Missing required updater platforms: linux-aarch64-server')
  })

  test('merges separate x64 and arm64 server fragments with their real asset names', async () => {
    const dir = await fixtureDir()
    const serverKeys = ['linux-x86_64-server', 'linux-aarch64-server']
    const serverAssets: Record<string, string> = {
      'linux-x86_64-server': 'troupe-server',
      'linux-aarch64-server': 'troupe-server-linux-aarch64'
    }
    const releaseUrl = (name: string) =>
      `https://github.com/Kelia373/TrellisStudio/releases/download/nightly/${name}`
    const nightlyVersion = '0.0.0-nightly.20260807.abc1234'

    const desktopKeys = requiredPlatformKeys.filter((key: string) => !serverKeys.includes(key))
    const desktopInput = join(dir, 'desktop.json')
    await writeManifest(
      desktopInput,
      Object.fromEntries(
        desktopKeys.map((key: string) => [
          key,
          { url: releaseUrl(assetName(key)), signature: `signature-${key}` }
        ])
      ),
      nightlyVersion,
      desktopKeys.flatMap((key: string) => [assetName(key), `${assetName(key)}.sig`])
    )

    const serverInputs = await Promise.all(
      serverKeys.map(async (key) => {
        const name = serverAssets[key]
        const path = join(dir, `${name}.json`)
        await writeManifest(
          path,
          { [key]: { url: releaseUrl(name), signature: `signature-${key}` } },
          nightlyVersion,
          [name, `${name}.sig`]
        )
        return path
      })
    )

    const merged = await mergeUpdaterManifests({
      inputPaths: [desktopInput, ...serverInputs],
      outputPath: join(dir, 'latest-nightly.json'),
      version: nightlyVersion,
      notes: 'nightly notes',
      pubDate: '2026-08-07T00:00:00.000Z',
      channel: 'nightly'
    })

    expect(merged.platforms['linux-x86_64-server'].url).toBe(releaseUrl('troupe-server'))
    expect(merged.platforms['linux-aarch64-server'].url).toBe(
      releaseUrl('troupe-server-linux-aarch64')
    )
  })

  test('keeps the Rust updater platform keys in sync with the required server keys', async () => {
    const rust = await readFile(
      join(import.meta.dirname, '../../src-tauri/src/server_update.rs'),
      'utf8'
    )
    for (const key of ['linux-x86_64-server', 'linux-aarch64-server']) {
      expect(requiredPlatformKeys).toContain(key)
      expect(rust).toContain(`pub const SERVER_PLATFORM_KEY: &str = "${key}";`)
    }
  })

  describe('channel and release-tag selection', () => {
    test('derives the nightly moving tag for the nightly channel', async () => {
      const dir = await fixtureDir()
      const nightlyVersion = '0.0.0-nightly.20260807.abc1234'
      const nightlyAssetNames = requiredPlatformKeys.flatMap((key: string) => [
        assetName(key),
        `${assetName(key)}.sig`
      ])
      const nightlyPlatforms = Object.fromEntries(
        requiredPlatformKeys.map((key: string) => [
          key,
          {
            url: `https://github.com/Kelia373/TrellisStudio/releases/download/nightly/${assetName(key)}`,
            signature: `signature-${key}`
          }
        ])
      )
      const input = join(dir, 'manifest.json')
      await writeManifest(input, nightlyPlatforms, nightlyVersion, nightlyAssetNames)

      const outputPath = join(dir, 'latest-nightly.json')
      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath,
        version: nightlyVersion,
        notes: 'nightly notes',
        pubDate: '2026-08-07T00:00:00.000Z',
        channel: 'nightly'
      })

      expect(merged.platforms['linux-x86_64-server'].url).toBe(
        `https://github.com/Kelia373/TrellisStudio/releases/download/nightly/${assetName('linux-x86_64-server')}`
      )
      expect(JSON.parse(await readFile(outputPath, 'utf8'))).toEqual(merged)
    })

    test('accepts a nightly manifest without windows-x86_64-msi (NSIS-only build)', async () => {
      const dir = await fixtureDir()
      const nightlyVersion = '0.0.0-nightly.20260807.abc1234'
      const nightlyKeys = requiredPlatformKeys.filter((key: string) => key !== 'windows-x86_64-msi')
      const nightlyAssetNames = nightlyKeys.flatMap((key: string) => [
        assetName(key),
        `${assetName(key)}.sig`
      ])
      const nightlyPlatforms = Object.fromEntries(
        nightlyKeys.map((key: string) => [
          key,
          {
            url: `https://github.com/Kelia373/TrellisStudio/releases/download/nightly/${assetName(key)}`,
            signature: `signature-${key}`
          }
        ])
      )
      const input = join(dir, 'manifest.json')
      await writeManifest(input, nightlyPlatforms, nightlyVersion, nightlyAssetNames)

      const outputPath = join(dir, 'latest-nightly.json')
      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath,
        version: nightlyVersion,
        notes: 'nightly nsis-only notes',
        pubDate: '2026-08-07T00:00:00.000Z',
        channel: 'nightly'
      })

      expect(merged.platforms['windows-x86_64-nsis']).toBeDefined()
      expect(merged.platforms['windows-x86_64-msi']).toBeUndefined()
    })

    test('rejects a nightly manifest that targets the versioned tag instead of the nightly tag', async () => {
      const dir = await fixtureDir()
      const nightlyVersion = '0.0.0-nightly.20260807.abc1234'
      const nightlyAssetNames = completeAssetNames()
      const nightlyPlatforms = completePlatforms()
      // URL uses v<version> (the versioned tag) but the nightly channel expects
      // the moving `nightly` tag.
      nightlyPlatforms['linux-x86_64'] = {
        url: `https://github.com/Kelia373/TrellisStudio/releases/download/v${nightlyVersion}/${assetName('linux-x86_64')}`,
        signature: `signature-linux-x86_64`
      }
      const input = join(dir, 'manifest.json')
      await writeManifest(input, nightlyPlatforms, nightlyVersion, nightlyAssetNames)

      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest-nightly.json'),
          version: nightlyVersion,
          notes: 'notes',
          pubDate: '2026-08-07T00:00:00.000Z',
          channel: 'nightly'
        })
      ).rejects.toThrow('must target the current nightly GitHub release')
    })

    test('accepts an explicit tag override regardless of channel', async () => {
      const dir = await fixtureDir()
      const version = '0.5.0'
      const platforms = Object.fromEntries(
        requiredPlatformKeys.map((key: string) => [
          key,
          {
            url: `https://github.com/Kelia373/TrellisStudio/releases/download/v${version}/${assetName(key)}`,
            signature: `signature-${key}`
          }
        ])
      )
      const input = join(dir, 'manifest.json')
      await writeManifest(input, platforms, version, completeAssetNames())

      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest-nightly.json'),
        version,
        notes: 'notes',
        pubDate: '2026-08-07T00:00:00.000Z',
        channel: 'nightly',
        tag: `v${version}`
      })

      expect(merged.platforms['linux-x86_64-server'].url).toContain(
        `/releases/download/v${version}/`
      )
    })
  })

  describe('platform selection for preview releases', () => {
    const windowsKeys = ['windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']

    test('accepts a windows-x64-only manifest when --platforms windows-x64 is passed', async () => {
      const dir = await fixtureDir()
      const platforms = Object.fromEntries(windowsKeys.map((key) => [key, record(key)]))
      const assets = windowsKeys.flatMap((key) => [assetName(key), `${assetName(key)}.sig`])
      const input = join(dir, 'manifest.json')
      await writeManifest(input, platforms, version, assets)

      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath: join(dir, 'latest.json'),
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z',
        platforms: ['windows-x64']
      })

      expect(Object.keys(merged.platforms).sort()).toEqual([...windowsKeys].sort())
    })

    test('still requires all three windows-x64 updater keys under --platforms windows-x64', async () => {
      const dir = await fixtureDir()
      const platforms = Object.fromEntries(windowsKeys.map((key) => [key, record(key)]))
      delete platforms['windows-x86_64-msi']
      const assets = windowsKeys.flatMap((key) => [assetName(key), `${assetName(key)}.sig`])
      const input = join(dir, 'manifest.json')
      await writeManifest(input, platforms, version, assets)

      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest.json'),
          version,
          notes: 'notes',
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['windows-x64']
        })
      ).rejects.toThrow('Missing required updater platforms: windows-x86_64-msi')
    })

    test('rejects an unsupported platform selector', async () => {
      const dir = await fixtureDir()
      const input = join(dir, 'manifest.json')
      await writeManifest(input, { 'windows-x86_64': record('windows-x86_64') })

      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest.json'),
          version,
          notes: 'notes',
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['linux-x64']
        })
      ).rejects.toThrow('Unsupported platform selector: linux-x64')
    })
  })

  describe('localized release notes (notes_i18n)', () => {
    const windowsKeys = ['windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']

    async function windowsFixture() {
      const dir = await fixtureDir()
      const platforms = Object.fromEntries(windowsKeys.map((key) => [key, record(key)]))
      const assets = windowsKeys.flatMap((key) => [assetName(key), `${assetName(key)}.sig`])
      const input = join(dir, 'manifest.json')
      await writeManifest(input, platforms, version, assets)
      return { dir, input }
    }

    test('writes validated notes_i18n into both the GitHub and R2 manifests', async () => {
      const { dir, input } = await windowsFixture()
      const outputPath = join(dir, 'latest-stable.json')
      const r2OutputPath = join(dir, 'latest-stable.r2.json')
      const localizedNotes = {
        'zh-CN': '- 中文要点',
        en: '- English point'
      }

      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath,
        version,
        notes: 'standard notes',
        localizedNotes,
        pubDate: '2026-01-01T00:00:00.000Z',
        platforms: ['windows-x64'],
        r2BaseUrl: `https://dl.marginworks.org/trellis/releases/${version}/`,
        r2OutputPath
      })

      expect(merged.notes).toBe('standard notes')
      expect(merged.notes_i18n).toEqual(localizedNotes)
      expect(JSON.parse(await readFile(outputPath, 'utf8')).notes_i18n).toEqual(localizedNotes)
      expect(JSON.parse(await readFile(r2OutputPath, 'utf8')).notes_i18n).toEqual(localizedNotes)
    })

    test('omits notes_i18n when no localized notes are provided', async () => {
      const { dir, input } = await windowsFixture()
      const outputPath = join(dir, 'latest.json')
      const r2OutputPath = join(dir, 'latest.r2.json')

      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath,
        version,
        notes: 'notes',
        pubDate: '2026-01-01T00:00:00.000Z',
        platforms: ['windows-x64'],
        r2BaseUrl: `https://dl.marginworks.org/trellis/releases/${version}/`,
        r2OutputPath
      })

      expect(merged).not.toHaveProperty('notes_i18n')
      expect(JSON.parse(await readFile(r2OutputPath, 'utf8'))).not.toHaveProperty('notes_i18n')
    })

    test.each([
      ['missing zh-CN', { en: 'English' }, 'zh-CN must be a nonempty string'],
      ['empty zh-CN', { 'zh-CN': '  ', en: 'English' }, 'zh-CN must be a nonempty string'],
      ['missing en', { 'zh-CN': '中文' }, 'en must be a nonempty string'],
      ['empty en', { 'zh-CN': '中文', en: '' }, 'en must be a nonempty string'],
      ['non-string en', { 'zh-CN': '中文', en: 42 }, 'en must be a nonempty string']
    ])('rejects localized notes with %s', async (_name, localizedNotes, error) => {
      expect(() => validateLocalizedNotes(localizedNotes)).toThrow(error)
      const { dir, input } = await windowsFixture()
      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest.json'),
          version,
          notes: 'notes',
          localizedNotes,
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['windows-x64']
        })
      ).rejects.toThrow(error)
    })

    test('keeps docs/release-notes/v1.0.1.json valid for the first release', async () => {
      const raw = JSON.parse(
        await readFile(join(import.meta.dirname, '../../docs/release-notes/v1.0.1.json'), 'utf8')
      )
      const validated = validateLocalizedNotes(raw)
      expect(validated['zh-CN'].split('\n').length).toBeGreaterThanOrEqual(4)
      expect(validated.en.split('\n').length).toBeGreaterThanOrEqual(4)
    })
  })

  describe('Cloudflare R2 mirror manifests', () => {
    const windowsKeys = ['windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']
    const r2BaseUrl = `https://dl.marginworks.org/trellis/releases/${version}/`

    async function windowsFixture() {
      const dir = await fixtureDir()
      const platforms = Object.fromEntries(windowsKeys.map((key) => [key, record(key)]))
      const assets = windowsKeys.flatMap((key) => [assetName(key), `${assetName(key)}.sig`])
      const input = join(dir, 'manifest.json')
      await writeManifest(input, platforms, version, assets)
      return { dir, input, assets }
    }

    test('rewrites every platform URL to the R2 release path without polluting the GitHub manifest', async () => {
      const { dir, input } = await windowsFixture()
      const outputPath = join(dir, 'latest-stable.json')
      const r2OutputPath = join(dir, 'latest-stable.r2.json')

      const merged = await mergeUpdaterManifests({
        inputPaths: [input],
        outputPath,
        version,
        notes: 'release notes',
        pubDate: '2026-01-01T00:00:00.000Z',
        platforms: ['windows-x64'],
        r2BaseUrl,
        r2OutputPath
      })

      expect(merged.platforms['windows-x86_64'].url).toBe(record('windows-x86_64').url)
      expect(JSON.parse(await readFile(outputPath, 'utf8'))).toEqual(merged)

      const r2Manifest = JSON.parse(await readFile(r2OutputPath, 'utf8'))
      expect(r2Manifest.version).toBe(version)
      expect(r2Manifest.notes).toBe('release notes')
      expect(r2Manifest.pub_date).toBe('2026-01-01T00:00:00.000Z')
      expect(Object.keys(r2Manifest.platforms).sort()).toEqual([...windowsKeys].sort())
      for (const key of windowsKeys) {
        expect(r2Manifest.platforms[key]).toEqual({
          url: `${r2BaseUrl}${encodeURIComponent(assetName(key))}`,
          signature: `signature-${key}`
        })
      }
    })

    test('requires both r2BaseUrl and r2OutputPath', async () => {
      const { dir, input } = await windowsFixture()
      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest.json'),
          version,
          notes: 'notes',
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['windows-x64'],
          r2BaseUrl
        })
      ).rejects.toThrow('r2BaseUrl and r2OutputPath must be provided together')
    })

    test('refuses to overwrite the GitHub manifest with the R2 manifest', async () => {
      const { dir, input } = await windowsFixture()
      const outputPath = join(dir, 'latest.json')
      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath,
          version,
          notes: 'notes',
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['windows-x64'],
          r2BaseUrl,
          r2OutputPath: outputPath
        })
      ).rejects.toThrow('r2OutputPath must differ from outputPath')
    })

    test.each([
      ['plain http', `http://dl.marginworks.org/trellis/releases/${version}/`],
      ['a foreign host', `https://example.com/trellis/releases/${version}/`],
      ['a lookalike host', `https://dl.marginworks.org.evil.example/trellis/releases/${version}/`],
      ['another release version', 'https://dl.marginworks.org/trellis/releases/9.9.9/'],
      ['a different path', `https://dl.marginworks.org/other/releases/${version}/`],
      ['query parameters', `${r2BaseUrl}?x=1`],
      ['a fragment', `${r2BaseUrl}#frag`]
    ])('rejects an invalid R2 base URL: %s', async (_name, baseUrl) => {
      const { dir, input } = await windowsFixture()
      await expect(
        mergeUpdaterManifests({
          inputPaths: [input],
          outputPath: join(dir, 'latest.json'),
          version,
          notes: 'notes',
          pubDate: '2026-01-01T00:00:00.000Z',
          platforms: ['windows-x64'],
          r2BaseUrl: baseUrl,
          r2OutputPath: join(dir, 'latest.r2.json')
        })
      ).rejects.toThrow(
        `R2 base URL must be https://dl.marginworks.org/trellis/releases/${version}/`
      )
    })

    test('rejects an R2 manifest that references an uncollected asset or missing signature', () => {
      const manifest = {
        version,
        notes: 'notes',
        pub_date: '2026-01-01T00:00:00.000Z',
        platforms: {
          'windows-x86_64': record('windows-x86_64'),
          'windows-x86_64-msi': record('missing')
        }
      }
      const collected = [
        assetName('windows-x86_64'),
        `${assetName('windows-x86_64')}.sig`,
        assetName('windows-x86_64-msi'),
        `${assetName('windows-x86_64-msi')}.sig`
      ]
      expect(() =>
        buildR2Manifest({
          manifest: {
            ...manifest,
            platforms: { 'windows-x86_64-msi': record('uncollected') }
          },
          version,
          baseUrl: r2BaseUrl,
          assetNames: collected,
          releaseTag: `v${version}`
        })
      ).toThrow('uncollected release asset')

      expect(() =>
        buildR2Manifest({
          manifest,
          version,
          baseUrl: r2BaseUrl,
          assetNames: collected.filter((name) => name !== `${assetName('windows-x86_64')}.sig`),
          releaseTag: `v${version}`
        })
      ).toThrow('missing collected signature asset')
    })
  })
})
