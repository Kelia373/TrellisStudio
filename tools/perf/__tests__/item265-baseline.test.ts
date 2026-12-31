import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyProcess } from '../metrics/end-snapshot.ts'
import {
  buildQueryScript,
  classifyWebViewRole,
  computeRoleSnapshot,
  createProcessCollector,
  measureProcessWindow,
  type ProcessSample,
  parseProcessTreeOutput
} from '../metrics/process-collector.ts'
import {
  APP_DATA_ROOT_ENV,
  assertOwnedPath,
  buildAppEnv,
  createRunIsolation,
  EXE_NAMES,
  pickAppExe,
  removeOwnedDir,
  resolveAppExe
} from '../runner/launch.ts'

const tmpDirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function sample(
  pid: number,
  name: string,
  commandLine: string,
  parentPid: number | null,
  overrides: Partial<ProcessSample> = {}
): ProcessSample {
  return {
    t: 0,
    pid,
    name,
    commandLine,
    parentPid,
    privateBytes: 100,
    workingSet: 50,
    cpuSeconds: 0,
    ...overrides
  }
}

describe('Item #265 scenario 1: process tree isolation + WebView2 roles', () => {
  it('query reads CommandLine from Win32_Process and roots the walk at rootPid', () => {
    const script = buildQueryScript(4242)
    expect(script).toContain('Select-Object ProcessId, ParentProcessId, Name, CommandLine')
    expect(script).toContain('$queue.Enqueue(4242)')
  })

  it('classifies Renderer / GPU / Browser / Utility / Other from --type=', () => {
    expect(
      classifyWebViewRole('msedgewebview2.exe', '"C:\\x\\msedgewebview2.exe" --type=renderer --x')
    ).toBe('Renderer')
    expect(classifyWebViewRole('msedgewebview2.exe', 'msedgewebview2.exe --type=gpu-process')).toBe(
      'GPU'
    )
    expect(classifyWebViewRole('msedgewebview2.exe', 'msedgewebview2.exe --foo')).toBe('Browser')
    expect(
      classifyWebViewRole(
        'msedgewebview2.exe',
        'msedgewebview2.exe --type=utility --utility-sub-type=x'
      )
    ).toBe('Utility')
    expect(
      classifyWebViewRole('msedgewebview2.exe', 'msedgewebview2.exe --type=crashpad-handler')
    ).toBe('Other')
    expect(
      classifyWebViewRole('trellis-studio.exe', 'trellis-studio.exe --type=renderer')
    ).toBeNull()
  })

  it('drops unrelated machine-wide msedgewebview2 processes from the snapshot', () => {
    const root = sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1)
    const browser = sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe --user-data-dir=x', 100)
    const renderer = sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101)
    const gpu = sample(103, 'msedgewebview2.exe', 'msedgewebview2.exe --type=gpu-process', 101)
    const utility = sample(104, 'msedgewebview2.exe', 'msedgewebview2.exe --type=utility', 101)
    const other = sample(105, 'msedgewebview2.exe', 'msedgewebview2.exe --type=ppapi', 101)
    const unrelatedRoot = sample(900, 'msedgewebview2.exe', 'msedgewebview2.exe', 1)
    const unrelatedChild = sample(
      901,
      'msedgewebview2.exe',
      'msedgewebview2.exe --type=renderer',
      900
    )
    const json = JSON.stringify([
      root,
      browser,
      renderer,
      gpu,
      utility,
      other,
      unrelatedRoot,
      unrelatedChild
    ])
    const parsed = parseProcessTreeOutput(json, 100)
    expect(parsed.map((p) => p.pid).sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104, 105])
    expect(parsed.some((p) => p.pid === 900 || p.pid === 901)).toBe(false)
    expect(parsed.find((p) => p.pid === 102)?.commandLine).toContain('--type=renderer')
  })

  it('splits roles + Total and never produces negative or new-pid CPU spikes', () => {
    const state = {
      lastCpuSeconds: new Map<number, number>([
        [102, 10],
        [103, 5]
      ])
    }
    const samples = [
      sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
        cpuSeconds: 12,
        privateBytes: 200,
        workingSet: 80
      }),
      sample(106, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
        cpuSeconds: 500, // brand-new process: full lifetime CPU must NOT spike
        privateBytes: 300,
        workingSet: 90
      })
      // PID 103 (GPU) exited this window.
    ]
    const snap = computeRoleSnapshot(samples, state, 1000, 4)
    expect(snap.addedPids).toEqual([106])
    expect(snap.exitedPids).toEqual([103])
    expect(snap.roles.Renderer.privateBytes).toBe(500)
    expect(snap.roles.Renderer.workingSet).toBe(170)
    // Only the continuing PID's 2s delta counts: 2s / 1s * 100 / 4 cores = 50%
    expect(snap.roles.Renderer.cpuPercent).toBe(50)
    expect(snap.roles.Total.cpuPercent).toBe(50)
    expect(snap.roles.GPU.privateBytes).toBe(0)
    expect(snap.roles.GPU.cpuPercent).toBe(0)
    expect(snap.roles.Browser.cpuPercent).toBeGreaterThanOrEqual(0)
    expect(snap.roles.Utility.cpuPercent).toBeGreaterThanOrEqual(0)
    expect(snap.roles.Other.cpuPercent).toBeGreaterThanOrEqual(0)
    // Counter reset / PID reuse clamps to zero instead of negative.
    const reset = computeRoleSnapshot(
      [
        sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
          cpuSeconds: 1
        })
      ],
      { lastCpuSeconds: new Map([[102, 10]]) },
      1000,
      4
    )
    expect(reset.roles.Renderer.cpuPercent).toBe(0)
    expect(reset.roles.Total.cpuPercent).toBe(0)
  })

  it('collector reports per-role series, Total alias, and child PID churn events', async () => {
    const snapshots: ProcessSample[][] = [
      [
        sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1),
        sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe', 100, { cpuSeconds: 1 }),
        sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
          cpuSeconds: 10
        })
      ],
      [
        sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1),
        sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe', 100, { cpuSeconds: 1.5 }),
        sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
          cpuSeconds: 12
        }),
        sample(106, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
          cpuSeconds: 400
        })
      ],
      [
        sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1),
        sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe', 100, { cpuSeconds: 1.5 }),
        sample(106, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
          cpuSeconds: 401
        }),
        sample(107, 'msedgewebview2.exe', 'msedgewebview2.exe --type=gpu-process', 101, {
          cpuSeconds: 50
        })
      ]
    ]
    let calls = 0
    let clock = 0
    const collector = createProcessCollector({
      cores: 4,
      now: () => clock,
      sample: async () => {
        const idx = Math.min(calls, snapshots.length - 1)
        calls++
        clock += 1000
        return { samples: snapshots[idx], tookMs: 1 }
      }
    })
    collector.start(100, 5)
    const deadline = Date.now() + 1000
    while (calls < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5))
    }
    const metrics = collector.stop()

    expect(collector.errors).toEqual([])
    expect(calls).toBeGreaterThanOrEqual(3)
    expect(metrics.roles).toBeDefined()
    const roles = metrics.roles!
    expect(roles.Total.privateBytes.length).toBeGreaterThanOrEqual(3)
    expect(metrics.privateBytes).toEqual(roles.Total.privateBytes)
    expect(metrics.workingSet).toEqual(roles.Total.workingSet)
    expect(metrics.cpuPercent).toEqual(roles.Total.cpuPercent)
    // First sample: both webview pids are new -> 0 CPU, not lifetime CPU.
    expect(roles.Total.cpuPercent[0].value).toBe(0)
    // Second sample: continuing renderer + browser deltas only, new pid 106 = 0.
    // (2 + 0.5) / 1s * 100 / 4 = 62.5%.
    expect(roles.Total.cpuPercent[1].value).toBe(62.5)
    expect(roles.Renderer.cpuPercent[1].value).toBe(50)
    expect(roles.Browser.cpuPercent[1].value).toBe(12.5)
    // Third sample: renderer 102 exited, 106 continued with +1s, gpu 107 new.
    expect(roles.Total.cpuPercent[2].value).toBe(25)
    expect(roles.Renderer.cpuPercent[2].value).toBe(25)
    expect(roles.GPU.cpuPercent[2].value).toBe(0)
    for (const role of Object.values(roles)) {
      for (const point of role.cpuPercent) expect(point.value).toBeGreaterThanOrEqual(0)
    }
    // Child churn: 106 added, 102 exited in tick 2; 107 added in tick 3.
    const added = metrics.childEvents!.flatMap((e) => e.addedPids)
    const exited = metrics.childEvents!.flatMap((e) => e.exitedPids)
    expect(added).toEqual(expect.arrayContaining([101, 102, 106, 107]))
    expect(exited).toEqual(expect.arrayContaining([102]))
    expect(metrics.addedChildCount).toBeGreaterThanOrEqual(4)
    expect(metrics.exitedChildCount).toBeGreaterThanOrEqual(1)
    expect(metrics.processes.find((p) => p.pid === 102)?.role).toBe('Renderer')
  })

  it('measureProcessWindow reuses the role aggregator for minimize-probe phases', async () => {
    const first = [
      sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1),
      sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe', 100, { cpuSeconds: 5 }),
      sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
        cpuSeconds: 20
      })
    ]
    const second = [
      sample(100, 'trellis-studio.exe', 'trellis-studio.exe', 1),
      sample(101, 'msedgewebview2.exe', 'msedgewebview2.exe', 100, { cpuSeconds: 5.4 }),
      sample(102, 'msedgewebview2.exe', 'msedgewebview2.exe --type=renderer', 101, {
        cpuSeconds: 21,
        privateBytes: 700
      }),
      sample(103, 'msedgewebview2.exe', 'msedgewebview2.exe --type=gpu-process', 101, {
        cpuSeconds: 999, // new GPU process mid-window must not spike
        privateBytes: 300
      })
    ]
    let clock = 1000
    const result = await measureProcessWindow(100, 800, {
      cores: 4,
      now: () => clock,
      sample: async () => {
        const snapshot = clock === 1000 ? first : second
        clock += 1000
        return { samples: snapshot, tookMs: 1 }
      },
      sleep: async () => undefined
    })
    expect(result.elapsedMs).toBe(1000)
    expect(result.roles.Renderer.privateBytes).toBe(700)
    expect(result.roles.GPU.privateBytes).toBe(300)
    expect(result.roles.Browser.privateBytes).toBe(100)
    expect(result.roles.Total.privateBytes).toBe(1100)
    // (1 + 0.4) / 1s * 100 / 4 = 35%.
    expect(result.roles.Total.cpuPercent).toBe(35)
    expect(result.roles.GPU.cpuPercent).toBe(0)
    expect(result.addedPids).toEqual([103])
    expect(result.exitedPids).toEqual([])
  })
})

