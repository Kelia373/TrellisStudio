/**
 * OS process counters (CAP-3, Layer 3) — Windows only, as specced.
 *
 * Samples the `msedgewebview2` children of the PID tree the runner spawned
 * (root exe → children, recursively) via PowerShell `Get-CimInstance
 * Win32_Process` (for parentage + CommandLine) and `Get-Process` (for the
 * counters). Only processes under the spawned root are ever counted, so other
 * WebView2 apps on the machine never contaminate the numbers (spec Isolation
 * requirement).
 *
 * WebView2 processes are split by role parsed from `--type=` in CommandLine
 * (no `--type=` = Browser): Renderer / GPU / Browser / Utility / Other, with
 * a Total aggregate. CPU % is computed per PID from the delta of
 * `TotalProcessorTime` between samples (normalized by wall time and logical
 * core count). A PID that appears mid-window starts at delta 0 and an exited
 * PID drops out of the delta set, so child process switches never produce a
 * false CPU spike or a negative value.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  MetricSample,
  ProcessChurnEvent,
  ProcessMetricRole,
  ProcessMetrics,
  ProcessRoleSeries,
  WebViewRole
} from '../types.ts'

const execFileAsync = promisify(execFile)

export const WEBVIEW_ROLES: readonly WebViewRole[] = [
  'Renderer',
  'GPU',
  'Browser',
  'Utility',
  'Other'
] as const
export const PROCESS_METRIC_ROLES: readonly ProcessMetricRole[] = [
  ...WEBVIEW_ROLES,
  'Total'
] as const

export interface ProcessSample {
  t: number
  pid: number
  name: string
  parentPid: number | null
  /** Win32_Process CommandLine; read only to classify WebView2 roles. */
  commandLine: string
  privateBytes: number
  workingSet: number
  cpuSeconds: number
}

/** PowerShell snippet that walks the child tree of a root PID and samples. */
export function buildQueryScript(rootPid: number): string {
  // Build the descendant set via BFS over Win32_Process ParentProcessId,
  // then join Get-Process for the counters. Output as JSON.
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine',
    '$byParent = @{}',
    'foreach ($p in $all) { $key = [int]$p.ParentProcessId; if (-not $byParent.ContainsKey($key)) { $byParent[$key] = @() }; $byParent[$key] += $p }',
    `$seen = New-Object System.Collections.Generic.HashSet[int]`,
    `$queue = New-Object System.Collections.Generic.Queue[int]`,
    `$queue.Enqueue(${rootPid})`,
    `[void]$seen.Add(${rootPid})`,
    'while ($queue.Count -gt 0) {',
    '  $cur = $queue.Dequeue()',
    '  if ($byParent.ContainsKey($cur)) {',
    '    foreach ($child in $byParent[$cur]) {',
    '      $cpid = [int]$child.ProcessId',
    '      if (-not $seen.Contains($cpid)) { [void]$seen.Add($cpid); $queue.Enqueue($cpid) }',
    '    }',
    '  }',
    '}',
    '$procs = @($all | Where-Object { $seen.Contains([int]$_.ProcessId) })',
    '$out = @()',
    'foreach ($p in $procs) {',
    '  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue',
    '  if ($gp) {',
    '    $out += [pscustomobject]@{',
    '      pid = $p.ProcessId',
    '      name = $p.Name',
    '      parentPid = $p.ParentProcessId',
    '      commandLine = [string]$p.CommandLine',
    '      privateBytes = $gp.PrivateMemorySize64',
    '      workingSet = $gp.WorkingSet64',
    '      cpuSeconds = $gp.TotalProcessorTime.TotalSeconds',
    '    }',
    '  }',
    '}',
    '$out | ConvertTo-Json -Compress'
  ].join('\n')
}

/**
 * Classify a process as a WebView2 role, or null when it is not a
 * `msedgewebview2` process. Role comes from `--type=` in CommandLine;
 * WebView2's browser process has no `--type=` switch.
 */
