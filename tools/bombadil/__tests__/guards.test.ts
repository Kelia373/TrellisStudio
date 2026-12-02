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
import {
  ESCAPE_PROBE_BUDGET_MS,
  ESCAPE_PROBE_KEY,
  type EscapeProbeRecord,
  escapeProbeVerdict,
  isKnownEscapeGap,
  pressOutcome,
  runEscapeProbe
} from '../escape-probe'
import { validatePort } from '../ports'
import {
  buildServerEnv,
  checkGhAuthIsolated,
  GH_MISSING_MESSAGE,
  isolateGitHub,
  resolveBombadilBinary,
  runExitCode
} from '../run'
import { parseSeedArgs, seedServer, waitForHealth } from '../seed'
import {
  type EscapeObservation,
  fingerprintControl,
  hasVisibleComposer,
  isDefaultActionAllowed,
  nonChatSurfaceActive,
  observeEscapeLayers,
  snapshotUi
} from '../snapshot'
import {
  convertTraceJsonl,
  formatAction,
  isKnownConsoleViolation,
  type StateRecord
} from '../states'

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

  test('proceeds without gh on PATH: the server then cannot file issues', () => {
    expect(checkGhAuthIsolated({ GH_CONFIG_DIR: tempDir('bombadil-gh-cfg-'), PATH: '' })).toBe(
      'no-gh'
    )
    const dir = isolateGitHub({ PATH: tempDir('bombadil-empty-path-') })
    scratch.push(dir)
    expect(readdirSync(dir)).toEqual([])
    expect(GH_MISSING_MESSAGE).toBe('gh not on PATH: server cannot file issues')
  })

  test('still refuses a caller GH_CONFIG_DIR and hosts.yml when gh is missing', () => {
    expect(() => isolateGitHub({ GH_CONFIG_DIR: '/root/.config/gh', PATH: '' })).toThrow(
      'refusing to start: GH_CONFIG_DIR is set by the caller'
    )
    const dir = tempDir('bombadil-gh-cfg-')
    writeFileSync(path.join(dir, 'hosts.yml'), 'github.com:\n  user: someone\n')
    expect(() => checkGhAuthIsolated({ GH_CONFIG_DIR: dir, PATH: '' })).toThrow(
      'refusing to start: GH_CONFIG_DIR contains hosts.yml'
    )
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
    expect(checkGhAuthIsolated(env)).toBe('no-login')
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
      SHELL: '/bin/bash',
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

  test('keeps the caller SHELL and sets one when unset, so the server can spawn agents', () => {
    const opts = { homeDir: '/tmp/s/home', ghConfigDir: '/tmp/gh', token: 't' }
    expect(buildServerEnv({ SHELL: '/usr/bin/zsh' }, opts).SHELL).toBe('/usr/bin/zsh')
    expect(buildServerEnv({}, opts).SHELL).toBe('/bin/bash')
  })

  test('exits 2 on unknown violations, and on a violation exit unless every parsed violation is known', () => {
    const trace = (dumped: boolean, violations: number, unknown: number, malformed = 0) => ({
      dumped,
      violations,
      unknown,
      malformed
    })
    expect(runExitCode(0, trace(true, 0, 0))).toBe(0)
    expect(runExitCode(0, trace(true, 3, 3))).toBe(2)
    expect(runExitCode(1, trace(true, 0, 0))).toBe(1)
    expect(runExitCode(2, trace(true, 4, 0))).toBe(0)
    expect(runExitCode(2, trace(true, 4, 1))).toBe(2)
    // The trace dump failed: nothing was parsed, so the violation is unknown.
    expect(runExitCode(2, trace(false, 0, 0))).toBe(2)
    // Bombadil found a violation but none was parsed (rows without a UiState count as unknown).
    expect(runExitCode(2, trace(true, 0, 0))).toBe(2)
    // A line that was not JSON may hold the violation.
    expect(runExitCode(2, trace(true, 2, 0, 1))).toBe(2)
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
})

function loadTrace(file: string) {
  return convertTraceJsonl(readFileSync(path.join(FIXTURES_DIR, file), 'utf8'), file)
}

const obs = (
  dialog: string | null,
  count: number,
  layers: string[] = [],
  focusInside = false,
  focusRole: string | null = null
): EscapeObservation => ({
  dialog,
  count,
  layers,
  focusInside,
  focusRole,
  focusTag: 'canvas',
  focusName: null
})

function probe(
  start: EscapeObservation,
  presses: Array<[EscapeObservation, EscapeObservation, number]>
): EscapeProbeRecord {
  return {
    seq: 1,
    dialog: start.dialog,
    count: start.count,
    focusInside: start.focusInside,
    focusRole: start.focusRole,
    presses: presses.map(([before, after, elapsedMs]) => ({ before, after, elapsedMs })),
    lateCloseMs: null,
    complete: true,
    truncated: false
  }
}

const PALETTE = 'focused combobox Search commands, projects, chats, settings…'

describe('escapeClosesDialog decision, literal cases from the saved traces', () => {
  test('the literal starts below are the saved trace states', () => {
    const lane2 = loadTrace('react-lane2-escape.trace.jsonl').records
    const react5 = loadTrace('react5-masked-escape.trace.jsonl').records
    const at = (records: StateRecord[], index: number) => records.find((r) => r.index === index)!
    const pick = (r: StateRecord) => [r.dialog, r.focus]
    expect(pick(at(lane2, 10))).toEqual(['Preferences', 'combobox'])
    expect(pick(at(lane2, 11))).toEqual(['Preferences', null])
    expect(pick(at(lane2, 14))).toEqual(['Preferences', 'dialog'])
    expect(pick(at(lane2, 15))).toEqual([null, 'button'])
    expect(pick(at(lane2, 93))).toEqual(['Agent launcher', 'button'])
    expect(pick(at(lane2, 94))).toEqual(['Agent launcher', 'button'])
    expect(react5.map((r) => [r.index, r.action, r.dialog, r.focus])).toEqual([
      [209, 'pressByName(button, "Connectors, 0 on")', 'Agent launcher', 'textbox'],
      [210, 'PressKey(Escape)', 'Agent launcher', 'textbox'],
      [211, 'pressByName(button, "Open keyboard shortcuts menu")', 'Agent launcher', 'button'],
      [212, 'pressByName(button, "Connected")', 'Shortcut Menu', 'button']
    ])
    const lane4 = loadTrace('rune-lane4-escape.trace.jsonl').records
    for (const index of [42, 43, 45, 46, 76, 77]) {
      expect(at(lane4, index).dialog).toBe('Agent launcher')
    }
  })

  test('lane 2 state 10: Escape closes the command palette over Preferences, the next Escape closes Preferences', () => {
    // State 10: Preferences open, focus in the palette's expanded combobox (a top overlay, not a dialog).
    // State 11: one Escape later the palette is gone and Preferences is still open.
    const s10 = obs('Preferences', 1, [PALETTE], false, 'combobox')
    const s11 = obs('Preferences', 1, [], false, null)
    expect(pressOutcome(s10, s10, s11)).toBe('peeled')
    const twoPresses = probe(s10, [
      [s10, s11, 60],
      [s11, obs(null, 0), 180]
    ])
    expect(escapeProbeVerdict(twoPresses)).toBe('closed')
    // Peeling the palette and then nothing within 2 s is a failure.
    const stuck = probe(s10, [
      [s10, s11, 60],
      [s11, s11, 2_004]
    ])
    expect(escapeProbeVerdict(stuck)).toBe('failed')
  })

  test('lane 2 state 14: Preferences is gone after one Escape', () => {
    const s14 = obs('Preferences', 1, [], true, 'dialog')
    // Escape at state 15 (1796143823103455) left no dialog.
    const record = probe(s14, [[s14, obs(null, 0, [], false, 'button'), 160]])
    expect(escapeProbeVerdict(record)).toBe('closed')
    expect(isKnownEscapeGap('react', record)).toBe(false)
  })

  test('lane 2 state 93: React Agent launcher opened from New chat in gamma, focus outside, ignores Escape (known)', () => {
    const s93 = obs('Agent launcher', 1, [], false, 'button')
    const record = probe(s93, [[s93, obs('Agent launcher', 1, [], false, 'button'), 2_001]])
    expect(escapeProbeVerdict(record)).toBe('failed')
    expect(isKnownEscapeGap('react', record)).toBe(true)
  })

  test('rune lane 4 states 42-43, 45-46, 76-77: the Rune Agent launcher ignores Escape (known)', () => {
    const start = obs('Agent launcher', 1, [], false, 'textbox')
    const record = probe(start, [
      [start, obs('Agent launcher', 1, [], false, 'application'), 2_002]
    ])
    expect(escapeProbeVerdict(record)).toBe('failed')
    expect(isKnownEscapeGap('rune', record)).toBe(true)
  })

  test('react5 states 209-212: the launcher stays open and no other action can stand in for the Escape', () => {
    // At head e04f1ad the Escape at 210 left the launcher open at 210 and 211; an unrelated
    // press at 212 swapped it for the Shortcut Menu and the old formula passed. The probe
    // waits inside one action, so its record ends at the still-open launcher.
    const s209 = obs('Agent launcher', 1, [], true, 'textbox')
    const record = probe(s209, [[s209, obs('Agent launcher', 1, [], true, 'textbox'), 2_003]])
    expect(escapeProbeVerdict(record)).toBe('failed')
    // Focus was inside the launcher, so this is not the documented React gap.
    expect(isKnownEscapeGap('react', record)).toBe(false)
    expect(isKnownEscapeGap('rune', record)).toBe(true)
  })

  test('receipts q2-fix3 r3-react 435/441: Report a bug ignores Escape while Drafting… (known)', () => {
    const start = obs('Report a bug', 1, ['query Short summary of the bug'], false, null)
    const record = probe(start, [[start, start, 2_052]])
    const drafting = [{ role: 'button', name: 'Drafting…' }]
    expect(isKnownEscapeGap('react', record, drafting)).toBe(true)
    expect(isKnownEscapeGap('rune', record, drafting)).toBe(true)
    expect(isKnownEscapeGap('react', record, [{ role: 'button', name: 'Draft with AI' }])).toBe(
      false
    )
  })

  test('receipts q2-fix3 r3-react 119/120: the React Shortcut Menu ignores Escape while focus is on an idle recorder (known)', () => {
    // ShortcutRecorder.tsx names the focused recorder "Record <label> shortcut".
    const recording = {
      ...obs('Shortcut Menu', 1, ['recorder Record Command palette shortcut'], true, 'button'),
      focusName: 'Record Command palette shortcut'
    }
    const idle = { ...recording, layers: [] }
    const record = probe(recording, [
      [recording, idle, 110],
      [idle, idle, 2_027]
    ])
    expect(escapeProbeVerdict(record)).toBe('failed')
    expect(isKnownEscapeGap('react', record)).toBe(true)
    expect(isKnownEscapeGap('rune', record)).toBe(false)
    // Still recording when it failed: the recorder never let go of the Escape, unknown.
    expect(isKnownEscapeGap('react', probe(recording, [[recording, recording, 2_001]]))).toBe(false)
  })

  test('triage rune-prefs-composer: Rune Preferences leaves focus in the composer behind it (known)', () => {
    const behind = { ...obs('Preferences', 1, ['back Back to app']), focusTag: 'textarea' }
    const record = probe(behind, [[behind, { ...behind, focusTag: 'canvas' }, 2_003]])
    expect(isKnownEscapeGap('rune', record)).toBe(true)
    expect(isKnownEscapeGap('react', record)).toBe(false)
    const onCanvas = { ...behind, focusTag: 'canvas' }
    expect(isKnownEscapeGap('rune', probe(onCanvas, [[onCanvas, onCanvas, 2_003]]))).toBe(false)
  })

  test('final-rune 106/109: Rune Preferences on Keyboard shortcuts, recorder state not mirrored (known)', () => {
    // Triage rune-prefs-recorder: pressing a shortcut row records ("Press keys…" on screen),
    // the first Escape cancels it and the second closes Preferences; the mirror is identical.
    const start = obs('Preferences', 1, ['back Back to app'])
    const record = probe(start, [[start, start, 2_004]])
    const page = [{ role: 'button', name: 'Reset all shortcuts' }]
    expect(isKnownEscapeGap('rune', record, page)).toBe(true)
    expect(isKnownEscapeGap('react', record, page)).toBe(false)
    expect(isKnownEscapeGap('rune', record, [{ role: 'button', name: 'About' }])).toBe(false)
  })

  test('final-rune 78/82/87/96: Escape never reaches Rune with focus in the canvas iframe or on body (known)', () => {
    // Triage rune-canvas-iframe: the FigCraft iframe stays over the launcher and selector and
    // keeps focus. Triage rune-selector-body-focus: with focus on body Rune ignores Escape,
    // where React closes (final-react probes with focusTag body).
    for (const focusTag of ['iframe', 'body']) {
      const start = { ...obs('Agent and model selector', 1), focusTag }
      const record = probe(start, [[start, start, 2_035]])
      expect(isKnownEscapeGap('rune', record)).toBe(true)
      expect(isKnownEscapeGap('react', record)).toBe(false)
    }
    const onCanvas = { ...obs('Agent and model selector', 1), focusTag: 'canvas' }
    expect(isKnownEscapeGap('rune', probe(onCanvas, [[onCanvas, onCanvas, 2_035]]))).toBe(false)
  })

  test('a close slower than 2 s fails; no dialog is skipped; a dropped count closes', () => {
    const open = obs('Preferences', 1)
    expect(escapeProbeVerdict(probe(open, [[open, obs(null, 0), 2_400]]))).toBe('failed')
    expect(escapeProbeVerdict(probe(obs(null, 0), []))).toBe('skipped')
    expect(escapeProbeVerdict(null)).toBe('skipped')
    // A state taken while the probe still ran is a failure, never a known gap.
    const running = { ...probe(obs('Agent launcher', 1), []), complete: false }
    expect(escapeProbeVerdict(running)).toBe('failed')
    expect(isKnownEscapeGap('rune', running)).toBe(false)
    const stacked = obs('Confirm', 2)
    expect(escapeProbeVerdict(probe(stacked, [[stacked, obs('Preferences', 1), 90]]))).toBe(
      'closed'
    )
    // A fourth press is never allowed, even after three peels.
    const layered = obs('Agent and model selector', 1, ['a', 'b', 'c'])
    const peel = (layers: string[]) => obs('Agent and model selector', 1, layers)
    expect(
      escapeProbeVerdict(
        probe(layered, [
          [layered, peel(['b', 'c']), 50],
          [peel(['b', 'c']), peel(['c']), 50],
          [peel(['c']), peel([]), 50]
        ])
      )
    ).toBe('failed')
  })
})

describe('Escape layers come from the topmost dialog or keyboard focus only', () => {
  test('an unfocused menu or expanded combobox behind the dialog is not a layer', () => {
    const page = dom(
      '<div role="menu"><div role="menuitem">Rename</div></div>' +
        '<input role="combobox" aria-expanded="true" aria-label="Search">' +
        '<div role="dialog" aria-label="Preferences"><button>Close</button></div>'
    )
    expect(observeEscapeLayers(page.document, page.window)).toEqual({
      dialog: 'Preferences',
      count: 1,
      layers: [],
      focusInside: false,
      focusRole: null,
      focusTag: 'body',
      focusName: null
    })
  })

  test('a focused expanded combobox over the dialog, a recorder or a query inside it are layers', () => {
    const page = dom(
      '<div role="dialog" aria-label="Shortcut Menu">' +
        '<button data-recording="true" aria-label="Record Zoom out shortcut">Press keys…</button>' +
        '<input type="search" aria-label="Filter shortcuts" value="zoom"></div>' +
        '<input role="combobox" aria-expanded="true" aria-label="Search commands">'
    )
    ;(page.document.querySelector('[role="combobox"]') as HTMLElement).focus()
    expect(observeEscapeLayers(page.document, page.window).layers).toEqual([
      'focused combobox Search commands',
      'query Filter shortcuts',
      'recorder Record Zoom out shortcut'
    ])
  })

  test('Rune: the hidden field holding the selector query is a layer, a composer behind Preferences is not', () => {
    // Shapes from the triage captures (receipts/q2-fix3/triage): Rune mirrors no search field,
    // and edits the focused field in a hidden textarea named after it, outside the mirror.
    const rune = (dialog: string, outside: string, field: string, value: string) => {
      const page = dom(
        `<div data-rune-a11y="">${outside}<div role="dialog" aria-label="${dialog}"><button>Back to agents</button></div></div>` +
          `<textarea aria-label="${field}"></textarea>`,
        'http://127.0.0.1:8197/rune/#/'
      )
      const field_ = page.document.querySelector('textarea') as HTMLTextAreaElement
      field_.value = value
      field_.focus()
      return observeEscapeLayers(page.document, page.window)
    }
    expect(rune('Agent and model selector', '', 'Search models and agents', 'zzq').layers).toEqual([
      'back Back to agents',
      'query Search models and agents'
    ])
    const prefs = rune('Preferences', '<button>Message</button>', 'Message', 'hello')
    expect(prefs.layers).toEqual(['back Back to agents'])
    expect([prefs.focusInside, prefs.focusTag]).toEqual([false, 'textarea'])
    expect(rune('Agent and model selector', '', 'Search models and agents', '').layers).toEqual([
      'back Back to agents'
    ])
  })

  test('text fields are named without their text', () => {
    const page = dom(
      '<div role="dialog" aria-label="Report a bug"><textarea placeholder="What happened?">secret draft</textarea></div>'
    )
    const field = page.document.querySelector('textarea') as HTMLTextAreaElement
    field.value = 'typed text'
    field.focus()
    const seen = observeEscapeLayers(page.document, page.window)
    expect([seen.layers, seen.focusName]).toEqual([['query What happened?'], 'What happened?'])
  })

  test('the topmost dialog is the last open one, and every open dialog is counted', () => {
    const page = dom(
      '<div role="dialog" aria-label="Preferences"></div><div role="alertdialog" aria-label="Discard changes?"></div><div role="dialog" hidden></div>'
    )
    const seen = observeEscapeLayers(page.document, page.window)
    expect([seen.dialog, seen.count]).toEqual(['Discard changes?', 2])
  })
})

describe('runEscapeProbe presses Escape and waits inside one action', () => {
  /** A dialog that closes on Escape only when `accept(event)` says so. */
  function page(html: string, accept: (event: KeyboardEvent, doc: Document) => boolean) {
    const p = dom(html)
    p.document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !accept(event, p.document)) return
      setTimeout(() => p.document.querySelector('[role="dialog"]')?.remove(), 30)
    })
    return p
  }

  test('a dialog that closes on Escape is closed after one press', async () => {
    const p = page(
      '<div role="dialog" aria-label="Preferences"><button>Done</button></div>',
      () => true
    )
    const record = await runEscapeProbe(p.document, p.window)
    expect(record.seq).toBe(1)
    expect(record.complete).toBe(true)
    expect((p.window as unknown as Record<string, unknown>)[ESCAPE_PROBE_KEY]).toEqual(record)
    expect(record.presses).toHaveLength(1)
    expect(record.presses[0]!.after.dialog).toBe(null)
    expect(record.presses[0]!.elapsedMs).toBeLessThan(2_000)
    expect(escapeProbeVerdict(record)).toBe('closed')
  })

  test('a query inside the dialog takes the first Escape, the second closes it', async () => {
    const p = page(
      '<div role="dialog" aria-label="Agent and model selector"><input aria-label="Search agents" value="cla"></div>',
      (_event, doc) => {
        const input = doc.querySelector('input') as HTMLInputElement
        if (!input.value) return true
        input.value = ''
        return false
      }
    )
    const record = await runEscapeProbe(p.document, p.window)
    expect(record.presses.map((press) => press.before.layers)).toEqual([
      ['query Search agents'],
      []
    ])
    expect(escapeProbeVerdict(record)).toBe('closed')
  })

  test('the React Agent launcher gap: Escape from an outside button fails and is known', async () => {
    const html =
      '<button id="outside">New chat in gamma</button><div role="dialog" aria-label="Agent launcher"><textarea aria-label="Message"></textarea></div>'
    const accept = (event: KeyboardEvent, doc: Document) =>
      Boolean(doc.querySelector('[role="dialog"]')?.contains(event.target as Node))
    const outside = page(html, accept)
    ;(outside.document.getElementById('outside') as HTMLElement).focus()
    const missed = await runEscapeProbe(outside.document, outside.window, 2_100)
    expect(missed.focusInside).toBe(false)
    expect(missed.presses).toHaveLength(1)
    expect(missed.presses[0]!.after.dialog).toBe('Agent launcher')
    expect(missed.presses[0]!.elapsedMs).toBeGreaterThanOrEqual(2_000)
    expect(escapeProbeVerdict(missed)).toBe('failed')
    expect(isKnownEscapeGap('react', missed)).toBe(true)

    const inside = page(html, accept)
    ;(inside.document.querySelector('textarea') as HTMLElement).focus()
    const record = await runEscapeProbe(inside.document, inside.window)
    expect(record.focusInside).toBe(true)
    expect(escapeProbeVerdict(record)).toBe('closed')
  }, 10_000)

  test('a dialog ignoring Escape fails even with an unfocused menu behind it, and records a late close', async () => {
    const p = dom(
      '<div role="menu"><div role="menuitem">Rename</div></div><div role="dialog" aria-label="Preferences"></div>'
    )
    setTimeout(() => p.document.querySelector('[role="dialog"]')?.remove(), 2_300)
    const record = await runEscapeProbe(p.document, p.window)
    expect(record.presses).toHaveLength(1)
    expect(escapeProbeVerdict(record)).toBe('failed')
    expect(record.lateCloseMs).toBeGreaterThanOrEqual(2_000)
    // A second probe on the same page counts up.
    expect((await runEscapeProbe(p.document, p.window)).seq).toBe(2)
  }, 10_000)

  test('the probe ends within its budget, under the 5 s Bombadil action window', async () => {
    const p = dom('<div role="dialog" aria-label="Preferences"></div>')
    const started = Date.now()
    const record = await runEscapeProbe(p.document, p.window)
    expect(Date.now() - started).toBeLessThan(ESCAPE_PROBE_BUDGET_MS + 300)
    expect([record.complete, record.truncated, record.presses[0]!.elapsedMs >= 2_000]).toEqual([
      true,
      false,
      true
    ])
    // A press the budget cut before its 2 s were up is reported, and is never a known gap.
    const cut = await runEscapeProbe(p.document, p.window, 500)
    expect([cut.truncated, escapeProbeVerdict(cut)]).toEqual([true, 'failed'])
  }, 10_000)
})

