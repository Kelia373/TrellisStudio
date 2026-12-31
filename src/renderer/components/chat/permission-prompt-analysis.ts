/**
 * Pure analysis for the permission prompt: extracts the real execution payload
 * (never a title/id stand-in), detects shell-level compound/redirect operators
 * outside quotes, flags hidden/control characters and derives conservative
 * risk labels. No React/store dependency so it is directly unit-testable.
 */
import type { ToolCall } from '@/lib/acp-api'
import { asRecord, baseName, firstString, toolCallPath } from './tool-call-summary'

export type PermissionRiskLabel = 'read-only' | 'write' | 'compound' | 'high-risk'

export interface PermissionSummaryFallback {
  /** Translation key for the leading label, or null for plain text. */
  labelKey: string | null
  /** Raw value (untrusted) — kept for callers that need the original. */
  value: string
  /** Display-safe value with hidden/control characters made visible. */
  displayValue: string
}

export interface PermissionAnalysis {
  kind: string | undefined
  effectiveKind: string | undefined
  title: string
  /** Explicit ACP description/explanation, before display escaping. */
  description: string | null
  displayDescription: string | null
  fallbackSummary: PermissionSummaryFallback | null
  /** Complete raw command/argv exactly as received, or null when absent. */
  rawCommand: string | null
  /** Display-safe command with hidden characters visible and extra period trimmed. */
  displayCommand: string | null
  lines: string[]
  lineCount: number
  /** True when the command came from a structured argv array (no shell parsing). */
  fromArgv: boolean
  commandMissing: boolean
  unreadable: boolean
  compound: boolean
  hasRedirect: boolean
  highRisk: boolean
  readonly: boolean
  hiddenChars: string[]
  riskLabels: PermissionRiskLabel[]
  /** Plain, risk-free command: only these may collapse by default. */
  isPlain: boolean
  requiresConfirm: boolean
  /** Stable identity of the request content; changes reset inline confirmation. */
  fingerprint: string
}

const COMMAND_KEYS = ['command', 'cmd', 'script', 'commandLine'] as const
const ARGV_KEYS = ['argv', 'args'] as const

const OPERATION_KINDS = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'switch_mode'
])

/** Mirrors `is_deceptive` in src-tauri/src/acp/host_ticket.rs, keeping \n and \t readable. */
export function isDeceptiveCodePoint(cp: number): boolean {
  if (cp === 0x0a || cp === 0x09) return false
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true
  return (
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x200e ||
    cp === 0x200f ||
    cp === 0x061c ||
    (cp >= 0x200b && cp <= 0x200d) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    cp === 0xfeff ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xfff9 && cp <= 0xfffb)
  )
}

export function hiddenCharLabels(text: string): string[] {
  const seen = new Set<number>()
  const labels: string[] = []
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (!isDeceptiveCodePoint(cp) || seen.has(cp)) continue
    seen.add(cp)
    labels.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`)
  }
  return labels
}

/**
 * Render hidden/control characters as visible `<U+XXXX>` markers, matching the
 * host ticket renderer. Literal `<` is doubled so the rendering stays reversible.
 */
export function escapeForDisplay(text: string): string {
  let out = ''
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (isDeceptiveCodePoint(cp)) {
      out += `\u27e8U+${cp.toString(16).toUpperCase().padStart(4, '0')}\u27e9`
    } else if (ch === '\u27e8') {
      out += '\u27e8\u27e8'
    } else {
      out += ch
    }
  }
  return out
}

/** Remove one redundant trailing English period for display only (copy keeps it). */
function trimDisplayPeriod(text: string): string {
  return text.replace(/\.(?=\s*$)/, '')
}

function splitCommandLines(text: string): string[] {
  if (text.length === 0) return []
  const parts = text.split('\n')
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop()
  return parts.length > 0 ? parts : ['']
}

function quoteArgvToken(token: string): string {
  if (token.length === 0) return "''"
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(token)) return token
  return `'${token.replace(/'/g, `'\\''`)}'`
}

export function joinArgv(argv: readonly string[]): string {
  return argv.map(quoteArgvToken).join(' ')
}

