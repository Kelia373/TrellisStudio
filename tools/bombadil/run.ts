/**
 * Single local entry point for Bombadil exploration against a seeded
 * `troupe-server` (React or Rune web client).
 *
 * Usage:
 *   bun tools/bombadil/run.ts --client <react|rune> --minutes 5 --port 8196 [--zoom 1.0] [--out <dir>]
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { seededServerArgs } from '../../tests/e2e/seeded-server-args'
import { pickPort } from '../parity/server'
import { TOKEN } from '../parity/world'
import {
  DEFAULT_DEVICE_ID,
  parseViewportProfile,
  seedServer,
  VIEWPORT_PROFILES,
  type ViewportProfile
} from './seed'
import { convertTraceJsonlFile } from './states'
import type { UiClient } from './ui-state'

export const MIN_PORT = 8190
export const MAX_PORT = 8199

const REPO_DIR = path.resolve(import.meta.dir, '../..')

export interface RunOptions {
  client: UiClient
  minutes: number
  port?: number
  zoom: number
  profile: ViewportProfile
  width?: number
  height?: number
  outDir: string
  serverBin?: string
  runeWebDir?: string
  specPath: string
  firstAction?: string
  token: string
  keepState: boolean
}

export function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new Error(
      `refusing port ${port}: test servers may use ports ${MIN_PORT}-${MAX_PORT} only`
    )
  }
}

export function checkGhAuthIsolated(env: Record<string, string | undefined>): void {
  if (!env.GH_CONFIG_DIR || existsSync(path.join(env.GH_CONFIG_DIR, 'hosts.yml'))) {
    throw new Error('refusing GitHub configuration containing hosts.yml')
  }
  if (!Bun.which('gh', { PATH: env.PATH })) throw new Error('refusing to start: gh is missing')
  const proc = Bun.spawnSync(['gh', 'auth', 'token'], {
    env,
    timeout: 5_000,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  if (proc.exitCode === 0) {
    throw new Error(
      'refusing to start: `gh auth token` succeeded under the server environment; unset GH_CONFIG_DIR/GH_TOKEN or point GH_CONFIG_DIR at an empty directory'
    )
  }
}

function resolveGitCommonRoot(): string | null {
  const proc = Bun.spawnSync(['git', 'rev-parse', '--git-common-dir'], {
    cwd: REPO_DIR,
    stdout: 'pipe',
    stderr: 'pipe'
  })
  if (proc.exitCode !== 0) return null
  const commonDir = proc.stdout.toString().trim()
  if (!commonDir) return null
  const abs = path.resolve(REPO_DIR, commonDir)
  return path.basename(abs) === '.git' ? path.dirname(abs) : null
}

function resolveServerBinary(explicit?: string): string {
  const candidates: string[] = []
  if (explicit) candidates.push(path.resolve(explicit))
  const fromEnv = (process.env.TROUPE_SERVER_BIN ?? process.env.TERMUL_SERVER_BIN)?.trim()
  if (fromEnv) candidates.push(path.resolve(fromEnv))
  candidates.push(
    path.join(REPO_DIR, 'src-tauri/target/release/troupe-server'),
    path.join(REPO_DIR, 'src-tauri/target/debug/troupe-server')
  )
  const commonRoot = resolveGitCommonRoot()
  if (commonRoot && commonRoot !== REPO_DIR) {
    candidates.push(
      path.join(commonRoot, 'src-tauri/target/release/troupe-server'),
      path.join(commonRoot, 'src-tauri/target/debug/troupe-server')
    )
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('no troupe-server binary found: pass --server-bin or set TROUPE_SERVER_BIN')
}

function resolveRuneWebDir(explicit?: string): string {
  const candidates: string[] = []
  if (explicit) candidates.push(path.resolve(explicit))
  const fromEnv = (process.env.TROUPE_RUNE_WEB_DIR ?? process.env.TROUPE_RUNE_TROUPE_WEB)?.trim()
  if (fromEnv) candidates.push(path.resolve(fromEnv))
  candidates.push(path.join(REPO_DIR, 'apps/rune/target/web-troupe'))
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'app_bg.wasm'))) return candidate
  }
  throw new Error(
    'no Rune web bundle found (missing app_bg.wasm): pass --rune-web-dir or set TROUPE_RUNE_WEB_DIR'
  )
}

function resolveBombadilBinary(): string {
  const local = path.join(REPO_DIR, 'node_modules/.bin/bombadil')
  if (existsSync(local)) return local
  return 'bombadil'
}

function newestPlaywrightChrome(): string | undefined {
  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() || path.join(os.homedir(), '.cache/ms-playwright')
  if (!existsSync(cacheDir)) return undefined
  const revisions = readdirSync(cacheDir)
    .map((entry) => {
      const match = entry.match(/^chromium-(\d+)$/)
      return match ? { entry, rev: Number(match[1]) } : null
    })
    .filter((item): item is { entry: string; rev: number } => item !== null)
    .sort((a, b) => b.rev - a.rev)
  for (const { entry } of revisions) {
    for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
      const candidate = path.join(cacheDir, entry, rel)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

async function resolveChromeExecutable(): Promise<string | undefined> {
  const fromEnv = process.env.CHROME?.trim()
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = Bun.which(bin)
    if (found) return found
  }
  const cached = newestPlaywrightChrome()
  if (cached) return cached
  try {
    const { chromium } = await import('playwright')
    const pwPath = chromium.executablePath()
    if (pwPath && existsSync(pwPath)) return pwPath
  } catch {
    // Playwright unavailable; let Bombadil perform its own lookup.
  }
  return undefined
}

function parseCliArgs(argv: string[]): RunOptions {
  let client: UiClient = 'react'
  let minutes = 5
  let port: number | undefined
  let zoom = 1.0
  let profile: ViewportProfile = 'desktop'
  let width: number | undefined
  let height: number | undefined
  let outDir: string | undefined
  let serverBin: string | undefined
  let runeWebDir: string | undefined
  let specPath = path.join(import.meta.dir, 'troupe.bombadil.ts')
  let firstAction: string | undefined
  let token = TOKEN
  let keepState = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    switch (arg) {
      case '--client': {
        const value = next()
        if (value !== 'react' && value !== 'rune') {
          throw new Error(`invalid --client "${value}" (expected react or rune)`)
        }
        client = value
        break
      }
      case '--minutes':
        minutes = Number(next())
        break
      case '--port':
        port = Number(next())
        break
      case '--zoom':
        zoom = Number(next())
        break
      case '--profile':
        profile = parseViewportProfile(next())
        break
      case '--width':
        width = Number(next())
        break
      case '--height':
        height = Number(next())
        break
      case '--out':
        outDir = path.resolve(next())
        break
      case '--server-bin':
        serverBin = next()
        break
      case '--rune-web-dir':
        runeWebDir = next()
        break
      case '--spec':
        specPath = path.resolve(next())
        break
      case '--first-action':
        firstAction = next()
        break
      case '--token':
        token = next()
        break
      case '--keep-state':
        keepState = true
        break
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: bun tools/bombadil/run.ts [options]',
            '  --client <react|rune>        Client to explore (default: react)',
            '  --minutes <N>                Exploration duration in minutes (default: 5)',
            '  --port <8190-8199>           Test server port (default: first free in 8190-8199)',
            '  --zoom <number>              Seeded interface zoom level (default: 1.0)',
            '  --profile <desktop|compact|phone>  Viewport profile (default: desktop 1280x800)',
            '  --width <px> --height <px>   Override viewport dimensions',
            '  --out <dir>                  Output directory for trace.bin, trace.jsonl, states.jsonl, server.log',
            '  --server-bin <path>          Path to troupe-server binary',
            '  --rune-web-dir <dir>         Path to built troupe-web directory (required for --client rune)',
            '  --spec <path>                Bombadil spec file (default: tools/bombadil/troupe.bombadil.ts)',
            '  --first-action <role:name>   Force the first exploration pressByName action',
            '  --keep-state                 Keep temporary server state dir on exit'
          ].join('\n')
        )
        process.exit(0)
        break
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`invalid --minutes ${minutes} (expected positive number)`)
  }
  if (!Number.isFinite(zoom) || zoom < 0.5 || zoom > 2.5) {
    throw new Error(`invalid --zoom ${zoom} (expected 0.5..2.5)`)
  }
  if (port !== undefined) {
    validatePort(port)
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return {
    client,
    minutes,
    port,
    zoom,
    profile,
    width,
    height,
    outDir: outDir ?? path.join(os.tmpdir(), 'troupe-bombadil', `${client}-${stamp}`),
    serverBin,
    runeWebDir,
    specPath,
    firstAction,
    token,
    keepState
  }
}

async function stopPid(pid: number, label: string): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await Bun.sleep(100)
  }
  console.error(`[bombadil] ${label} did not exit on SIGTERM; sending SIGKILL`)
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already exited
  }
}

function dumpTraceJsonl(
  bombadilBin: string,
  traceBinPath: string,
  traceJsonlPath: string
): boolean {
  if (!existsSync(traceBinPath)) return false
  const proc = Bun.spawnSync([bombadilBin, 'trace', '--json', traceBinPath], {
    stdout: 'pipe',
    stderr: 'pipe'
  })
  if (proc.exitCode !== 0 && proc.stdout.byteLength === 0) {
    console.error('[bombadil] trace dump failed')
    return false
  }
  writeFileSync(traceJsonlPath, proc.stdout, { flag: 'wx', mode: 0o600 })
  return true
}

export async function runBombadil(opts: RunOptions): Promise<number> {
  if (opts.port !== undefined) {
    validatePort(opts.port)
  }

  // Guard 1: Check gh auth BEFORE starting any server.
  // If caller explicitly passed GH_CONFIG_DIR or GH_TOKEN/GITHUB_TOKEN, test that env so
  // pointing GH_CONFIG_DIR at a real gh login fails fast before spawning a server.
  // Otherwise, isolate with a fresh empty temp dir and empty tokens, then still verify.
  let createdGhDir: string | null = null
  if (process.env.GH_CONFIG_DIR?.trim()) {
    throw new Error('refusing caller-set GH_CONFIG_DIR; an empty fresh directory is required')
  }
  createdGhDir = mkdtempSync(path.join(os.tmpdir(), 'bombadil-gh-'))
  const ghConfigDir = createdGhDir
  const ghCheckEnv: Record<string, string | undefined> = {
    ...process.env,
    GH_CONFIG_DIR: ghConfigDir,
    GH_TOKEN: '',
    GITHUB_TOKEN: ''
  }
  try {
    checkGhAuthIsolated(ghCheckEnv)
  } catch (error) {
    if (createdGhDir) rmSync(createdGhDir, { recursive: true, force: true })
    throw error
  }

  // Guard 2: Resolve port strictly inside 8190-8199 and resolve binaries.
  const port = await pickPort(opts.port)
  validatePort(port)
  const serverBin = resolveServerBinary(opts.serverBin)
  const runeWebDir = opts.client === 'rune' ? resolveRuneWebDir(opts.runeWebDir) : undefined
  const bombadilBin = resolveBombadilBinary()

  mkdirSync(opts.outDir, { recursive: true, mode: 0o700 })
  const stateDir = mkdtempSync(path.join(os.tmpdir(), `bombadil-state-${port}-`))
  const homeDir = path.join(stateDir, 'home')
  mkdirSync(homeDir, { recursive: true })

  const stateLogPath = path.join(stateDir, 'server.log')
  const outLogPath = path.join(opts.outDir, 'server.log')
  const traceBinPath = path.join(opts.outDir, 'trace.bin')
  const traceJsonlPath = path.join(opts.outDir, 'trace.jsonl')
  const statesJsonlPath = path.join(opts.outDir, 'states.jsonl')

  const serverArgs = [...seededServerArgs({ port, stateDir })]
  if (runeWebDir) {
    serverArgs.push('--experimental-rune-client', '--rune-web-dir', runeWebDir)
  }

  const serverEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local/share'),
    XDG_STATE_HOME: path.join(homeDir, '.local/state'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    GH_CONFIG_DIR: ghConfigDir,
    GH_TOKEN: '',
    GITHUB_TOKEN: '',
    TROUPE_WEB_AUTH_TOKEN: opts.token,
    RUST_LOG: 'termul_manager_lib=info'
  }

  const logFd = openSync(stateLogPath, 'wx', 0o600)
  const serverProc = Bun.spawn([serverBin, ...serverArgs], {
    env: serverEnv,
    stdout: logFd,
    stderr: logFd
  })
  closeSync(logFd)
  const serverPid = serverProc.pid
  console.error(`[bombadil] started troupe-server on port ${port}`)

  let bombadilProc: ReturnType<typeof Bun.spawn> | null = null
  let interruptedSignal: NodeJS.Signals | null = null
  let cleanedUp = false

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return
    cleanedUp = true
    await stopPid(serverPid, 'troupe-server')
    await Promise.race([serverProc.exited, Bun.sleep(1_000)])
    if (existsSync(stateLogPath)) {
      try {
        copyFileSync(stateLogPath, outLogPath)
      } catch {
        // best-effort copy
      }
    }
    if (!opts.keepState) {
      rmSync(stateDir, { recursive: true, force: true })
    }
    if (createdGhDir) {
      rmSync(createdGhDir, { recursive: true, force: true })
    }
  }

  const onSignal = (sig: NodeJS.Signals) => {
    if (interruptedSignal) return
    interruptedSignal = sig
    console.error(`[bombadil] received ${sig}, stopping explorer and server`)
    if (bombadilProc && bombadilProc.exitCode === null) {
      try {
        process.kill(bombadilProc.pid, 'SIGINT')
      } catch {
        // already gone
      }
    }
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    await seedServer({
      port,
      token: opts.token,
      root: stateDir,
      home: homeDir,
      deviceId: DEFAULT_DEVICE_ID,
      zoom: opts.zoom,
      profile: opts.profile
    })
    console.error(`[bombadil] seeded port ${port} (zoom=${opts.zoom}, profile=${opts.profile})`)

    if (interruptedSignal) {
      await cleanup()
      return interruptedSignal === 'SIGINT' ? 130 : 143
    }

    const viewport = VIEWPORT_PROFILES[opts.profile]
    const width = opts.width ?? viewport.width
    const height = opts.height ?? viewport.height
    const seconds = Math.max(1, Math.round(opts.minutes * 60))
    const query = opts.firstAction
      ? `?bombadil_first_action=${encodeURIComponent(opts.firstAction)}`
      : ''
    const originUrl =
      opts.client === 'rune'
        ? `http://127.0.0.1:${port}/rune/${query}#token=${encodeURIComponent(opts.token)}`
        : `http://127.0.0.1:${port}/${query}#token=${encodeURIComponent(opts.token)}`

    const bombadilArgs = [
      'browser',
      'test',
      originUrl,
      opts.specPath,
      '--headless',
      '--no-sandbox',
      '--width',
      String(width),
      '--height',
      String(height),
      '--time-limit',
      `${seconds}s`,
      '--output-path',
      traceBinPath,
      '--output-path-overwrite'
    ]

    const chromePath = await resolveChromeExecutable()
    const bombadilEnv: Record<string, string | undefined> = {
      ...process.env,
      GH_CONFIG_DIR: ghConfigDir,
      GH_TOKEN: '',
      GITHUB_TOKEN: ''
    }
    if (chromePath) {
      bombadilEnv.CHROME = chromePath
    }

    bombadilProc = Bun.spawn([bombadilBin, ...bombadilArgs], {
      cwd: REPO_DIR,
      env: bombadilEnv,
      stdout: 'ignore',
      stderr: 'ignore'
    })

    const exitCode = await bombadilProc.exited
    await cleanup()

    let stateCount = 0
    let violationCount = 0
    let knownConsoleErrors = 0
    if (dumpTraceJsonl(bombadilBin, traceBinPath, traceJsonlPath)) {
      const converted = convertTraceJsonlFile(traceJsonlPath, statesJsonlPath)
      stateCount = converted.written
      violationCount = converted.violations
      knownConsoleErrors = converted.knownConsoleErrors
    }

    console.log(
      `${opts.client}: ${stateCount} states, ${violationCount} violations (${knownConsoleErrors} known console errors), trace ${traceBinPath}`
    )
    if (interruptedSignal) {
      return interruptedSignal === 'SIGINT' ? 130 : 143
    }
    // Bombadil exits 0 (no violations) or 2 (violations recorded in trace); both are completed runs.
    return exitCode === 0 || exitCode === 2 ? 0 : exitCode
  } catch (error) {
    await cleanup()
    throw error
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

if (import.meta.main) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    const code = await runBombadil(opts)
    process.exit(code)
  } catch (error) {
    console.error(`[bombadil] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
