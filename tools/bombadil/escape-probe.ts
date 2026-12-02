/**
 * The Escape probe: one exploration action that presses Escape on the open
 * dialog and waits for the outcome itself, so no other action can close or
 * replace the dialog in between. The outcome is written to page state and
 * read back by the `escapeProbe` extractor.
 *
 * Bombadil 0.8.0 takes the next state 5 s after a custom action starts, even
 * while the action still runs (measured), so the probe ends within a 4 s
 * budget and publishes its record as it goes.
 *
 * Keep this module browser-safe (no Node/Bun-only imports): the Bombadil spec
 * bundles it into the page.
 */

import { type EscapeObservation, observeEscapeLayers } from './snapshot.ts'
import type { UiClient, UiControl } from './ui-state.ts'

/** Each press must close the dialog, or peel an inner layer, within this time. */
export const ESCAPE_PRESS_LIMIT_MS = 2_000
/** Presses allowed when earlier presses each peel an inner layer of the same dialog. */
export const ESCAPE_MAX_PRESSES = 3
/** After a failure the probe keeps watching, only to record a late close, within its budget. */
export const ESCAPE_LATE_WATCH_MS = 2_000
/** The whole probe ends within this, under Bombadil's 5 s custom-action window. */
export const ESCAPE_PROBE_BUDGET_MS = 4_000
const POLL_MS = 50

export const ESCAPE_PROBE_KEY = '__bombadilEscapeProbe'

export type EscapePress = {
  before: EscapeObservation
  after: EscapeObservation
  elapsedMs: number
}

export type EscapeProbeRecord = {
  seq: number
  /** Topmost dialog and dialog count before the first press. */
  dialog: string | null
  count: number
  /** Keyboard focus was inside the topmost dialog when Escape was first pressed. */
  focusInside: boolean
  focusRole: string | null
  presses: EscapePress[]
  /** Milliseconds from the last press to a close seen after the limit, or null. */
  lateCloseMs: number | null
  /** The probe finished; false when the state was taken while it still ran. */
  complete: boolean
  /** A press was cut short by the budget before its 2 s were up. */
  truncated: boolean
}

export type PressOutcome = 'closed' | 'peeled' | 'open'

/**
 * One press against the dialog that was on top before the first press. It is
 * still open when the same dialog is on top and the dialog count did not drop.
 * Otherwise it closed. It peeled a layer when it stayed open and a layer seen
 * before the press is gone after it.
 */
export function pressOutcome(
  target: Pick<EscapeProbeRecord, 'dialog' | 'count'>,
  before: Pick<EscapeObservation, 'layers'>,
  after: Pick<EscapeObservation, 'dialog' | 'count' | 'layers'>
): PressOutcome {
  if (after.dialog !== target.dialog || after.count < target.count) return 'closed'
  return before.layers.some((layer) => !after.layers.includes(layer)) ? 'peeled' : 'open'
}

export type EscapeVerdict = 'closed' | 'failed' | 'skipped'

/**
 * `closed` when the dialog is gone within 2 s of an Escape press, after at
 * most two earlier presses that each peeled an inner layer within 2 s.
 * `skipped` when no dialog was open. Anything else failed.
 */
export function escapeProbeVerdict(record: EscapeProbeRecord | null): EscapeVerdict {
  if (!record || record.dialog === null) return 'skipped'
  if (!record.complete) return 'failed'
  for (let i = 0; i < record.presses.length && i < ESCAPE_MAX_PRESSES; i++) {
    const press = record.presses[i]!
    if (press.elapsedMs > ESCAPE_PRESS_LIMIT_MS) return 'failed'
    const outcome = pressOutcome(record, press.before, press.after)
    if (outcome === 'closed') return 'closed'
    if (outcome !== 'peeled') return 'failed'
  }
  return 'failed'
}

const BUSY_REPORT_CONTROLS: ReadonlySet<string> = new Set(['Drafting…', 'Submitting…'])

/**
 * Documented Escape gaps (README "Known violations"); every other failure is
 * unknown. `controls` are the controls on screen right before and after the probe.
 */
export function isKnownEscapeGap(
  client: UiClient,
  record: EscapeProbeRecord | null,
  controls: ReadonlyArray<Pick<UiControl, 'role' | 'name'>> = []
): boolean {
  if (escapeProbeVerdict(record) !== 'failed' || !record) return false
  if (!record.complete || record.truncated) return false
  const failed = record.presses.at(-1)?.before
  if (!failed) return false
  // Rune takes keys only on its canvas and hidden fields. With DOM focus on the page body, or
  // in the FigCraft canvas iframe that stays over Rune's dialogs, Escape never reaches it.
  if (client === 'rune' && (failed.focusTag === 'body' || failed.focusTag === 'iframe')) {
    return true
  }
  switch (record.dialog) {
    case 'Agent launcher':
      // React closes the launcher only on an Escape that starts inside it; Rune ignores it.
      return client === 'rune' || !record.focusInside
    case 'Report a bug':
      // Both clients refuse to close while a draft or a submission is in flight.
      return controls.some((c) => c.role === 'button' && BUSY_REPORT_CONTROLS.has(c.name))
    case 'Shortcut Menu':
      // React: the menu ignores Escape while focus is on a recorder, even one not recording.
      return (
        client === 'react' &&
        /^Record .+ shortcut$/.test(failed.focusName ?? '') &&
        !failed.layers.some((layer) => layer.startsWith('recorder '))
      )
    case 'Preferences':
      if (client !== 'rune') return false
      // Rune: a focused text field (the composer behind, which keeps focus when Preferences
      // opens, or its own search field) takes the first Escape and only blurs.
      if (failed.focusTag === 'textarea' && !failed.focusInside) return true
      // Rune, Keyboard shortcuts page: a recorder may be recording and takes the Escape, but
      // Rune's mirror does not say so (React marks it data-recording).
      return controls.some((c) => c.role === 'button' && c.name === 'Reset all shortcuts')
    default:
      return false
  }
}