describe('Item #265 scenario 2: launcher picks new binary, isolates data, never deletes shared app data', () => {
  it('EXE_NAMES includes the tauri.conf mainBinaryName (trellis-studio.exe)', () => {
    const conf = JSON.parse(
      readFileSync(path.resolve(import.meta.dir, '../../../src-tauri/tauri.conf.json'), 'utf8')
    ) as { mainBinaryName: string }
    expect(conf.mainBinaryName).toBe('trellis-studio')
    expect(EXE_NAMES[0]).toBe(`${conf.mainBinaryName}.exe`)
    expect(EXE_NAMES).toContain('troupe.exe')
    expect(EXE_NAMES).toContain('termul-manager.exe')
  })

  it('picks the newest exe, including trellis-studio.exe, by mtime', () => {
    const dir = tempDir('perf-exe-')
    const trellis = path.join(dir, 'trellis-studio.exe')
    const troupe = path.join(dir, 'troupe.exe')
    writeFileSync(trellis, 'new')
    writeFileSync(troupe, 'old')
    const old = new Date(2020, 1, 1)
    const recent = new Date(2025, 1, 1)
    utimesSync(troupe, old, old)
    utimesSync(trellis, recent, recent)
    expect(pickAppExe([dir])).toBe(trellis)
    expect(resolveAppExe(undefined, { buildDirs: [dir] })).toBe(trellis)
    // A newer legacy build still wins by mtime (keeps compatibility).
    const newest = new Date(2026, 1, 1)
    utimesSync(troupe, newest, newest)
    expect(pickAppExe([dir])).toBe(troupe)
    expect(pickAppExe([path.join(dir, 'missing'), dir])).toBe(troupe)
    expect(pickAppExe([path.join(dir, 'missing')])).toBeNull()
  })

  it('creates per-run isolated dirs, writes preseed only there, and leaves shared sentinels intact', () => {
    const root = tempDir('perf-iso-')
    const sharedAppData = path.join(root, 'shared-appdata')
    const sharedLocal = path.join(root, 'shared-localappdata')
    const sharedDirA = path.join(sharedAppData, 'com.trellis-studio.app.dev')
    const sharedDirB = path.join(sharedLocal, 'com.trellis-studio.app.dev')
    mkdirSync(sharedDirA, { recursive: true })
    mkdirSync(sharedDirB, { recursive: true })
    const sentinelA = path.join(sharedDirA, 'sentinel.txt')
    const sentinelB = path.join(sharedDirB, 'termul-data.json')
    writeFileSync(sentinelA, 'user-dev-data')
    writeFileSync(sentinelB, '{"keep":true}')
    const oldAppData = process.env.APPDATA
    const oldLocal = process.env.LOCALAPPDATA
    process.env.APPDATA = sharedAppData
    process.env.LOCALAPPDATA = sharedLocal
    try {
      const iso = createRunIsolation('run-123', { resultsRoot: path.join(root, 'results') })
      expect(iso.dataRoot.startsWith(iso.runDir)).toBe(true)
      expect(iso.scratchDir.startsWith(iso.runDir)).toBe(true)
      const env = buildAppEnv({ PATH: 'x', APPDATA: sharedAppData }, 9222, iso)
      expect(env[APP_DATA_ROOT_ENV]).toBe(iso.dataRoot)
      expect(env.WEBVIEW2_USER_DATA_FOLDER).toBe(iso.scratchDir)
      expect(env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).toContain('--remote-debugging-port=9222')
      expect(env.TERMUL_DEV_ALLOW_ENGINE_DEBUG).toBe('1')
      // APPDATA inherited by the child is untouched; isolation comes from the override root.
      expect(env.APPDATA).toBe(sharedAppData)

      iso.writePreseed({ 'acp/agents': [{ id: 'perf' }] })
      const preseedFile = path.join(iso.dataRoot, 'termul-data.json')
      expect(existsSync(preseedFile)).toBe(true)
      expect(JSON.parse(readFileSync(preseedFile, 'utf8'))).toEqual({
        'acp/agents': { _version: 1, data: [{ id: 'perf' }] }
      })
      // Host logs/state land under the isolated root.
      mkdirSync(path.join(iso.dataRoot, 'logs'), { recursive: true })
      writeFileSync(path.join(iso.dataRoot, 'logs', 'termul.log'), 'x')
      writeFileSync(path.join(iso.scratchDir, 'cache.bin'), 'x')
      mkdirSync(iso.retryScratchDir, { recursive: true })

      iso.cleanup()
      expect(existsSync(iso.dataRoot)).toBe(false)
      expect(existsSync(iso.scratchDir)).toBe(false)
      expect(existsSync(iso.retryScratchDir)).toBe(false)
      expect(existsSync(iso.runDir)).toBe(true)

      // Shared %APPDATA%/%LOCALAPPDATA% sentinels are untouched.
      expect(readFileSync(sentinelA, 'utf8')).toBe('user-dev-data')
      expect(readFileSync(sentinelB, 'utf8')).toBe('{"keep":true}')
    } finally {
      if (oldAppData === undefined) delete process.env.APPDATA
      else process.env.APPDATA = oldAppData
      if (oldLocal === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = oldLocal
    }
  })

  it('refuses cleanup paths that escape the owned run dir', () => {
    const root = tempDir('perf-guard-')
    const iso = createRunIsolation('run-safe', { resultsRoot: root })
    expect(() => assertOwnedPath(iso.runDir, iso.runDir)).toThrow(/outside run dir/)
    expect(() =>
      assertOwnedPath(iso.runDir, path.join(root, 'com.trellis-studio.app.dev'))
    ).toThrow(/outside run dir/)
    expect(() => removeOwnedDir(iso.runDir, root)).toThrow(/outside run dir/)
    expect(() => createRunIsolation('../escape', { resultsRoot: root })).toThrow(/invalid runId/)
    // keepState keeps the per-run dirs.
    iso.cleanup(true)
    expect(existsSync(iso.dataRoot)).toBe(true)
    expect(existsSync(iso.scratchDir)).toBe(true)
  })

  it('end-snapshot role classifier aligns with the shared WebView2 classifier and new exe name', () => {
    expect(classifyProcess('msedgewebview2.exe', 'msedgewebview2.exe --type=renderer')).toBe(
      'renderer'
    )
    expect(classifyProcess('msedgewebview2.exe', 'msedgewebview2.exe --type=gpu-process')).toBe(
      'gpu'
    )
    expect(classifyProcess('msedgewebview2.exe', 'msedgewebview2.exe')).toBe('webviewOther')
    expect(classifyProcess('trellis-studio.exe', 'trellis-studio.exe')).toBe('host')
    expect(classifyProcess('bun.exe', 'bun tools/perf/fake-agent/fake-agent.ts')).toBe('fakeAgent')
    expect(classifyProcess('trellis-studio.exe', 'trellis-studio.exe --type=renderer')).toBe('host')
  })
})

describe('Item #265 scenario 4: old bypasses are gone and debug opt-in is preserved', () => {
  const root = path.resolve(import.meta.dir, '..')
  const launch = readFileSync(path.join(root, 'runner/launch.ts'), 'utf8')
  const probe = readFileSync(path.join(root, 'minimize-probe.ts'), 'utf8')
  const snapshot = readFileSync(path.join(root, 'metrics/end-snapshot.ts'), 'utf8')

  it('launch.ts has no shared app-data wipe/preseed bypass', () => {
    expect(launch).not.toContain('wipeDevAppData')
    expect(launch).not.toContain('writePreseedStore')
    expect(launch).not.toContain('process.env.APPDATA')
    expect(launch).not.toContain('process.env.LOCALAPPDATA')
    expect(launch).not.toContain('rmSync(path.join(root')
    expect(launch).toContain('TERMUL_DEV_ALLOW_ENGINE_DEBUG')
    expect(launch).toContain(APP_DATA_ROOT_ENV)
  })

  it('minimize-probe.ts has no old process-name lookup or machine-wide webview scan', () => {
    expect(probe).not.toContain('webviewStats')
    expect(probe).not.toContain('Get-Process troupe, termul-manager')
    expect(probe).not.toContain('Get-Process msedgewebview2')
    expect(probe).toContain('measureProcessWindow')
    expect(probe).toContain('phases.visible')
    expect(probe).toContain('phases.minimized')
    expect(probe).toContain('phases.restored')
  })

  it('end-snapshot.ts reads the isolated log dir instead of shared LOCALAPPDATA', () => {
    expect(snapshot).not.toContain('process.env.LOCALAPPDATA')
    expect(snapshot).not.toContain('com.trellis-studio.app.dev')
    expect(snapshot).toContain('sampleProcessTree')
  })
})