export function classifyWebViewRole(name: string, commandLine: string): WebViewRole | null {
  if (!/msedgewebview2/i.test(name)) return null
  const match = /(?:^|[\s"])--type=([^\s"']+)/i.exec(commandLine ?? '')
  if (!match) return 'Browser'
  const type = match[1].toLowerCase()
  if (type === 'renderer') return 'Renderer'
  if (type === 'gpu-process' || type === 'gpu') return 'GPU'
  if (type === 'utility') return 'Utility'
  return 'Other'
}

/**
 * Keep only samples that belong to the root PID's descendant tree. The
 * PowerShell query already does this walk, but re-filtering the parsed
 * snapshot makes the isolation invariant hold even when the snapshot is
 * stubbed or a PID was recycled between the CIM query and the parse.
 */
export function filterProcessSubtree(samples: ProcessSample[], rootPid: number): ProcessSample[] {
  const included = new Set<number>([rootPid])
  let changed = true
  while (changed) {
    changed = false
    for (const sample of samples) {
      if (included.has(sample.pid)) continue
      if (sample.parentPid !== null && included.has(sample.parentPid)) {
        included.add(sample.pid)
        changed = true
      }
    }
  }
  return samples.filter((sample) => included.has(sample.pid))
}

/** Parse PowerShell JSON output into ProcessSample records (subtree-filtered). */
export function parseProcessTreeOutput(stdout: string, rootPid?: number): ProcessSample[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim() || '[]')
  } catch {
    return []
  }
  const raw = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object'
      ? [parsed]
      : []
  const samples: ProcessSample[] = raw
    .filter((p): p is Record<string, unknown> => p !== null && typeof p === 'object')
    .map((p) => ({
      t: 0,
      pid: Number(p.pid),
      name: String(p.name ?? ''),
      parentPid: p.parentPid != null ? Number(p.parentPid) : null,
      commandLine: String(p.commandLine ?? ''),
      privateBytes: Number(p.privateBytes ?? 0),
      workingSet: Number(p.workingSet ?? 0),
      cpuSeconds: Number(p.cpuSeconds ?? 0)
    }))
    .filter((s) => Number.isFinite(s.pid))
  return rootPid !== undefined ? filterProcessSubtree(samples, rootPid) : samples
}

export interface SampleProcessTreeOptions {
  /** Test seam: stub the PowerShell invocation, returning its raw JSON stdout. */
  runQuery?: (script: string) => Promise<string>
}

/** One sampling invocation. Returns the samples plus wall ms for cadence. */
export async function sampleProcessTree(
  rootPid: number,
  opts: SampleProcessTreeOptions = {}
): Promise<{ samples: ProcessSample[]; tookMs: number }> {
  const started = Date.now()
  const script = buildQueryScript(rootPid)
  let stdout = ''
  try {
    if (opts.runQuery) {
      stdout = await opts.runQuery(script)
    } else {
      const result = await execFileAsync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
      )
      stdout = result.stdout
    }
  } catch {
    // PowerShell failed or emitted nothing — surface an empty sample; the
    // collector records the gap explicitly (never silently).
    return { samples: [], tookMs: Date.now() - started }
  }
  const tookMs = Date.now() - started
  return { samples: parseProcessTreeOutput(stdout, rootPid), tookMs }
}

/** Logical processor count for CPU% normalization. */
export function logicalCoreCount(): number {
  return (
    (typeof navigator !== 'undefined' && Number(navigator.hardwareConcurrency) > 0
      ? Number(navigator.hardwareConcurrency)
      : 0) ||
    Number(process.env.NUMBER_OF_PROCESSORS) ||
    8
  )
}

export interface RoleTotals {
  privateBytes: number
  workingSet: number
  cpuPercent: number
}

export interface RoleWindowSnapshot {
  roles: Record<ProcessMetricRole, RoleTotals>
  /** WebView2 PIDs first seen in this sample window. */
  addedPids: number[]
  /** WebView2 PIDs present in the previous sample and gone now. */
  exitedPids: number[]
}

export interface CpuDeltaState {
  lastCpuSeconds: Map<number, number>
}

function emptyRoleTotals(): Record<ProcessMetricRole, RoleTotals> {
  const out = {} as Record<ProcessMetricRole, RoleTotals>
  for (const role of PROCESS_METRIC_ROLES) {
    out[role] = { privateBytes: 0, workingSet: 0, cpuPercent: 0 }
  }
  return out
}

/**
 * Aggregate one snapshot into per-role memory + CPU%. CPU uses the per-PID
 * delta against `state.lastCpuSeconds`: a newly seen PID contributes 0 (its
 * lifetime CPU is not a spike in this window), an exited PID is dropped, and
 * a negative delta (PID reuse / counter reset) clamps to 0. Mutates `state`
 * to the current WebView2 PID set.
 */
