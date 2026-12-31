import { describe, expect, it } from 'vitest'
import {
  analyzePermission,
  escapeForDisplay,
  hiddenCharLabels,
  parseShellCommand
} from './permission-prompt-analysis'

describe('permission-prompt-analysis', () => {
  it('detects real shell separators outside quotes and ignores quoted or escaped literals', () => {
    expect(parseShellCommand('echo "a; b | c"').compound).toBe(false)
    expect(parseShellCommand("echo 'a && b > c'").compound).toBe(false)
    expect(parseShellCommand('echo a\\; b \\| c').compound).toBe(false)
    expect(parseShellCommand('echo a; echo b').compound).toBe(true)
    expect(parseShellCommand('echo a | cat').compound).toBe(true)
    expect(parseShellCommand('echo a && echo b').compound).toBe(true)
    expect(parseShellCommand('echo a || echo b').compound).toBe(true)
    expect(parseShellCommand('echo a > out.txt').hasRedirect).toBe(true)
    expect(parseShellCommand('echo a\necho b').compound).toBe(true)
    expect(parseShellCommand('echo a "line1\nline2"').compound).toBe(false)
  })

  it('marks hidden characters and renders reversible visible markers', () => {
    expect(hiddenCharLabels('ok\u001b[31m')).toEqual(['U+001B'])
    expect(hiddenCharLabels('a\u202eb\u200bc')).toEqual(['U+202E', 'U+200B'])
    expect(escapeForDisplay('x\u001by')).toBe('x\u27e8U+001B\u27e9y')
    expect(escapeForDisplay('\u27e8')).toBe('\u27e8\u27e8')
    expect(hiddenCharLabels('line1\nline2\tend')).toEqual([])
  })

  it('accepts structured argv as the full payload and does not shell-parse its arguments', () => {
    const analysis = analyzePermission({
      kind: 'execute',
      rawInput: { argv: ['echo', 'a; b | c'] }
    })
    expect(analysis.rawCommand).toBe("echo 'a; b | c'")
    expect(analysis.fromArgv).toBe(true)
    expect(analysis.compound).toBe(false)
    expect(analysis.readonly).toBe(true)
  })

  it('never treats the tool title as the full command', () => {
    const analysis = analyzePermission({ title: 'rm -rf /', kind: 'execute' })
    expect(analysis.rawCommand).toBeNull()
    expect(analysis.commandMissing).toBe(true)
    expect(analysis.highRisk).toBe(true)
    expect(analysis.requiresConfirm).toBe(true)
  })

  it('prioritizes ACP description over rawInput fields', () => {
    expect(
      analyzePermission({
        kind: 'execute',
        description: 'Run tests',
        rawInput: {
          command: 'npm test',
          description: 'Ignored',
          explanation: 'Also ignored'
        }
      }).description
    ).toBe('Run tests')
    expect(
      analyzePermission({
        kind: 'execute',
        rawInput: { command: 'npm test', explanation: 'Explain this' }
      }).description
    ).toBe('Explain this')
  })

  it('uses the full payload for risk regardless of display folding', () => {
    const analysis = analyzePermission({
      kind: 'execute',
      rawInput: { command: 'echo 1\necho 2\necho 3\nrm -rf /' }
    })
    expect(analysis.highRisk).toBe(true)
    expect(analysis.compound).toBe(true)
    expect(analysis.isPlain).toBe(false)
    expect(analysis.riskLabels).toEqual(['high-risk', 'compound'])
  })

  it('analyzes command substitution and backtick contents for risk', () => {
    expect(
      analyzePermission({ kind: 'execute', rawInput: { command: 'echo $(rm -rf /)' } })
    ).toMatchObject({ compound: true, highRisk: true, readonly: false })
    expect(
      analyzePermission({ kind: 'execute', rawInput: { command: 'echo `rm -rf /`' } })
    ).toMatchObject({ compound: true, highRisk: true, readonly: false })
  })

  it('keeps trailing dot arguments verbatim in the display command', () => {
    expect(
      analyzePermission({ kind: 'execute', rawInput: { command: 'git add .' } }).displayCommand
    ).toBe('git add .')
    expect(
      analyzePermission({ kind: 'execute', rawInput: { command: 'cp foo .' } }).displayCommand
    ).toBe('cp foo .')
  })

  it('uses shared path extraction for non-execute requests', () => {
    const analysis = analyzePermission({
      kind: 'edit',
      rawInput: { filePath: 'C:\\repo\\src\\main.ts' }
    })
    expect(analysis.fallbackSummary?.value).toBe('C:\\repo\\src\\main.ts')
    expect(analysis.riskLabels).toEqual(['write'])
    expect(analysis.commandMissing).toBe(false)
  })
})
