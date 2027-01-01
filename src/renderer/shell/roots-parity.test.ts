/**
 * Structural guardrails for the merged App/TauriApp shell (Item #237 P1-06).
 *
 * Both host roots must delegate common initialization and routing to
 * `shell/`, and the shared shell/effects must stay free of host environment
 * branches (host differences are injected by the outer roots).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const RENDERER_DIR = join(__dirname, '..')
const read = (...parts: string[]): string => readFileSync(join(RENDERER_DIR, ...parts), 'utf-8')

const SHARED_FILES = [
  ['shell', 'AppShell.tsx'],
  ['shell', 'app-router.tsx'],
  ['shell', 'use-shared-app-effects.ts']
] as const

const ROOTS = ['App.tsx', 'TauriApp.tsx'] as const

// Representative shared hooks that used to be duplicated in both root files.
const SHARED_HOOKS = [
  'useVisibilityState()',
  'useAcpListeners()',
  'useAcpAgents()',
  'useAcpHistory()',
  'useWorktreeBranchRenamed()',
  'useTerminalAutoSave()',
  'useCrashRecovery()',
  'useQuotaProbeScheduler()',
  'usePreventNativeContextMenu()',
  'useSmoothWheelScroll()'
] as const

describe('App/TauriApp shared shell parity', () => {
  it('both roots delegate to AppShell + createAppRouter and own no duplicate router', () => {
    for (const root of ROOTS) {
      const source = read(root)
      expect(source, `${root} imports AppShell`).toMatch(
        /import\s*\{\s*AppShell\s*\}\s*from\s*'\.\/shell\/AppShell'/
      )
      expect(source, `${root} renders AppShell once`).toMatch(/<AppShell/)
      expect(source, `${root} creates the shared router`).toMatch(/createAppRouter\(\)/)
      expect(source, `${root} must not define its own hash router`).not.toMatch(
        /createHashRouter\(/
      )
    }
    const router = read('shell', 'app-router.tsx')
    expect(router).toMatch(/createHashRouter\(/)
    expect(router.match(/createHashRouter\(/g)).toHaveLength(1)
  })

  it('shared effects own the common hook list once, not the host roots', () => {
    const shared = read('shell', 'use-shared-app-effects.ts')
    for (const root of ROOTS) {
      const source = read(root)
      for (const hook of SHARED_HOOKS) {
        expect(source, `${root} must not duplicate ${hook}`).not.toContain(hook)
      }
    }
    for (const hook of SHARED_HOOKS) {
      expect(shared, `shared effects mount ${hook}`).toContain(hook)
    }
    expect(shared.match(/useAcpListeners\(\)/g)).toHaveLength(1)
    expect(shared.match(/useVisibilityState\(\)/g)).toHaveLength(1)
  })

  it('shared shell/effects/router contain no runtime environment branches', () => {
    for (const parts of SHARED_FILES) {
      const source = read(...parts)
      const label = parts.join('/')
      expect(source, `${label} must not branch on Tauri context`).not.toMatch(/isTauriContext/)
      expect(source, `${label} must not inspect Tauri internals`).not.toMatch(/__TAURI_INTERNALS__/)
      expect(source, `${label} must not import a host-only hook`).not.toMatch(
        /use-prevent-devtools-shortcuts|use-notification-click-router|use-prevent-alt-menu/
      )
    }
  })

  it('web/desktop host capabilities stay in the outer roots', () => {
    const web = read('App.tsx')
    expect(web).toMatch(/ServerSetupGate/)
    expect(web).toMatch(/usePreventAltMenu\(\)/)
    expect(web).toMatch(/useRuneFallbackNotice\(\)/)
    expect(web).not.toMatch(/usePreventDevToolsShortcuts|useNotificationClickRouter/)

    const desktop = read('TauriApp.tsx')
    expect(desktop).toMatch(/useWindowState\(\)/)
    expect(desktop).toMatch(/usePreventDevToolsShortcuts\(\)/)
    expect(desktop).toMatch(/useNotificationClickRouter\(\)/)
    expect(desktop).toMatch(/initNotificationPermissions\(\)/)
    expect(desktop).not.toMatch(/ServerSetupGate|usePreventAltMenu|useRuneFallbackNotice/)
  })
})