export interface ParsedShellCommand {
  compound: boolean
  hasRedirect: boolean
  /** Tokenized simple-command segments (quotes/escapes resolved). */
  segments: string[][]
  /** All tokens across segments, in order. */
  tokens: string[]
}

function pushToken(tokens: string[], current: { value: string; started: boolean }): void {
  if (!current.started) return
  tokens.push(current.value)
  current.value = ''
  current.started = false
}

/**
 * Scan a shell command string honoring single/double quotes and backslash
 * escapes. Separators (`;`, `|`, `&&`, `||`, redirects, real multi-line
 * commands, command substitution) outside quotes mark the command compound;
 * literal characters inside quotes do not.
 */
export function parseShellCommand(command: string): ParsedShellCommand {
  let compound = false
  let hasRedirect = false
  const segments: string[][] = []
  const allTokens: string[] = []
  let tokens: string[] = []
  const current = { value: '', started: false }
  let quote: "'" | '"' | null = null

  const endSegment = (): void => {
    pushToken(tokens, current)
    if (tokens.length > 0) {
      segments.push(tokens)
      allTokens.push(...tokens)
    }
    tokens = []
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]

    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current.value += ch
        current.started = true
      }
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]
        if (next === '\n') {
          i++
          continue
        }
        current.value += next
        current.started = true
        i++
        continue
      }
      if (ch === '"') {
        quote = null
        continue
      }
      if ((ch === '$' && command[i + 1] === '(') || ch === '`') {
        compound = true
      }
      current.value += ch
      current.started = true
      continue
    }

    // Outside quotes.
    if (ch === '\\') {
      if (i + 1 < command.length) {
        const next = command[i + 1]
        if (next === '\n') {
          // Line continuation: not a command separator.
          i++
          continue
        }
        current.value += next
        current.started = true
        i++
      }
      continue
    }
    if (ch === "'") {
      quote = "'"
      current.started = true
      continue
    }
    if (ch === '"') {
      quote = '"'
      current.started = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushToken(tokens, current)
      continue
    }
    if (ch === '\n') {
      pushToken(tokens, current)
      if (/\S/.test(command.slice(i + 1))) {
        compound = true
        endSegment()
      }
      continue
    }
    if (ch === ';') {
      compound = true
      endSegment()
      continue
    }
    if (ch === '|') {
      compound = true
      if (command[i + 1] === '|') i++
      endSegment()
      continue
    }
    if (ch === '&') {
      compound = true
      if (command[i + 1] === '&') i++
      endSegment()
      continue
    }
    if (ch === '>' || ch === '<') {
      compound = true
      hasRedirect = true
      pushToken(tokens, current)
      let op = ch
      while (i + 1 < command.length && /[><&|-]/.test(command[i + 1])) {
        i++
        op += command[i]
      }
      tokens.push(op)
      continue
    }
    if (ch === '(' || ch === ')') {
      compound = true
      endSegment()
      continue
    }
    if (ch === '`') {
      compound = true
      endSegment()
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      compound = true
      endSegment()
      i++
      continue
    }
    current.value += ch
    current.started = true
  }

  endSegment()
  return { compound, hasRedirect, segments, tokens: allTokens }
}

function stripEnvAssignments(tokens: readonly string[]): string[] {
  let i = 0
  while (i < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
      i++
      continue
    }
    if (tokens[i] === 'env') {
      i++
      continue
    }
    break
  }
  return tokens.slice(i)
}

function normalizeCommandName(token: string): string {
  const base = baseName(token).toLowerCase()
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, '')
}

const HIGH_RISK_COMMANDS = new Set([
  'rm',
  'rmdir',
  'del',
  'erase',
  'rd',
  'ri',
  'remove-item',
  'shred',
  'unlink',
  'srm',
  'wipe',
  'sudo',
  'doas',
  'runas',
  'su',
  'chmod',
  'chown',
  'chgrp',
  'takeown',
  'icacls',
  'cacls',
  'mkfs',
  'fdisk',
  'diskpart',
  'format',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'kill',
  'pkill',
  'killall',
  'taskkill',
  'reg',
  'sc',
  'net',
  'dd',
  'mount',
  'umount',
  'systemctl',
  'launchctl',
  'csrutil',
  'spctl',
  'eval',
  'exec',
  'source',
  'xargs',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'powershell',
  'pwsh',
  'cmd',
  'wscript',
  'cscript'
])