/** Escape as a keyboard press on the focused element, as a real key goes. */
function dispatchEscape(document: Document, window: Window): void {
  const active = document.activeElement
  const target =
    active && active !== document.documentElement ? active : (document.body ?? document)
  for (const type of ['keydown', 'keyup']) {
    const event = new (window as Window & typeof globalThis).KeyboardEvent(type, {
      key: 'Escape',
      code: 'Escape',
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window
    })
    Object.defineProperty(event, 'keyCode', { get: () => 27 })
    Object.defineProperty(event, 'which', { get: () => 27 })
    target.dispatchEvent(event)
  }
}

function sleep(window: Window, ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/**
 * Press Escape on the topmost dialog and wait for it to close, peeling at most
 * two inner layers. The record is published on `window` as it goes.
 */
export async function runEscapeProbe(
  document: Document,
  window: Window,
  budgetMs = ESCAPE_PROBE_BUDGET_MS
): Promise<EscapeProbeRecord> {
  const probeWindow = window as Window & { [ESCAPE_PROBE_KEY]?: EscapeProbeRecord }
  const observe = () => observeEscapeLayers(document, window)
  const now = () => window.performance.now()
  const startedAt = now()
  const start = observe()
  const record: EscapeProbeRecord = {
    seq: (probeWindow[ESCAPE_PROBE_KEY]?.seq ?? 0) + 1,
    dialog: start.dialog,
    count: start.count,
    focusInside: start.focusInside,
    focusRole: start.focusRole,
    presses: [],
    lateCloseMs: null,
    complete: false,
    truncated: false
  }
  const publish = () => {
    probeWindow[ESCAPE_PROBE_KEY] = structuredClone(record)
  }
  publish()

  let before = start
  for (let press = 0; record.dialog !== null && press < ESCAPE_MAX_PRESSES; press++) {
    const pressedAt = now()
    const waitUntil = Math.min(pressedAt + ESCAPE_PRESS_LIMIT_MS, startedAt + budgetMs)
    dispatchEscape(document, window)
    let after = observe()
    let outcome = pressOutcome(record, before, after)
    while (outcome === 'open' && now() < waitUntil) {
      await sleep(window, POLL_MS)
      after = observe()
      outcome = pressOutcome(record, before, after)
    }
    const elapsedMs = Math.round(now() - pressedAt)
    record.presses.push({ before, after, elapsedMs })
    if (outcome === 'open' && elapsedMs < ESCAPE_PRESS_LIMIT_MS) record.truncated = true
    publish()
    if (outcome === 'closed') break
    if (outcome === 'peeled' && press + 1 < ESCAPE_MAX_PRESSES) {
      before = after
      continue
    }
    const watchUntil = Math.min(
      pressedAt + ESCAPE_PRESS_LIMIT_MS + ESCAPE_LATE_WATCH_MS,
      startedAt + budgetMs
    )
    while (now() < watchUntil) {
      await sleep(window, POLL_MS)
      if (pressOutcome(record, before, observe()) === 'closed') {
        record.lateCloseMs = Math.round(now() - pressedAt)
        break
      }
    }
    break
  }
  record.complete = true
  publish()
  return record
}

function isObservation(value: unknown): value is EscapeObservation {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    (v.dialog === null || typeof v.dialog === 'string') &&
    typeof v.count === 'number' &&
    Array.isArray(v.layers) &&
    v.layers.every((layer) => typeof layer === 'string') &&
    typeof v.focusInside === 'boolean' &&
    (v.focusRole === null || typeof v.focusRole === 'string') &&
    typeof v.focusTag === 'string' &&
    (v.focusName === null || typeof v.focusName === 'string')
  )
}

/** Runtime guard for a probe record read back from a trace. */
export function isEscapeProbeRecord(value: unknown): value is EscapeProbeRecord {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.seq === 'number' &&
    (v.dialog === null || typeof v.dialog === 'string') &&
    typeof v.count === 'number' &&
    typeof v.focusInside === 'boolean' &&
    (v.focusRole === null || typeof v.focusRole === 'string') &&
    (v.lateCloseMs === null || typeof v.lateCloseMs === 'number') &&
    typeof v.complete === 'boolean' &&
    typeof v.truncated === 'boolean' &&
    Array.isArray(v.presses) &&
    v.presses.every((press: unknown) => {
      if (typeof press !== 'object' || press === null) return false
      const p = press as Record<string, unknown>
      return isObservation(p.before) && isObservation(p.after) && typeof p.elapsedMs === 'number'
    })
  )
}