export function computeRoleSnapshot(
  samples: ProcessSample[],
  state: CpuDeltaState,
  dWallMs: number,
  cores: number
): RoleWindowSnapshot {
  const roles = emptyRoleTotals()
  const cpuDeltaByRole = {} as Record<ProcessMetricRole, number>
  for (const role of PROCESS_METRIC_ROLES) cpuDeltaByRole[role] = 0
  const addedPids: number[] = []
  const nextCpu = new Map<number, number>()
  const currentPids = new Set<number>()

  for (const sample of samples) {
    const role = classifyWebViewRole(sample.name, sample.commandLine)
    if (!role) continue
    currentPids.add(sample.pid)
    nextCpu.set(sample.pid, sample.cpuSeconds)
    const prev = state.lastCpuSeconds.get(sample.pid)
    let delta = 0
    if (prev === undefined) {
      addedPids.push(sample.pid)
    } else {
      delta = Math.max(0, sample.cpuSeconds - prev)
    }
    roles[role].privateBytes += sample.privateBytes
    roles[role].workingSet += sample.workingSet
    roles.Total.privateBytes += sample.privateBytes
    roles.Total.workingSet += sample.workingSet
    cpuDeltaByRole[role] += delta
    cpuDeltaByRole.Total += delta
  }

  const exitedPids: number[] = []
  for (const pid of state.lastCpuSeconds.keys()) {
    if (!currentPids.has(pid)) exitedPids.push(pid)
  }

  const safeCores = cores > 0 ? cores : 1
  for (const role of PROCESS_METRIC_ROLES) {
    if (dWallMs > 0) {
      const pct = (cpuDeltaByRole[role] / (dWallMs / 1000)) * (100 / safeCores)
      // A PID exit removes its future CPU contribution, never subtracts past
      // work; clamp defensively so no caller can observe a negative percent.
      roles[role].cpuPercent = Math.round(Math.max(0, pct) * 10) / 10
    }
  }

  state.lastCpuSeconds = nextCpu
  return {
    roles,
    addedPids: addedPids.sort((a, b) => a - b),
    exitedPids: exitedPids.sort((a, b) => a - b)
  }
}

export interface ProcessWindowOptions {
  /** Test seam: stub the snapshot source. */
  sample?: (rootPid: number) => Promise<{ samples: ProcessSample[]; tookMs: number }>
  /** Test seam: stub the inter-sample wait. */
  sleep?: (ms: number) => Promise<void>
  /** Test seam: clock for deterministic CPU percentages. */
  now?: () => number
  /** Test seam: fixed core count. */
  cores?: number
}

export interface ProcessWindowResult extends RoleWindowSnapshot {
  elapsedMs: number
  samples: ProcessSample[]
}

/**
 * Measure a short window over the root PID subtree: snapshot now, wait
 * `windowMs`, snapshot again, then aggregate per-role memory and CPU over the
 * window with the same per-PID delta rules as the collector. Used by the
 * minimize probe so its role-level numbers are comparable to collector runs.
 */
export async function measureProcessWindow(
  rootPid: number,
  windowMs = 800,
  opts: ProcessWindowOptions = {}
): Promise<ProcessWindowResult> {
  const sample = opts.sample ?? sampleProcessTree
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  const now = opts.now ?? (() => Date.now())
  const first = await sample(rootPid)
  const t0 = now()
  if (windowMs > 0) await sleep(windowMs)
  const second = await sample(rootPid)
  const elapsedMs = Math.max(1, now() - t0)
  const state: CpuDeltaState = { lastCpuSeconds: new Map() }
  for (const s of first.samples) {
    if (classifyWebViewRole(s.name, s.commandLine)) state.lastCpuSeconds.set(s.pid, s.cpuSeconds)
  }
  const snapshot = computeRoleSnapshot(
    second.samples,
    state,
    elapsedMs,
    opts.cores ?? logicalCoreCount()
  )
  return { ...snapshot, elapsedMs, samples: second.samples }
}

export interface ProcessCollector {
  /** Start sampling at the given cadence (ms). */
  start(rootPid: number, cadenceMs: number): void
  /** Stop sampling; return the collected series. */
  stop(): ProcessMetrics
  /** Sampling errors recorded as explicit gaps. */
  errors: string[]
}

export interface ProcessCollectorOptions {
  /** Test seam: stub the PowerShell snapshot source. */
  sample?: (rootPid: number) => Promise<{ samples: ProcessSample[]; tookMs: number }>
  /** Test seam: clock for cadence-independent unit tests. */
  now?: () => number
  /** Test seam: fixed logical core count. */
  cores?: number
}

function emptyRoleSeries(): Record<ProcessMetricRole, ProcessRoleSeries> {
  const out = {} as Record<ProcessMetricRole, ProcessRoleSeries>
  for (const role of PROCESS_METRIC_ROLES) {
    out[role] = { privateBytes: [], workingSet: [], cpuPercent: [] }
  }
  return out
}

/**
 * Fixed-cadence sampler. Each tick samples the whole spawned tree; WebView2
 * processes are split into Renderer / GPU / Browser / Utility / Other role
 * series plus a Total aggregate, and child PID churn is recorded explicitly.
 */
