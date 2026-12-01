/**
 * Convert a Bombadil `trace.jsonl` (from `bombadil trace --json <trace.bin>`)
 * into `states.jsonl`, with one normalized `UiState` and the action that led
 * to it per line.
 *
 * CLI usage:
 *   bun tools/bombadil/states.ts <trace.jsonl|run-dir> [states.jsonl]
 *   bun tools/bombadil/states.ts <trace.jsonl> --out -   # write to stdout
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fingerprint, isUiState, type UiState } from './ui-state'

export type StateRecord = UiState & {
  index: number
  timestamp: number | null
  fingerprint: string
  action: string | null
  violations: string[]
}

const KEY_NAMES: Record<number, string> = {
  8: 'Backspace',
  9: 'Tab',
  13: 'Enter',
  27: 'Escape',
  32: 'Space',
  37: 'ArrowLeft',
  38: 'ArrowUp',
  39: 'ArrowRight',
  40: 'ArrowDown',
  46: 'Delete'
}

interface RawFingerprint {
  role?: string | null
  tag?: string | null
  accessible_name?: string | null
  accessibleName?: string | null
  text_content?: string | null
  textContent?: string | null
  placeholder?: string | null
}

function formatClickLike(kind: string, payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return kind
  const obj = payload as { fingerprint?: RawFingerprint; point?: { x?: number; y?: number } }
  const fp = obj.fingerprint
  const role = fp?.role || fp?.tag || 'element'
  const name = (
    fp?.accessible_name ??
    fp?.accessibleName ??
    fp?.text_content ??
    fp?.textContent ??
    fp?.placeholder ??
    ''
  )
    .replace(/\s+/g, ' ')
    .trim()
  if (name) return `${kind}(${role}, ${JSON.stringify(name)})`
  if (obj.point && typeof obj.point.x === 'number' && typeof obj.point.y === 'number') {
    return `${kind}(${Math.round(obj.point.x)}, ${Math.round(obj.point.y)})`
  }
  return kind
}

export function formatAction(action: unknown): string | null {
  if (action === null || action === undefined) return null
  if (typeof action === 'string') return action
  if (typeof action !== 'object') return String(action)
  const record = action as Record<string, unknown>
  const [kind] = Object.keys(record)
  if (!kind) return null
  const payload = record[kind]

  if (kind === 'Custom' && typeof payload === 'object' && payload !== null) {
    const custom = payload as { name?: string; arguments?: unknown[]; args?: unknown[] }
    const name = custom.name ?? 'custom'
    const args = Array.isArray(custom.arguments)
      ? custom.arguments
      : Array.isArray(custom.args)
        ? custom.args
        : []
    if (name === 'pressByName' && args.length >= 2 && typeof args[0] === 'string') {
      return `pressByName(${args[0]}, ${JSON.stringify(args[1])})`
    }
    return `${name}(${args.map((a) => JSON.stringify(a)).join(', ')})`
  }
  if (kind === 'Click' || kind === 'DoubleClick') {
    return formatClickLike(kind, payload)
  }
  if (kind === 'TypeText' && typeof payload === 'object' && payload !== null) {
    const text = (payload as { text?: unknown }).text
    return `TypeText(${JSON.stringify(typeof text === 'string' ? text : '')})`
  }
  if (kind === 'PressKey' && typeof payload === 'object' && payload !== null) {
    const code = (payload as { code?: unknown }).code
    if (typeof code === 'number') {
      return `PressKey(${KEY_NAMES[code] ?? code})`
    }
  }
  if (
    (kind === 'ScrollUp' || kind === 'ScrollDown') &&
    typeof payload === 'object' &&
    payload !== null
  ) {
    const distance = (payload as { distance?: unknown }).distance
    if (typeof distance === 'number') return `${kind}(${Math.round(distance)})`
  }
  return `${kind}(${JSON.stringify(payload)})`
}

function formatViolation(entry: unknown): string {
  if (typeof entry === 'string') return entry
  if (typeof entry !== 'object' || entry === null) return String(entry)
  const v = entry as Record<string, unknown>
  if (typeof v.property === 'string') return v.property
  if (typeof v.name === 'string') return v.name
  const keys = Object.keys(v)
  if (keys.length === 1) {
    const key = keys[0]!
    const inner = v[key]
    if (typeof inner === 'object' && inner !== null) {
      const innerObj = inner as Record<string, unknown>
      if (typeof innerObj.name === 'string') return innerObj.name
      if (typeof innerObj.message === 'string') return `${key}: ${innerObj.message}`
    }
    return key
  }
  return JSON.stringify(entry)
}

// Match only the pre-existing messages documented in README.md.
export function isKnownConsoleViolation(entry: unknown): boolean {
  if (
    !entry ||
    typeof entry !== 'object' ||
    (entry as { name?: string }).name !== 'noConsoleErrors'
  )
    return false
  const messages: string[] = []
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach(visit)
      return
    }
    const obj = value as Record<string, unknown>
    if (obj.name === 'consoleErrors' && Array.isArray(obj.value)) {
      for (const error of obj.value) {
        if (typeof error?.message === 'string') messages.push(error.message)
      }
    }
    Object.values(obj).forEach(visit)
  }
  visit(entry)
  return (
    messages.length > 0 &&
    messages.every(
      (message) =>
        /^Failed to load terminal layout: Key not found: terminals\/[^\s]+$/.test(message) ||
        /^Failed to fetch (branches|stashes): Error: fatal: not a git repository \(or any of the parent directories\): \.git$/.test(
          message
        )
    )
  )
}

interface RawTraceLine {
  index?: number
  metadata?: {
    timestamp?: number | { secs?: number; nanos?: number }
    action?: unknown
    snapshots?: Array<{ name?: string; value?: unknown }>
    violations?: unknown[]
  }
}

function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'object' && raw !== null) {
    const ts = raw as { secs?: number; nanos?: number }
    if (typeof ts.secs === 'number') {
      return ts.secs * 1000 + Math.floor((ts.nanos ?? 0) / 1_000_000)
    }
  }
  return null
}

export function parseTraceLine(line: string): StateRecord | null {
  const row = JSON.parse(line) as RawTraceLine
  const md = row.metadata
  if (!md || !Array.isArray(md.snapshots)) return null
  const snap = md.snapshots.find((s) => s.name === 'uiState')
  if (!snap || !isUiState(snap.value)) return null

  const state: UiState = snap.value
  const violations = Array.isArray(md.violations) ? md.violations.map(formatViolation) : []
  return {
    ...state,
    index: typeof row.index === 'number' ? row.index : 0,
    timestamp: parseTimestamp(md.timestamp),
    fingerprint: fingerprint(state),
    action: formatAction(md.action),
    violations
  }
}

export interface ConvertResult {
  written: number
  skipped: number
  violations: number
  knownConsoleErrors: number
  records: StateRecord[]
}

export function convertTraceJsonl(text: string, sourceLabel = '<input>'): ConvertResult {
  const lines = text.split(/\r?\n/)
  const records: StateRecord[] = []
  let skipped = 0
  let violations = 0
  let knownConsoleErrors = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]?.trim()
    if (!raw) continue
    try {
      const parsed = parseTraceLine(raw)
      if (!parsed) {
        skipped++
        continue
      }
      const row = JSON.parse(raw) as RawTraceLine
      knownConsoleErrors += row.metadata?.violations?.filter(isKnownConsoleViolation).length ?? 0
      records.push(parsed)
      violations += parsed.violations.length
    } catch {
      skipped++
      console.error(`[bombadil:states] skipping malformed line ${i + 1} in ${sourceLabel}`)
    }
  }

  return { written: records.length, skipped, violations, knownConsoleErrors, records }
}

export function convertTraceJsonlFile(inputPath: string, outputPath: string | '-'): ConvertResult {
  const text = readFileSync(inputPath, 'utf8')
  const result = convertTraceJsonl(text, inputPath)
  const output = result.records.map((r) => JSON.stringify(r)).join('\n')
  const content = output ? `${output}\n` : ''
  if (outputPath === '-') {
    process.stdout.write(content)
  } else {
    mkdirSync(path.dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  }
  return result
}

function resolvePaths(argv: string[]): { inputPath: string; outputPath: string | '-' } {
  const positional: string[] = []
  let outFlag: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: bun tools/bombadil/states.ts <trace.jsonl|run-dir> [states.jsonl] [--out <path|->] [--stdout]'
      )
      process.exit(0)
    }
    if (arg === '--out' || arg === '-o') {
      const value = argv[++i]
      if (!value) throw new Error(`missing value for ${arg}`)
      outFlag = value
    } else if (arg === '--stdout') {
      outFlag = '-'
    } else {
      positional.push(arg)
    }
  }

  if (positional.length === 0) {
    throw new Error('input path (<trace.jsonl> or run directory) is required')
  }
  let inputPath = path.resolve(positional[0]!)
  if (!existsSync(inputPath)) {
    throw new Error(`input not found: ${inputPath}`)
  }
  if (statSync(inputPath).isDirectory()) {
    inputPath = path.join(inputPath, 'trace.jsonl')
    if (!existsSync(inputPath)) {
      throw new Error(`no trace.jsonl in directory: ${path.dirname(inputPath)}`)
    }
  }
  if (inputPath.endsWith('.bin')) {
    throw new Error(
      `expected trace.jsonl, got binary trace ${inputPath} (run "bombadil trace --json" first)`
    )
  }

  const outArg = outFlag ?? positional[1]
  if (outArg === '-') {
    return { inputPath, outputPath: '-' }
  }
  if (outArg) {
    return { inputPath, outputPath: path.resolve(outArg) }
  }
  const base = path.basename(inputPath)
  const defaultOut =
    base === 'trace.jsonl'
      ? path.join(path.dirname(inputPath), 'states.jsonl')
      : path.join(path.dirname(inputPath), `${base.replace(/\.jsonl$/, '')}.states.jsonl`)
  return { inputPath, outputPath: defaultOut }
}

if (import.meta.main) {
  try {
    const { inputPath, outputPath } = resolvePaths(process.argv.slice(2))
    const res = convertTraceJsonlFile(inputPath, outputPath)
    if (outputPath !== '-') {
      console.log(
        `wrote ${res.written} states (${res.skipped} skipped, ${res.violations} violations) -> ${outputPath}`
      )
    }
  } catch (error) {
    console.error(`[bombadil:states] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