const READONLY_COMMANDS = new Set([
  'ls',
  'dir',
  'pwd',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'echo',
  'printf',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'file',
  'stat',
  'du',
  'df',
  'tree',
  'which',
  'where',
  'whoami',
  'id',
  'date',
  'uname',
  'hostname',
  'env',
  'printenv',
  'ps',
  'jq',
  'column',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'cmp',
  'comm',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'sha256sum',
  'md5sum',
  'shasum',
  'nl',
  'tac',
  'strings',
  'find'
])

function isHighRiskSegment(tokens: string[]): boolean {
  const trimmed = stripEnvAssignments(tokens)
  if (trimmed.length === 0) return false
  const cmd = normalizeCommandName(trimmed[0])
  const args = trimmed.slice(1)
  const lowerArgs = args.map((a) => a.toLowerCase())
  if (HIGH_RISK_COMMANDS.has(cmd)) return true
  if (cmd === 'find') {
    return lowerArgs.some(
      (a) =>
        a === '-exec' ||
        a === '-execdir' ||
        a === '-ok' ||
        a === '-okdir' ||
        a === '-delete' ||
        a === '-fls' ||
        a.startsWith('-fprint')
    )
  }
  if (cmd === 'git') {
    const sub = lowerArgs.find((a) => !a.startsWith('-')) ?? ''
    if (sub === 'rebase' || sub === 'filter-branch') return true
    if (sub === 'reset' && lowerArgs.includes('--hard')) return true
    if (sub === 'clean' && lowerArgs.some((a) => a === '-f' || a === '-fd' || a === '-fdx')) {
      return true
    }
    if (
      sub === 'push' &&
      lowerArgs.some((a) => a === '-f' || a === '--force' || a === '--force-with-lease')
    ) {
      return true
    }
    if (sub === 'branch' && lowerArgs.some((a) => a === '-d' || a === '-D' || a === '--delete')) {
      return true
    }
  }
  if (cmd === 'node' || cmd === 'python' || cmd === 'python3' || cmd === 'perl' || cmd === 'ruby') {
    if (lowerArgs.some((a) => a === '-e' || a === '-c' || a === '--eval')) return true
  }
  return false
}

function isReadonlySegment(tokens: string[]): boolean {
  const trimmed = stripEnvAssignments(tokens)
  if (trimmed.length === 0) return false
  const cmd = normalizeCommandName(trimmed[0])
  const args = trimmed.slice(1)
  const lowerArgs = args.map((a) => a.toLowerCase())
  if (cmd === 'find') {
    return !lowerArgs.some(
      (a) =>
        a === '-exec' ||
        a === '-execdir' ||
        a === '-ok' ||
        a === '-okdir' ||
        a === '-delete' ||
        a === '-fls' ||
        a.startsWith('-fprint')
    )
  }
  if (cmd === 'git') {
    const sub = lowerArgs.find((a) => !a.startsWith('-')) ?? ''
    if (
      [
        'status',
        'log',
        'diff',
        'show',
        'blame',
        'rev-parse',
        'ls-files',
        'describe',
        'shortlog',
        'reflog',
        'cat-file',
        'ls-tree',
        'show-ref',
        'merge-base',
        'grep'
      ].includes(sub)
    ) {
      return true
    }
    if (sub === 'branch') {
      const branchArgs = lowerArgs.slice(lowerArgs.indexOf('branch') + 1)
      const mutating = branchArgs.some(
        (a) =>
          a === '-d' ||
          a === '-m' ||
          a === '-c' ||
          a === '--delete' ||
          a === '--move' ||
          a === '--copy'
      )
      const positional = branchArgs.filter((a) => !a.startsWith('-'))
      return !mutating && positional.length === 0
    }
    return false
  }
  if (!READONLY_COMMANDS.has(cmd)) return false
  if (cmd === 'find') return true
  return true
}