export function createProcessCollector(opts: ProcessCollectorOptions = {}): ProcessCollector {
  const sample = opts.sample ?? sampleProcessTree
  const nowFn = opts.now ?? (() => Date.now())
  const cores = opts.cores ?? logicalCoreCount()
  let timer: ReturnType<typeof setInterval> | null = null
  let startedAt = nowFn()
  let roles = emptyRoleSeries()
  let processes: Array<{
    pid: number
    name: string
    parentPid: number | null
    role: WebViewRole | null
  }> = []
  const childEvents: ProcessChurnEvent[] = []
  let addedChildCount = 0
  let exitedChildCount = 0
  const errors: string[] = []
  let cpuState: CpuDeltaState = { lastCpuSeconds: new Map() }
  let lastWall: number | null = null
  let knownChildPids = new Set<number>()

  const tick = async (rootPid: number): Promise<void> => {
    const { samples: rawSamples } = await sample(rootPid)
    const samples = filterProcessSubtree(rawSamples, rootPid)
    if (samples.length === 0) {
      if (errors.length < 20) errors.push(`sample at +${nowFn() - startedAt}ms returned nothing`)
      return
    }
    const now = nowFn()
    const t = now - startedAt

    const samplePids = new Set(samples.map((s) => s.pid))
    const currentChildPids = new Set<number>()
    for (const s of samples) {
      if (s.pid !== rootPid) currentChildPids.add(s.pid)
      const role = classifyWebViewRole(s.name, s.commandLine)
      const known = processes.some((p) => p.pid === s.pid)
      if (!known) processes.push({ pid: s.pid, name: s.name, parentPid: s.parentPid, role })
      else {
        const entry = processes.find((p) => p.pid === s.pid)
        if (entry) entry.role = role
      }
    }
    const added = [...currentChildPids].filter((pid) => !knownChildPids.has(pid))
    const exited = [...knownChildPids].filter((pid) => !samplePids.has(pid))
    if (added.length > 0 || exited.length > 0) {
      added.sort((a, b) => a - b)
      exited.sort((a, b) => a - b)
      childEvents.push({ t, addedPids: added, exitedPids: exited })
      addedChildCount += added.length
      exitedChildCount += exited.length
    }
    knownChildPids = currentChildPids

    const webviewSamples = samples.filter(
      (s) => classifyWebViewRole(s.name, s.commandLine) !== null
    )
    if (webviewSamples.length === 0) {
      // The webview children may not exist yet during app boot; only record
      // a gap once the app has had time to create them.
      lastWall = now
      if (t > 10_000 && errors.length < 20) {
        errors.push(`no msedgewebview2 child in tree at +${t}ms`)
      }
      return
    }

    const dWall = lastWall === null ? 0 : now - lastWall
    const snapshot = computeRoleSnapshot(samples, cpuState, dWall, cores)
    for (const role of PROCESS_METRIC_ROLES) {
      roles[role].privateBytes.push({ t, value: snapshot.roles[role].privateBytes })
      roles[role].workingSet.push({ t, value: snapshot.roles[role].workingSet })
      roles[role].cpuPercent.push({ t, value: snapshot.roles[role].cpuPercent })
    }
    lastWall = now
  }

  const resetRunState = (): void => {
    startedAt = nowFn()
    roles = emptyRoleSeries()
    processes = []
    childEvents.length = 0
    addedChildCount = 0
    exitedChildCount = 0
    errors.length = 0
    cpuState = { lastCpuSeconds: new Map() }
    lastWall = null
    knownChildPids = new Set<number>()
  }

  return {
    errors,
    start(rootPid: number, cadenceMs: number): void {
      if (timer) clearInterval(timer)
      resetRunState()
      const runTick = () => {
        void tick(rootPid).catch((err: unknown) => {
          if (errors.length < 20) errors.push(`tick failed: ${String(err)}`)
        })
      }
      runTick()
      timer = setInterval(runTick, cadenceMs)
    },
    stop(): ProcessMetrics {
      if (timer) clearInterval(timer)
      timer = null
      const copy = (series: MetricSample[]): MetricSample[] => series.map((s) => ({ ...s }))
      const roleCopy = {} as Record<ProcessMetricRole, ProcessRoleSeries>
      for (const role of PROCESS_METRIC_ROLES) {
        roleCopy[role] = {
          privateBytes: copy(roles[role].privateBytes),
          workingSet: copy(roles[role].workingSet),
          cpuPercent: copy(roles[role].cpuPercent)
        }
      }
      return {
        privateBytes: roleCopy.Total.privateBytes,
        workingSet: roleCopy.Total.workingSet,
        cpuPercent: roleCopy.Total.cpuPercent,
        roles: roleCopy,
        childEvents: childEvents.map((e) => ({
          t: e.t,
          addedPids: [...e.addedPids],
          exitedPids: [...e.exitedPids]
        })),
        addedChildCount,
        exitedChildCount,
        processes: processes.map((p) => ({ ...p }))
      }
    }
  }
}
