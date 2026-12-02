/**
 * The Escape probe: one exploration action that presses Escape on the open
 * dialog and waits for the outcome itself, so no other action can close or
 * replace the dialog in between. The outcome is written to page state and
 * read back by the `escapeProbe` extractor.
 *
 * Keep this module browser-safe (no Node/Bun-only imports): the Bombadil spec
 * bundles it into the page.
 */

import { type EscapeObservation, observeEscapeLayers } from './snapshot.ts'
import type { UiClient } from './ui-state.ts'

/** Each press must close the dialog, or peel an inner layer, within this time. */
export const ESCAPE_PRESS_LIMIT_MS = 2_000
/** Presses allowed when earlier presses each peel an inner layer of the same dialog. */
export const ESCAPE_MAX_PRESSES = 3
/** After a failure the probe keeps watching this long, only to record a late close. */
export const ESCAPE_LATE_WATCH_MS = 3_000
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
  if (!record || record.dialog === null || record.presses.length === 0) return 'skipped'
  for (let i = 0; i < record.presses.length && i < ESCAPE_MAX_PRESSES; i++) {
    const press = record.presses[i]!
    if (press.elapsedMs > ESCAPE_PRESS_LIMIT_MS) return 'failed'
    const outcome = pressOutcome(record, press.before, press.after)
    if (outcome === 'closed') return 'closed'
    if (outcome !== 'peeled') return 'failed'
  }
  return 'failed'
}

/** Documented Escape gaps (README "Known violations"); every other failure is unknown. */
export function isKnownEscapeGap(client: UiClient, record: EscapeProbeRecord | null): boolean {
  if (escapeProbeVerdict(record) !== 'failed' || !record) return false
  if (record.dialog !== 'Agent launcher') return false
  // React closes the launcher only on an Escape that starts inside it.
  return client === 'rune' || !record.focusInside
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

/** Press Escape on the topmost dialog and wait for it to close, peeling at most two inner layers. */
export async function runEscapeProbe(
  document: Document,
  window: Window,
  seq: number,
  lateWatchMs = ESCAPE_LATE_WATCH_MS
): Promise<EscapeProbeRecord> {
  const observe = () => observeEscapeLayers(document, window)
  const now = () => window.performance.now()
  const start = observe()
  const record: EscapeProbeRecord = {
    seq,
    dialog: start.dialog,
    count: start.count,
    focusInside: start.focusInside,
    focusRole: start.focusRole,
    presses: [],
    lateCloseMs: null
  }
  if (start.dialog === null) return record

  let before = start
  for (let press = 0; press < ESCAPE_MAX_PRESSES; press++) {
    const pressedAt = now()
    dispatchEscape(document, window)
    let after = observe()
    let outcome = pressOutcome(record, before, after)
    while (outcome === 'open' && now() - pressedAt < ESCAPE_PRESS_LIMIT_MS) {
      await sleep(window, POLL_MS)
      after = observe()
      outcome = pressOutcome(record, before, after)
    }
    record.presses.push({ before, after, elapsedMs: Math.round(now() - pressedAt) })
    if (outcome === 'closed') break
    if (outcome === 'peeled' && press + 1 < ESCAPE_MAX_PRESSES) {
      before = after
      continue
    }
    while (now() - pressedAt < ESCAPE_PRESS_LIMIT_MS + lateWatchMs) {
      await sleep(window, POLL_MS)
      if (pressOutcome(record, before, observe()) === 'closed') {
        record.lateCloseMs = Math.round(now() - pressedAt)
        break
      }
    }
    break
  }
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
    (v.focusRole === null || typeof v.focusRole === 'string')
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
    Array.isArray(v.presses) &&
    v.presses.every((press: unknown) => {
      if (typeof press !== 'object' || press === null) return false
      const p = press as Record<string, unknown>
      return isObservation(p.before) && isObservation(p.after) && typeof p.elapsedMs === 'number'
    })
  )
}