export interface ExtractedCommand {
  raw: string
  fromArgv: boolean
  argv: string[] | null
}

function extractCommand(
  toolCall: Record<string, unknown> | null,
  input: Record<string, unknown> | null
): ExtractedCommand | null {
  if (!input) return null
  for (const key of COMMAND_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return { raw: value, fromArgv: false, argv: null }
    }
    if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')) {
      const argv = value as string[]
      return { raw: joinArgv(argv), fromArgv: true, argv }
    }
  }
  for (const key of ARGV_KEYS) {
    const value = input[key]
    if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')) {
      const argv = value as string[]
      return { raw: joinArgv(argv), fromArgv: true, argv }
    }
  }
  // Some agents put argv directly on the tool call.
  if (toolCall) {
    for (const key of ARGV_KEYS) {
      const value = toolCall[key]
      if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')) {
        const argv = value as string[]
        return { raw: joinArgv(argv), fromArgv: true, argv }
      }
    }
  }
  return null
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function extractPermissionDescription(toolCall: unknown): string | null {
  const tc = asRecord(toolCall)
  if (!tc) return null
  const input = asRecord(tc.rawInput)
  return (
    nonEmptyString(tc.description) ??
    nonEmptyString(input?.description) ??
    nonEmptyString(input?.explanation) ??
    null
  )
}

