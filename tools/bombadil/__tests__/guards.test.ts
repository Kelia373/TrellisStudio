import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { JSDOM } from 'jsdom'
import { validatePort } from '../ports'
import {
  buildServerEnv,
  checkGhAuthIsolated,
  isolateGitHub,
  resolveBombadilBinary,
  runExitCode
} from '../run'
import { parseSeedArgs, seedServer, waitForHealth } from '../seed'
import {
  countOpenDialogs,
  escapeMustCloseDialog,
  fingerprintControl,
  hasActiveKeyRecorder,
  hasVisibleComposer,
  isDefaultActionAllowed,
  nonChatSurfaceActive,
  snapshotUi
} from '../snapshot'
import {
  convertTraceJsonl,
  formatAction,
  formatViolationSummary,
  isKnownConsoleViolation
} from '../states'
import type { UiState } from '../ui-state'

const FIXTURES_DIR = path.join(import.meta.dir, 'fixtures')
const scratch: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

/** A directory holding a fake `gh` that runs `body` as a shell script. */
function fakeGh(body: string): string {
  const dir = tempDir('bombadil-fake-gh-')
  const bin = path.join(dir, 'gh')
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return dir
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function dom(html: string, url = 'http://127.0.0.1:8196/#/c/chat-1') {
  const { window } = new JSDOM(html, { url })
  return { document: window.document, window }
}

describe('port guard (shared by run.ts and seed.ts)', () => {
  test('refuses unsafe and malformed ports with the literal message', () => {
    for (const port of [8080, 8189, 8200, NaN, 8190.5]) {
      expect(() => validatePort(port)).toThrow(
        `refusing port ${port}: test servers may use ports 8190-8199 only`
      )
    }
    for (const port of [8190, 8196, 8197, 8199]) expect(() => validatePort(port)).not.toThrow()
  })

  test('seed CLI refuses port 8080 before any request', () => {
    expect(() => parseSeedArgs(['--port', '8080'])).toThrow(
      'refusing port 8080: test servers may use ports 8190-8199 only'
    )
    expect(() => parseSeedArgs([])).toThrow('--port <8190-8199> is required')
    expect(parseSeedArgs(['--port', '8197']).port).toBe(8197)
  })

  test('seedServer refuses port 8080 before touching the network', async () => {
    await expect(seedServer({ port: 8080, root: tempDir('bombadil-seed-') })).rejects.toThrow(
      'refusing port 8080: test servers may use ports 8190-8199 only'
    )
  })
})

describe('GitHub guard', () => {
  test('refuses an unset GH_CONFIG_DIR', () => {
    expect(() => checkGhAuthIsolated({ PATH: '' })).toThrow(
      'refusing to start: GH_CONFIG_DIR must point at a fresh empty directory'
    )
  })

  test('refuses a GH_CONFIG_DIR holding hosts.yml, even without gh', () => {
    const dir = tempDir('bombadil-gh-cfg-')
    writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n  user: someone\n')
    expect(() => checkGhAuthIsolated({ GH_CONFIG_DIR: dir, PATH: '' })).toThrow(
      'refusing to start: GH_CONFIG_DIR contains hosts.yml'
    )
  })

  test('refuses (not skips) when gh is missing', () => {
    expect(() =>
      checkGhAuthIsolated({ GH_CONFIG_DIR: tempDir('bombadil-gh-cfg-'), PATH: '' })
    ).toThrow('refusing to start: gh is missing, so the offline login check cannot run')
  })

  test('refuses when `gh auth token` exits 0', () => {
    const env = {
      GH_CONFIG_DIR: tempDir('bombadil-gh-cfg-'),
      PATH: fakeGh('echo gho_fake; exit 0')
    }
    expect(() => checkGhAuthIsolated(env)).toThrow(
      'refusing to start: `gh auth token` succeeded under the server environment; unset GH_TOKEN and GH_CONFIG_DIR'
    )
  })

  test('refuses when `gh auth token` hangs past the timeout', () => {
    const env = { GH_CONFIG_DIR: tempDir('bombadil-gh-cfg-'), PATH: fakeGh('exec /bin/sleep 5') }
    expect(() => checkGhAuthIsolated(env, 200)).toThrow(
      'refusing to start: `gh auth token` did not finish within 200 ms under the server environment'
    )
  })

  test('passes when `gh auth token` reports no login', () => {
    const env = { GH_CONFIG_DIR: tempDir('bombadil-gh-cfg-'), PATH: fakeGh('exit 1') }
    expect(() => checkGhAuthIsolated(env)).not.toThrow()
  })

  test('isolateGitHub refuses a caller-set GH_CONFIG_DIR and never passes it through', () => {
    expect(() =>
      isolateGitHub({ GH_CONFIG_DIR: '/root/.config/gh', PATH: fakeGh('exit 1') })
    ).toThrow(
      'refusing to start: GH_CONFIG_DIR is set by the caller; unset it (run.ts always uses a fresh empty one)'
    )
  })

  test('isolateGitHub returns a fresh empty dir and checks it with blank tokens', () => {
    // The fake gh prints a token only when GH_TOKEN leaks through.
    const ghPath = fakeGh('[ -n "$GH_TOKEN" ] && exit 0; exit 1')
    const dir = isolateGitHub({ PATH: ghPath, GH_TOKEN: 'gho_leaked' })
    scratch.push(dir)
    expect(path.basename(dir).startsWith('bombadil-gh-')).toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  test('isolateGitHub removes its dir when the check refuses', () => {
    const before = new Set(readdirSync(os.tmpdir()).filter((e) => e.startsWith('bombadil-gh-')))
    expect(() => isolateGitHub({ PATH: fakeGh('exit 0') })).toThrow('succeeded')
    const leaked = readdirSync(os.tmpdir()).filter(
      (e) => e.startsWith('bombadil-gh-') && !before.has(e) && existsSync(path.join(os.tmpdir(), e))
    )
    expect(leaked).toEqual([])
  })
})

describe('server environment and exit code', () => {
  test('strips inherited TROUPE_*/TERMUL_* and GitHub credentials, keeps the ones run.ts sets', () => {
    const env = buildServerEnv(
      {
        PATH: '/usr/bin',
        TROUPE_SERVER_UPDATE_ENABLED: '1',
        TROUPE_RUNE_WEB_DIR: '/x',
        TERMUL_SERVER_ALLOW_REMOTE_WRITES: '1',
        TROUPE_WEB_AUTH_TOKEN: 'inherited',
        GH_HOST: 'ghe.example',
        GH_TOKEN: 'gho_a',
        GITHUB_TOKEN: 'gho_b',
        GH_ENTERPRISE_TOKEN: 'gho_c',
        GITHUB_ENTERPRISE_TOKEN: 'gho_d',
        GH_CONFIG_DIR: '/root/.config/gh'
      },
      { homeDir: '/tmp/s/home', ghConfigDir: '/tmp/gh-fresh', token: 'run-token' }
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
      GH_ENTERPRISE_TOKEN: '',
      GITHUB_ENTERPRISE_TOKEN: '',
      HOME: '/tmp/s/home',
      XDG_CONFIG_HOME: '/tmp/s/home/.config',
      XDG_DATA_HOME: '/tmp/s/home/.local/share',
      XDG_STATE_HOME: '/tmp/s/home/.local/state',
      XDG_CACHE_HOME: '/tmp/s/home/.cache',
      GH_CONFIG_DIR: '/tmp/gh-fresh',
      TROUPE_WEB_AUTH_TOKEN: 'run-token',
      RUST_LOG: 'termul_manager_lib=info'
    })
  })

  test('exits non-zero when unknown violations remain', () => {
    expect(runExitCode(0, 0)).toBe(0)
    expect(runExitCode(2, 0)).toBe(0)
    expect(runExitCode(2, 1)).toBe(2)
    expect(runExitCode(0, 3)).toBe(2)
    expect(runExitCode(1, 0)).toBe(1)
  })
})

describe('health wait', () => {
  test('fails when the spawned server has exited, even if another server answers', async () => {
    let probes = 0
    const probe = async () => {
      probes++
      return true
    }
    await expect(
      waitForHealth('http://127.0.0.1:8196', { serverExitCode: () => 101, probe })
    ).rejects.toThrow('troupe-server exited (code 101) before /health answered')
    expect(probes).toBe(0)
  })

  test('fails when the server exits while the probe is in flight', async () => {
    let exit: number | null = null
    const probe = async () => {
      exit = 1
      return true
    }
    await expect(
      waitForHealth('http://127.0.0.1:8196', { serverExitCode: () => exit, probe })
    ).rejects.toThrow('troupe-server exited (code 1) before /health answered')
  })

  test('returns once health answers while the server runs', async () => {
    let calls = 0
    const probe = async () => ++calls >= 2
    await waitForHealth('http://127.0.0.1:8196', { serverExitCode: () => null, probe })
    expect(calls).toBe(2)
  })
})

describe('Report a bug default-action guard', () => {
  const cancel = { tag: 'button', accessibleName: 'Cancel' }
  const rect = { left: 900, top: 700, right: 1000, bottom: 740 }

  test('drops every default click on Rune while Report a bug is open', () => {
    const state = { client: 'rune' as const, dialog: 'Report a bug' }
    expect(
      isDefaultActionAllowed({ kind: 'click', fingerprint: cancel, x: 100, y: 100 }, state, [])
    ).toBe(false)
    expect(
      isDefaultActionAllowed(
        { kind: 'click', fingerprint: {}, x: [0, 1280], y: [0, 800] },
        state,
        []
      )
    ).toBe(false)
    expect(isDefaultActionAllowed({ kind: 'key', code: 27 }, state, [])).toBe(true)
    expect(isDefaultActionAllowed({ kind: 'key', code: 13 }, state, [])).toBe(false)
    expect(isDefaultActionAllowed({ kind: 'other' }, state, [])).toBe(true)
  })

  test('keeps Rune default clicks when the dialog is closed or another dialog is open', () => {
    expect(
      isDefaultActionAllowed(
        { kind: 'click', fingerprint: cancel, x: 100, y: 100 },
        { client: 'rune', dialog: null },
        []
      )
    ).toBe(true)
    expect(
      isDefaultActionAllowed(
        { kind: 'click', fingerprint: cancel, x: 100, y: 100 },
        { client: 'rune', dialog: 'Preferences' },
        []
      )
    ).toBe(true)
  })

  test('on React drops Submit by name or box, keeps other clicks', () => {
    const state = { client: 'react' as const, dialog: 'Report a bug' }
    expect(
      isDefaultActionAllowed({ kind: 'click', fingerprint: cancel, x: 100, y: 100 }, state, [rect])
    ).toBe(true)
    expect(
      isDefaultActionAllowed({ kind: 'click', fingerprint: cancel, x: 899, y: 741 }, state, [rect])
    ).toBe(false)
    // `accessibleName` "" falls back to the text content (the `||` fix).
    expect(
      isDefaultActionAllowed(
        {
          kind: 'click',
          fingerprint: { tag: 'button', accessibleName: '', textContent: 'Submit report' },
          x: 10,
          y: 10
        },
        state,
        []
      )
    ).toBe(false)
  })
})

describe('click names use the snapshot normalization', () => {
  test('fingerprintControl maps roles and strips (active) like UiState', () => {
    expect(
      fingerprintControl({ tag: 'button', accessible_name: 'Project: alpha (active)' })
    ).toEqual({
      role: 'button',
      name: 'Project: alpha'
    })
    expect(
      fingerprintControl({ tag: 'button', accessibleName: '', textContent: '  Submit\n report ' })
    ).toEqual({
      role: 'button',
      name: 'Submit report'
    })
    expect(
      fingerprintControl({ tag: 'input', input_type: 'checkbox', accessible_name: 'Notify' })
    ).toEqual({
      role: 'checkbox',
      name: 'Notify'
    })
    expect(fingerprintControl({ tag: 'div', role: 'Tab', text_content: 'Changes' })).toEqual({
      role: 'tab',
      name: 'Changes'
    })
    expect(fingerprintControl({ tag: 'a', href: '#/x', text_content: 'createHashRouter' })).toEqual(
      {
        role: 'link',
        name: 'createHashRouter'
      }
    )
  })

  test('recorded clicks print the normalized UiState key', () => {
    expect(
      formatAction({
        Click: {
          fingerprint: {
            accessible_name: 'Project: alpha (active)',
            tag: 'button',
            input_type: 'button'
          },
          point: { x: 124, y: 242 }
        }
      })
    ).toBe('Click(button, "Project: alpha")')
    expect(
      formatAction({ Click: { fingerprint: { tag: 'div' }, point: { x: 1.4, y: 2.6 } } })
    ).toBe('Click(1, 3)')
  })
})

describe('composer, non-chat surface, focus and dialog count', () => {
  test('a display:none composer does not count', () => {
    const hidden = dom(
      '<main><div data-composer-editor="true" style="display:none"></div><button style="display:none">Send message</button></main>'
    )
    expect(hasVisibleComposer(hidden.document, hidden.window)).toBe(false)
    const shown = dom('<main><div data-composer-editor="true"></div></main>')
    expect(hasVisibleComposer(shown.document, shown.window)).toBe(true)
    const button = dom('<main><button aria-label="Send message" disabled></button></main>')
    expect(hasVisibleComposer(button.document, button.window)).toBe(true)
    const bySubstring = dom('<main><button>Resend message now</button></main>')
    expect(hasVisibleComposer(bySubstring.document, bySubstring.window)).toBe(false)
  })

  test('the real captures have a visible composer', () => {
    for (const [file, url] of [
      ['react-alpha-chat.dom', 'http://127.0.0.1:8196/#/c/chat-2647487-1'],
      ['rune-alpha-chat.dom', 'http://127.0.0.1:8196/rune/#/c/chat-2647487-1']
    ] as const) {
      const { document, window } = dom(readFileSync(path.join(FIXTURES_DIR, file), 'utf8'), url)
      expect(hasVisibleComposer(document, window)).toBe(true)
      expect(nonChatSurfaceActive(document, window)).toBe(false)
    }
  })

  test('non-chat surfaces are detected through normalized visible controls', () => {
    const settings = dom('<main><button> Back   to app </button></main>')
    expect(nonChatSurfaceActive(settings.document, settings.window)).toBe(true)
    const terminalTab = dom('<div role="tab" aria-selected="true">Terminal 1</div>')
    expect(nonChatSurfaceActive(terminalTab.document, terminalTab.window)).toBe(true)
    const idleTab = dom('<div role="tab" aria-selected="false">Terminal 1</div>')
    expect(nonChatSurfaceActive(idleTab.document, idleTab.window)).toBe(false)
  })

  test('focus is a control role or null', () => {
    const onDialog = dom(
      '<div role="dialog" aria-label="Agent launcher" tabindex="-1"><button>Close</button></div>'
    )
    ;(onDialog.document.querySelector('[role="dialog"]') as HTMLElement).focus()
    expect(snapshotUi(onDialog.document, onDialog.window).focus).toBe(null)
    const onApp = dom('<div role="application" tabindex="0"></div>')
    ;(onApp.document.querySelector('[role="application"]') as HTMLElement).focus()
    expect(snapshotUi(onApp.document, onApp.window).focus).toBe(null)
    const onButton = dom('<button>Close</button>')
    ;(onButton.document.querySelector('button') as HTMLElement).focus()
    expect(snapshotUi(onButton.document, onButton.window).focus).toBe('button')
  })

  test('a shortcut recorder capturing keys owns Escape inside the Shortcut Menu', () => {
    const recording = dom(
      '<div role="dialog" aria-label="Shortcut Menu"><button data-recording="true" aria-label="Record Zoom out shortcut">Press keys…</button></div>'
    )
    const recorderOn = hasActiveKeyRecorder(recording.document, recording.window)
    expect(recorderOn).toBe(true)
    const state = snapshotUi(recording.document, recording.window)
    expect(state.dialog).toBe('Shortcut Menu')
    expect(escapeMustCloseDialog(state, 1, recorderOn)).toBe(false)
    const idle = dom(
      '<div role="dialog" aria-label="Shortcut Menu"><button aria-label="Record Zoom out shortcut">Ctrl -</button></div>'
    )
    const recorderOff = hasActiveKeyRecorder(idle.document, idle.window)
    expect(recorderOff).toBe(false)
    expect(escapeMustCloseDialog(snapshotUi(idle.document, idle.window), 1, recorderOff)).toBe(true)
  })

  test('counts every visible dialog', () => {
    const two = dom(
      '<div role="dialog" aria-label="Preferences"></div><div role="dialog" aria-label="Command palette"></div>'
    )
    expect(countOpenDialogs(two.document, two.window)).toBe(2)
    const hidden = dom(
      '<div role="dialog" aria-label="Preferences"></div><div role="dialog" hidden></div>'
    )
    expect(countOpenDialogs(hidden.document, hidden.window)).toBe(1)
  })
})

function loadTrace(file: string) {
  return convertTraceJsonl(readFileSync(path.join(FIXTURES_DIR, file), 'utf8'), file)
}

describe('escapeClosesDialog against the saved lane traces', () => {
  test('lane 2 state 10: the command palette over Preferences owns the Escape, so the property does not apply', () => {
    const { records } = loadTrace('react-lane2-escape.trace.jsonl')
    const at = (index: number) => records.find((r) => r.index === index)! as UiState
    // The states right before each Escape in lane 2 (Escape at 11, 15 and 94).
    expect(at(10).dialog).toBe('Preferences')
    expect(escapeMustCloseDialog(at(10), 1)).toBe(false)
    expect(at(14).dialog).toBe('Preferences')
    expect(escapeMustCloseDialog(at(14), 1)).toBe(true)
    expect(at(15).dialog).toBe(null)
    expect(at(93).dialog).toBe('Agent launcher')
    expect(escapeMustCloseDialog(at(93), 1)).toBe(true)
    // A second dialog also owns Escape.
    expect(escapeMustCloseDialog(at(14), 2)).toBe(false)
  })

  test('lane 2 violations: Agent launcher is known, the Preferences misfire stays unknown', () => {
    const result = loadTrace('react-lane2-escape.trace.jsonl')
    expect(result.byKind).toEqual({ escapeClosesDialog: { total: 2, known: 1 } })
    expect(formatViolationSummary(result)).toBe(
      '2 violations (1 known, 1 unknown; escapeClosesDialog 1/2 known)'
    )
  })

  test('lane 4 Rune Agent launcher Escape gaps are all known', () => {
    const result = loadTrace('rune-lane4-escape.trace.jsonl')
    expect(result.byKind).toEqual({ escapeClosesDialog: { total: 3, known: 3 } })
    expect(result.unknown).toBe(0)
  })

  test('an Escape violation whose Escape state is not in the trace is unknown', () => {
    const state: UiState = {
      client: 'react',
      route: '#/',
      dialog: 'Agent launcher',
      controls: [],
      focus: null
    }
    const line = (index: number, timestamp: number, violations: unknown[]) =>
      JSON.stringify({
        index,
        metadata: {
          timestamp,
          action: null,
          snapshots: [{ name: 'uiState', value: state }],
          violations
        }
      })
    const violation = {
      name: 'escapeClosesDialog',
      violation: {
        Always: {
          violation: {
            Implies: { antecedent_snapshots: [{ name: 'pressedEscape', value: true, time: 999 }] }
          }
        }
      }
    }
    const result = convertTraceJsonl([line(1, 10, []), line(2, 20, [violation])].join('\n'))
    expect(result.byKind).toEqual({ escapeClosesDialog: { total: 1, known: 0 } })
  })
})

test('a non-string captured console entry makes the violation unknown', () => {
  const known = 'Failed to load terminal layout: Key not found: terminals/example'
  const violation = (value: unknown) => ({
    name: 'noConsoleErrors',
    violation: { snapshots: [{ name: 'consoleErrors', value }] }
  })
  expect(isKnownConsoleViolation(violation([{ message: known }]))).toBe(true)
  expect(
    isKnownConsoleViolation(violation([{ message: known }, { message: { text: 'boom' } }]))
  ).toBe(false)
  expect(isKnownConsoleViolation(violation([{ message: known }, null]))).toBe(false)
  expect(isKnownConsoleViolation(violation([{ message: known }, 'raw string']))).toBe(false)
  expect(isKnownConsoleViolation(violation({ message: known }))).toBe(false)
})

test('runs the native Bombadil binary, not the Node shim that drops signals', () => {
  const repo = tempDir('bombadil-repo-')
  const binDir = path.join(repo, 'node_modules/@antithesishq/bombadil/binaries')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(path.join(repo, 'node_modules/.bin'), { recursive: true })
  writeFileSync(path.join(repo, 'node_modules/.bin/bombadil'), '')
  expect(resolveBombadilBinary(repo, 'linux', 'x64')).toBe(
    path.join(repo, 'node_modules/.bin/bombadil')
  )
  writeFileSync(path.join(binDir, 'bombadil-linux-x64'), '')
  expect(resolveBombadilBinary(repo, 'linux', 'x64')).toBe(path.join(binDir, 'bombadil-linux-x64'))
  expect(resolveBombadilBinary(repo, 'win32', 'x64')).toBe(
    path.join(repo, 'node_modules/.bin/bombadil')
  )
})