describe('known Escape classification reads the probe record on the violating state', () => {
  const violation = { name: 'escapeClosesDialog', violation: { Always: {} } }
  const line = (index: number, client: 'react' | 'rune', record: EscapeProbeRecord | null) =>
    JSON.stringify({
      index,
      metadata: {
        timestamp: index * 1_000,
        action: { Custom: { name: 'escapeProbe', arguments: [] } },
        snapshots: [
          {
            name: 'uiState',
            value: {
              client,
              route: '#/',
              dialog: record?.dialog ?? null,
              controls: [],
              focus: null
            }
          },
          { name: 'escapeProbe', value: record }
        ],
        violations: [violation]
      }
    })
  const failed = (dialog: string, focusInside: boolean) => {
    const start = obs(dialog, 1, [], focusInside)
    return probe(start, [[start, start, 2_001]])
  }

  test('React launcher with focus outside and Rune launcher are known; focus inside or another dialog is unknown', () => {
    const result = convertTraceJsonl(
      [
        line(1, 'react', failed('Agent launcher', false)),
        line(2, 'rune', failed('Agent launcher', true)),
        line(3, 'react', failed('Agent launcher', true)),
        line(4, 'rune', failed('Preferences', false)),
        line(5, 'react', null)
      ].join('\n')
    )
    expect(result.byKind).toEqual({ escapeClosesDialog: { total: 5, known: 2 } })
    expect(result.records[0]!.escapeProbe?.dialog).toBe('Agent launcher')
  })

  test('Report a bug busy right before the probe counts, as in r4-react states 463-464', () => {
    const state = (index: number, controls: string[], record: EscapeProbeRecord | null) =>
      JSON.stringify({
        index,
        metadata: {
          timestamp: index,
          action: record ? { Custom: { name: 'escapeProbe', arguments: [] } } : null,
          snapshots: [
            {
              name: 'uiState',
              value: {
                client: 'react',
                route: '#/',
                dialog: 'Report a bug',
                controls: controls.map((name) => ({
                  role: 'button',
                  name,
                  state: { selected: false, expanded: null, checked: null, disabled: false }
                })),
                focus: 'textbox'
              }
            },
            { name: 'escapeProbe', value: record }
          ],
          violations: record ? [violation] : []
        }
      })
    // Drafting ended during the probe: the state it produced shows Draft with AI again.
    const draftingThenDone = convertTraceJsonl(
      [
        state(463, ['Drafting…'], null),
        state(464, ['Draft with AI'], failed('Report a bug', true))
      ].join('\n')
    )
    expect(draftingThenDone.byKind).toEqual({ escapeClosesDialog: { total: 1, known: 1 } })
    const neverBusy = convertTraceJsonl(
      [
        state(463, ['Draft with AI'], null),
        state(464, ['Draft with AI'], failed('Report a bug', true))
      ].join('\n')
    )
    expect(neverBusy.byKind).toEqual({ escapeClosesDialog: { total: 1, known: 0 } })
  })

  test('a violation on a row without a UiState is counted as unknown', () => {
    const row = JSON.stringify({
      index: 1,
      metadata: { timestamp: 1, action: null, snapshots: [], violations: [violation] }
    })
    const result = convertTraceJsonl(`${row}\n{"truncated`)
    expect([result.written, result.skipped, result.malformed]).toEqual([0, 2, 1])
    expect([result.violations, result.unknown]).toEqual([1, 1])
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
