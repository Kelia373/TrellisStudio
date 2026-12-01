import { always, eventually, next, now, weighted } from '@antithesishq/bombadil'
import { isAction } from '@antithesishq/bombadil/actions'
import {
  type ActionTemplate,
  actions,
  extract,
  registerCustomAction
} from '@antithesishq/bombadil/browser'
import {
  noConsoleErrors,
  noUncaughtExceptions,
  noUnhandledPromiseRejections
} from '@antithesishq/bombadil/browser/defaults'
import { clicks, inputs, scroll, waitOnce } from '@antithesishq/bombadil/browser/defaults/actions'
import {
  activeDialogControlKeys,
  countOpenDialogs,
  type DefaultActionView,
  escapeMustCloseDialog,
  excludedSubmitRects,
  findControlElement,
  hasActiveKeyRecorder,
  hasVisibleComposer,
  isDefaultActionAllowed,
  isExcludedBugReportSubmit,
  nonChatSurfaceActive,
  PRESSABLE_ROLES,
  RUNE_MIRROR_SELECTOR,
  snapshotUi
} from './snapshot.ts'

export { noConsoleErrors, noUncaughtExceptions, noUnhandledPromiseRejections }

const BOMBADIL_DEVICE_ID = 'bombadil-device'
const FIRST_ACTION_KEY = 'bombadil.firstAction'
const FIRST_ACTION_DONE_KEY = 'bombadil.firstActionDone'

function parseFirstActionSpec(raw: string | null): { role: string; name: string } | null {
  if (!raw) return null
  const sep = raw.indexOf(':')
  if (sep <= 0) return { role: 'button', name: raw.trim() }
  const role = raw.slice(0, sep).trim()
  const name = raw.slice(sep + 1).trim()
  if (!role || !name) return null
  return { role, name }
}

const uiState = extract((state) => snapshotUi(state.document, state.window))

const needsDeviceSeed = extract((state) => {
  const storage = state.window.localStorage
  const device = storage.getItem('termul.deviceId')
  const token = storage.getItem('termul.webAuthToken')
  const hashHasToken = state.window.location.hash.startsWith('#token=')
  return device !== BOMBADIL_DEVICE_ID || !token || hashHasToken
})

const RUNE_MIRROR_READY_SELECTOR = `${RUNE_MIRROR_SELECTOR} *`

const loadingVisible = extract((state) => {
  const doc = state.document
  const statusLoading = [...doc.querySelectorAll('[role="status"], [aria-busy="true"]')].some(
    (el) => {
      const r = el.getBoundingClientRect()
      if (r.width < 1 || r.height < 1) return false
      const name = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
      return /loading/i.test(name)
    }
  )
  const text = doc.body?.innerText ?? ''
  const loadingText = /(?:^|\n)\s*(?:loading|connecting)(?:\.\.\.|…)?\s*(?:\n|$)/i.test(text)
  return statusLoading || loadingText
})

const readyToExplore = extract((state) => {
  const storage = state.window.localStorage
  if (storage.getItem('termul.deviceId') !== BOMBADIL_DEVICE_ID) return false
  if (!storage.getItem('termul.webAuthToken')) return false
  if (state.window.location.hash.startsWith('#token=')) return false
  const isRune = state.window.location.pathname.startsWith('/rune')
  if (isRune) {
    if (!state.document.querySelector(RUNE_MIRROR_READY_SELECTOR)) return false
    const statusEl = state.document.querySelector('#status')
    if (statusEl && /loading/i.test(statusEl.textContent ?? '')) return false
    return true
  }
  return Boolean(state.document.querySelector('button, a[href], [role="button"]'))
})

const pendingFirstAction = extract((state) => {
  if (state.window.sessionStorage.getItem(FIRST_ACTION_DONE_KEY) === '1') return null
  const fromStorage = state.window.sessionStorage.getItem(FIRST_ACTION_KEY)
  if (fromStorage) return parseFirstActionSpec(fromStorage)
  const fromQuery = new URLSearchParams(state.window.location.search).get('bombadil_first_action')
  return parseFirstActionSpec(fromQuery)
})

const blockedSubmitRects = extract((state) => excludedSubmitRects(state.document, state.window))

const dialogControlKeys = extract((state) => activeDialogControlKeys(state.document, state.window))

const composerControl = extract((state) => hasVisibleComposer(state.document, state.window))

const nonChatTabActive = extract((state) => nonChatSurfaceActive(state.document, state.window))

const openDialogCount = extract((state) => countOpenDialogs(state.document, state.window))

const keyRecorderActive = extract((state) => hasActiveKeyRecorder(state.document, state.window))

const pressedEscape = extract((state) => {
  const action = state.lastAction
  if (typeof action !== 'object' || action === null || !('PressKey' in action)) return false
  return action.PressKey.code === 27
})

const seedDevice = registerCustomAction('seedBombadilDevice', async (_document, window) => {
  window.localStorage.setItem('termul.deviceId', BOMBADIL_DEVICE_ID)
  const hash = window.location.hash
  if (hash.startsWith('#token=')) {
    window.localStorage.setItem(
      'termul.webAuthToken',
      decodeURIComponent(hash.slice('#token='.length))
    )
  }
  const params = new URLSearchParams(window.location.search)
  const firstAction = params.get('bombadil_first_action')
  if (firstAction) {
    window.sessionStorage.setItem(FIRST_ACTION_KEY, firstAction)
    params.delete('bombadil_first_action')
  }
  const cleanSearch = params.toString() ? `?${params.toString()}` : ''
  const nextHash = hash.startsWith('#token=') || !hash ? '#/' : hash
  window.history.replaceState(null, '', `${window.location.pathname}${cleanSearch}${nextHash}`)
  window.location.reload()
})