export function analyzePermission(toolCall: unknown): PermissionAnalysis {
  const tc = asRecord(toolCall)
  const input = asRecord(tc?.rawInput)
  const kind = typeof tc?.kind === 'string' && tc.kind.length > 0 ? tc.kind : undefined
  const title = nonEmptyString(tc?.title) ?? ''
  const extracted = extractCommand(tc, input)
  const rawCommand = extracted?.raw ?? null
  const effectiveKind = kind ?? (rawCommand ? 'execute' : undefined)
  const commandLike =
    effectiveKind === 'execute' || effectiveKind === 'other' || effectiveKind === undefined
  const commandMissing = commandLike && rawCommand === null

  const description = extractPermissionDescription(toolCall)
  const path = tc ? toolCallPath(tc as unknown as ToolCall) : undefined
  const url = firstString(input, ['url', 'uri', 'href', 'link'])
  const query = firstString(input, ['query', 'pattern', 'q', 'search', 'searchTerm', 'regex'])
  const mode = firstString(input, ['mode', 'modeId', 'targetModeId'])

  let compound = false
  let hasRedirect = false
  let highRisk = false
  let readonly = false
  let mainCommand: string | undefined
  let segments: string[][] = []

  if (rawCommand !== null && extracted) {
    if (extracted.fromArgv && extracted.argv) {
      segments = [extracted.argv]
      compound = false
      hasRedirect = false
    } else {
      const parsed = parseShellCommand(rawCommand)
      segments = parsed.segments
      compound = parsed.compound
      hasRedirect = parsed.hasRedirect
    }
    const firstSegment = segments[0] ?? []
    const firstCmdTokens = stripEnvAssignments(firstSegment)
    mainCommand = firstCmdTokens.length > 0 ? normalizeCommandName(firstCmdTokens[0]) : undefined
    highRisk = segments.some(isHighRiskSegment)
    if (extracted.fromArgv && extracted.argv) {
      // argv is not shell-parsed: operators inside arguments are literal.
      const argvCmd = normalizeCommandName(extracted.argv[0] ?? '')
      if (
        (argvCmd === 'node' ||
          argvCmd === 'python' ||
          argvCmd === 'python3' ||
          argvCmd === 'perl' ||
          argvCmd === 'ruby') &&
        extracted.argv.slice(1).some((a) => a === '-e' || a === '-c' || a === '--eval')
      ) {
        highRisk = true
      }
    }
    readonly =
      !compound &&
      !hasRedirect &&
      !highRisk &&
      segments.length === 1 &&
      segments[0] !== undefined &&
      isReadonlySegment(segments[0])
  } else if (effectiveKind && OPERATION_KINDS.has(effectiveKind)) {
    if (effectiveKind === 'read' || effectiveKind === 'search') readonly = true
    else if (effectiveKind === 'delete') highRisk = true
    else if (
      effectiveKind === 'fetch' ||
      effectiveKind === 'switch_mode' ||
      effectiveKind === 'edit' ||
      effectiveKind === 'move'
    ) {
      readonly = false
    }
  }

  const hiddenSource = [rawCommand, description, path, url, query, title]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n')
  const hiddenChars = hiddenCharLabels(hiddenSource)
  if (hiddenChars.length > 0) highRisk = true

  const unreadable = commandMissing
  if (commandMissing) highRisk = true
  if (effectiveKind === 'unknown' || effectiveKind === undefined) highRisk = true
  if (effectiveKind === 'other' && rawCommand === null) highRisk = true

  const riskLabels: PermissionRiskLabel[] = []
  if (highRisk) riskLabels.push('high-risk')
  if (compound) riskLabels.push('compound')
  if (!highRisk && !compound) riskLabels.push(readonly ? 'read-only' : 'write')
  if (effectiveKind === 'delete' && !riskLabels.includes('high-risk'))
    riskLabels.unshift('high-risk')

  let fallbackSummary: PermissionSummaryFallback | null = null
  if (!description) {
    if (mainCommand) {
      fallbackSummary = {
        labelKey: 'Command',
        value: mainCommand,
        displayValue: escapeForDisplay(mainCommand)
      }
    } else if (path) {
      fallbackSummary = {
        labelKey: 'Target path',
        value: path,
        displayValue: escapeForDisplay(path)
      }
    } else if (url) {
      fallbackSummary = {
        labelKey: 'Target URL',
        value: url,
        displayValue: escapeForDisplay(url)
      }
    } else if (query) {
      fallbackSummary = {
        labelKey: 'Search query',
        value: query,
        displayValue: escapeForDisplay(query)
      }
    } else if (mode) {
      fallbackSummary = {
        labelKey: 'Mode',
        value: mode,
        displayValue: escapeForDisplay(mode)
      }
    } else if (title) {
      fallbackSummary = {
        labelKey: null,
        value: title,
        displayValue: escapeForDisplay(title)
      }
    }
  }

  const rawDisplaySource = rawCommand !== null ? trimDisplayPeriod(rawCommand) : null
  const displayCommand = rawDisplaySource !== null ? escapeForDisplay(rawDisplaySource) : null
  const lines = displayCommand !== null ? splitCommandLines(displayCommand) : []
  const lineCount = lines.length

  const isPlain = !highRisk && !compound && !unreadable && hiddenChars.length === 0
  const requiresConfirm = highRisk || compound || unreadable || hiddenChars.length > 0

  const fingerprint = safeStringify({
    kind,
    title,
    description,
    rawCommand,
    fromArgv: extracted?.fromArgv ?? false,
    rawInput: tc?.rawInput
  })

  return {
    kind,
    effectiveKind,
    title,
    description,
    displayDescription: description ? escapeForDisplay(description) : null,
    fallbackSummary,
    rawCommand,
    displayCommand,
    lines,
    lineCount,
    fromArgv: extracted?.fromArgv ?? false,
    commandMissing,
    unreadable,
    compound,
    hasRedirect,
    highRisk,
    readonly,
    hiddenChars,
    riskLabels,
    isPlain,
    requiresConfirm,
    fingerprint
  }
}

export function operationTitleKey(kind: string | undefined): string {
  switch (kind) {
    case 'execute':
      return 'Request to run a terminal command'
    case 'edit':
      return 'Request to modify a file'
    case 'delete':
      return 'Request to delete a file'
    case 'move':
      return 'Request to move or rename a file'
    case 'read':
      return 'Request to read a file'
    case 'search':
      return 'Request to search files'
    case 'fetch':
      return 'Request to access the network'
    case 'switch_mode':
      return 'Request to switch mode'
    default:
      return 'Request to perform an action'
  }
}

export function riskLabelKey(label: PermissionRiskLabel): string {
  switch (label) {
    case 'read-only':
      return 'Read-only'
    case 'write':
      return 'Write'
    case 'compound':
      return 'Compound command'
    case 'high-risk':
      return 'High-risk operation'
  }
}