const waitForBoot = registerCustomAction('waitForTroupeBoot', async () => {
  await new Promise((resolve) => setTimeout(resolve, 2_000))
})

const pressByName = registerCustomAction(
  'pressByName',
  async (document, window, role: string, name: string) => {
    const first = parseFirstActionSpec(window.sessionStorage.getItem(FIRST_ACTION_KEY))
    if (first && first.role === role && first.name === name) {
      window.sessionStorage.setItem(FIRST_ACTION_DONE_KEY, '1')
    }
    const el = findControlElement(document, window, role, name)
    if (el) el.click()
  }
)

export const pinBombadilDevice = actions(() => (needsDeviceSeed.current ? [seedDevice()] : []))

export const waitWhileBooting = actions(() => {
  if (needsDeviceSeed.current) return []
  if (
    !readyToExplore.current ||
    (uiState.current.controls.length === 0 && uiState.current.dialog === null)
  ) {
    return [waitForBoot()]
  }
  return []
})

function hasPendingForcedAction(): boolean {
  const forced = pendingFirstAction.current
  if (!forced) return false
  return uiState.current.controls.some(
    (c) => c.role === forced.role && c.name === forced.name && !c.state.disabled
  )
}

export const forcedFirstAction = actions(() => {
  if (!readyToExplore.current) return []
  const forced = pendingFirstAction.current
  if (!forced) return []
  const present = uiState.current.controls.some(
    (c) => c.role === forced.role && c.name === forced.name && !c.state.disabled
  )
  return present ? [pressByName(forced.role, forced.name)] : []
})

const pressNamedControls = actions(() => {
  const state = uiState.current
  const inDialog = dialogControlKeys.current
  const allowedInDialog = inDialog && inDialog.length > 0 ? new Set(inDialog) : null
  const seen = new Set<string>()
  const result: ActionTemplate[] = []
  for (const control of state.controls) {
    if (control.state.disabled) continue
    if (!PRESSABLE_ROLES.has(control.role)) continue
    if (isExcludedBugReportSubmit(control.name, state.dialog)) continue
    const key = `${control.role}\u0000${control.name}`
    if (allowedInDialog && !allowedInDialog.has(key)) continue
    if (seen.has(key)) continue
    seen.add(key)
    result.push(pressByName(control.role, control.name))
  }
  return result
})

const pressEscapeOnDialog = actions(() =>
  uiState.current.dialog !== null ? [{ PressKey: { code: 27 } }] : []
)

function toDefaultActionView(action: ActionTemplate): DefaultActionView {
  if (isAction(action, 'Click')) {
    const { fingerprint, point } = action.Click
    return { kind: 'click', fingerprint, x: point.x, y: point.y }
  }
  if (isAction(action, 'DoubleClick')) {
    const { fingerprint, point } = action.DoubleClick
    return { kind: 'click', fingerprint, x: point.x, y: point.y }
  }
  if (isAction(action, 'PressKey')) return { kind: 'key', code: action.PressKey.code }
  return { kind: 'other' }
}

function isAllowedDefaultAction(action: ActionTemplate): boolean {
  return isDefaultActionAllowed(
    toDefaultActionView(action),
    uiState.current,
    blockedSubmitRects.current
  )
}

const safeClicks = clicks.filter(isAllowedDefaultAction)
const safeInputs = inputs.filter(isAllowedDefaultAction)

export const explore = weighted([
  [5, pressNamedControls],
  [4, safeClicks],
  [1, safeInputs],
  [1, scroll],
  [1, pressEscapeOnDialog],
  [1, waitOnce]
]).when(() => readyToExplore.current && !hasPendingForcedAction())

export const loadingNeverStuck = always(
  now(() => !needsDeviceSeed.current && loadingVisible.current).implies(
    eventually(() => !loadingVisible.current).within(20, 'seconds')
  )
)

export const chatRouteHasComposer = always(
  now(
    () =>
      readyToExplore.current &&
      !loadingVisible.current &&
      uiState.current.route === '#/c/:chat' &&
      uiState.current.dialog === null &&
      !nonChatTabActive.current
  ).implies(
    eventually(
      () =>
        composerControl.current ||
        uiState.current.route !== '#/c/:chat' ||
        uiState.current.dialog !== null ||
        nonChatTabActive.current
    ).within(5, 'seconds')
  )
)

/**
 * A dialog is gone in the first state after an Escape, or within 2 seconds of
 * it. The first-state rule absorbs state-sampling delay on a loaded host, where
 * the next state can land more than 2 s after the key. Skipped while something
 * inside the dialog owns the Escape (expanded combobox, menu, second dialog,
 * shortcut recorder capturing keys).
 */
export const escapeClosesDialog = always(
  now(() => {
    const before = uiState.current.dialog
    if (
      !escapeMustCloseDialog(uiState.current, openDialogCount.current, keyRecorderActive.current)
    ) {
      return true
    }
    const closed = () => uiState.current.dialog !== before
    return next(
      now(() => pressedEscape.current).implies(
        now(closed).or(next(closed)).or(eventually(closed).within(2, 'seconds'))
      )
    )
  })
)
