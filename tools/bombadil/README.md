# Bombadil exploration harness

Local property-based UI exploration harness for Troupe using `@antithesishq/bombadil` 0.8.0 against a seeded `troupe-server`. It drives either the React web client (`/`) or the Rune web client (`/rune/`) and records normalized `UiState` snapshots on every step.

## Quick start

```sh
# Explore the React web client for 3 minutes on port 8196
bun tools/bombadil/run.ts --client react --minutes 3 --port 8196 --out /tmp/bombadil-react

# Explore the Rune web client for 3 minutes on port 8196 (requires a built troupe-web bundle)
bun tools/bombadil/run.ts --client rune --minutes 3 --port 8196 \
  --rune-web-dir /path/to/troupe-web --out /tmp/bombadil-rune

# Explore Rune at 110% interface zoom
bun tools/bombadil/run.ts --client rune --minutes 5 --port 8196 --zoom 1.1 \
  --rune-web-dir /path/to/troupe-web --out /tmp/bombadil-rune-110

# Convert a trace.jsonl dump into normalized states.jsonl
bun tools/bombadil/states.ts /tmp/bombadil-rune/trace.jsonl /tmp/bombadil-rune/states.jsonl

# Run the Bombadil harness unit tests
bun run test tools/bombadil
```

Package scripts:

- `bun run bombadil:run -- --client react --minutes 3 --port 8196`
- `bun run bombadil:states -- /tmp/bombadil-rune/trace.jsonl`

Use `--first-action "button:Report a bug"` with `run.ts` to force the first exploration action after boot.

Each run uses a random web token. To replay a recorded binary trace against the same client and a server seeded with a known token (`run.ts --token <tok>` or `seed.ts --token <tok>`):

```sh
bunx bombadil browser test --reproduce /tmp/bombadil-rune/trace.bin \
  "http://127.0.0.1:8196/rune/#token=<tok>" \
  tools/bombadil/troupe.bombadil.ts --headless --no-sandbox
```

## Outputs

Each `run.ts` invocation writes four files into `--out`:

- `trace.bin` — raw Bombadil binary trace with embedded screenshots.
- `trace.jsonl` — JSON-lines dump from `bombadil trace --json trace.bin`.
- `states.jsonl` — one normalized `UiState` record per line with `index`, `timestamp`, `fingerprint`, `action`, and `violations`.
- `server.log` — `troupe-server` stdout/stderr captured for the run.

## Architecture

- `ui-state.ts` — `UiState` contract (`client`, `route`, `dialog`, `controls`, `focus`) and deterministic `fingerprint(state)` shared with downstream graph diffing (Q4) and differential replay (Q5).
- `snapshot.ts` — the single boundary parser for both clients (`[data-rune-a11y]` mirror for Rune, accessible DOM for React) and the only place where accessible names, routes, and control states are normalized (for example stripping React's `(active)` suffix into `state.selected = true`).
- `troupe.bombadil.ts` — Bombadil specification:
  - Seeds `termul.deviceId` and `termul.webAuthToken` directly on `/` (React) or `/rune/` (Rune) before exploration.
  - Mixes named mirror/DOM activations (`pressByName(role, name)`) with Bombadil's default coordinate clicks, typing, scrolling, and the Escape probe. When keyboard focus is in an embedded frame (the FigCraft canvas iframe), `pressByName` moves it the way a pointer press would: to Rune's canvas, or to the pressed React control.
  - Records `snapshotUi` on every state as the `uiState` extractor.
  - Excludes the Report a bug dialog's Submit button from every action (see Safety guards).
  - Properties: `loadingNeverStuck` (20 s), `chatRouteHasComposer` (only on `#/c/:chat` with no dialog or popup menu open and no non-chat tab active; a modal Radix menu marks the rest of the page `aria-hidden`), `escapeClosesDialog` (a dialog is gone within 2 s of an Escape key, measured by the Escape probe below), plus Bombadil's `noConsoleErrors`, `noUncaughtExceptions`, and `noUnhandledPromiseRejections`.
- `escape-probe.ts` — the Escape probe action, its pure decision function (`escapeProbeVerdict`) and the known-gap classifier (`isKnownEscapeGap`).
- `seed.ts` — seeds a running `troupe-server` using `tools/parity/world.ts` from this checkout (four projects, git repo changes in `alpha`, scripted agent chat, `--zoom`, `--profile`).
- `run.ts` — single local entrypoint managing server startup, guards, seeding, Bombadil execution, trace export, and cleanup.
- `states.ts` — converts `trace.jsonl` into `states.jsonl`, skipping truncated lines cleanly.

## The Escape probe

With a dialog open, every Escape goes through one custom action, `escapeProbe`. It records the topmost dialog, the dialog count and where keyboard focus is, presses Escape on the focused element, and waits inside the action until the dialog is gone or 2 s pass. Bombadil's own Escape key presses are dropped while a dialog is open, so no other action can close or replace the dialog in between. The outcome goes to `window.__bombadilEscapeProbe` and the `escapeProbe` extractor reads it; `states.jsonl` carries it as `escapeProbe` on the state the probe produced.

- A press closed the dialog when the dialog on top is a different one or the dialog count dropped. It failed when the same dialog is on top and the count did not drop.
- A press may first peel an inner layer of that dialog: an expanded control, a menu or listbox, a recording shortcut recorder, a text field with a query, a `Back to …` sub-view (agent setup), Rune's hidden text field when its caret is inside the dialog's rows and no control outside the dialog has its name, a focused expanded combobox or menu over the dialog, or a Rune popup menu. Layers come only from the topmost dialog or keyboard focus, never from background controls. After a peel the probe presses again, at most three presses, each within 2 s.
- Bombadil 0.8.0 takes the next state 5 s after a custom action starts, even while it still runs (measured with a custom action that sleeps 8 s). The probe therefore ends within a 4 s budget, publishes its record after each press, and a state taken while it still ran counts as a failure. After a failure it keeps watching within that budget only to record `lateCloseMs`.

## Safety guards

- **Port range**: `run.ts` and the `seed.ts` CLI share one validator (`ports.ts`) and refuse any port outside `8190–8199`, so neither can reach a live server on port `8080`.
- **No GitHub credentials**: `run.ts` always gives the server a fresh empty `GH_CONFIG_DIR` and blank `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN`. A caller-set `GH_CONFIG_DIR` is refused, never passed through. Before any server starts it runs an offline check and refuses when `hosts.yml` exists in that directory, when `gh auth token` exits 0, or when `gh auth token` does not finish within 5 s. When `gh` is not on the `PATH` the server gets, the server cannot file issues (it files bug reports only through `gh`), so `run.ts` proceeds and logs `gh not on PATH: server cannot file issues`.
- **Clean server environment**: inherited `TROUPE_*` / `TERMUL_*` variables and `GH_HOST` are stripped; only the ones `run.ts` sets reach the server. The server runs from its temporary state dir, so agents it spawns never write into the checkout, and it gets the caller's `SHELL` or `/bin/bash`: with no `SHELL` (a bare container) it cannot spawn the scripted agent.
- **Own server only**: each run uses a random web token, and seeding fails as soon as the spawned server exits, so a run that lost a port race cannot seed another lane's server.
- **Report a bug Submit exclusion**: named presses never press `Submit report` / `Submitting…` (or any `Submit` inside the Report a bug dialog). On Rune every Bombadil default click is dropped while the Report a bug dialog is open, because the mirror bounds and the drawn canvas disagree at zoom other than 1.0; named presses still exercise the dialog. On React default clicks on Submit (by name or within 2 px of its box) are dropped. Enter is never sent inside the dialog.
- **PID-only cleanup**: `run.ts` stops only the `troupe-server` it spawned, by PID, and checks it has not already exited before signalling it. On `SIGINT`, `SIGTERM` or `SIGHUP` it stops Bombadil and then the server and removes the temporary state; a second signal SIGKILLs Bombadil and cleans up at once.

## Known violations

A violation is known only when it matches one of these entries exactly. Every other violation is unknown, and `run.ts` exits 2 when any unknown violation remains. When Bombadil reports a violation (its exit 2), `run.ts` exits 0 only if the trace was read in full, violations were parsed, and every one is known; a failed trace dump, a trace line that is not JSON, or a violation on a row without a `UiState` keeps exit 2. Run summaries print counts for every kind:

```
react: 129 states, 6 violations (5 known, 1 unknown; escapeClosesDialog 1/2 known, noConsoleErrors 4/4 known), trace /tmp/.../trace.bin
```

Lane 2 passes when the unknown count is 0.

### `escapeClosesDialog`

An Escape failure is known only when the probe record and the state match one of these. Receipts are under `~/.claude/orchestrate/troupe-rune/receipts/q2-fix3/`.

1. React `Agent launcher` with keyboard focus outside it. The launcher (`src/renderer/components/workspace/PaneContent.tsx:651-668`) closes on Escape only when the key event starts inside it; opened from an outside button such as `New chat in gamma`, focus stays on that button (lane 2 state 93; r1-react probes 34 and 197, `focusInside: false`). With focus inside, the launcher closes (r1-react probe 222) and a failure there is unknown.
2. Rune `Agent launcher`, by dialog name. It ignores Escape while focus is in its Message field (lane 4 states 43, 46, 77; r3-rune probe 180, `focusTag: textarea`); with focus on the Rune canvas it closes (r4-rune probes 61, 70, 116).
3. `Report a bug` while a draft or a submission is in flight (a `Drafting…` or `Submitting…` button on screen right before or after the probe). The dialog refuses to close while busy (`src/renderer/components/bug-report/ReportBugDialog.tsx:89,331`), which is intended (r3-react probes 435 and 441; r4-react probe 464, where drafting ended during the probe).
4. React `Shortcut Menu` while focus is on a shortcut recorder that is not recording. The menu's Escape handler returns whenever focus is inside any recorder (`src/renderer/components/TitleBarShortcutsPopover.tsx:102-110`), and cancelling a recording with Escape leaves focus there, so the next Escape does nothing (r3-react probes 119, 163, 216 second press, and 120).
5. Rune `Preferences` while keyboard focus is in a Rune text field (`focusTag: textarea`): the composer behind it, which keeps focus when Preferences opens, or Preferences' own search field. The first Escape only blurs the field and the second closes Preferences (`superseded/f48b7fc10-final-rune` probe 166, focus in `Search settings...`). React's settings window takes focus when it opens and closes on the first Escape (triage `rune-prefs-composer` and `react-prefs-composer`; Q2 round-2 lane 5 states 68-71).
6. Rune `Preferences` on the Keyboard shortcuts page (a `Reset all shortcuts` button on screen right before or after the probe). Pressing a shortcut row starts recording (`Press keys…` on screen) and the first Escape cancels it, as in React, but Rune's mirror keeps the row unchanged, so the probe cannot see the recorder layer (triage `rune-prefs-recorder`; final-rune probes 106 and 109).
7. Rune, any dialog, while DOM focus is on the page body or in the FigCraft canvas iframe. Rune takes keys only on its canvas and hidden text fields. With focus on body it ignores Escape where React closes (triage `rune-selector-body-focus`; final-react probes with `focusTag: body` close). With the canvas tab open, the FigCraft iframe stays over the Agent launcher and the Agent and model selector instead of moving offscreen (`apps/rune/crates/app/src/canvas_web.rs:1-8` says it should), hides them and keeps focus, so Escape goes into the iframe (triage `rune-canvas-iframe`, screenshot `3-selector.png`).

### Known React web client console errors

During exploration of the seeded React web client, `noConsoleErrors` may report these known pre-existing errors (recorded in the 2026-11-30 trial report):

1. `Failed to load terminal layout: Key not found: terminals/<project>` — `loadPersistedTerminals` (`src/renderer/hooks/useTerminalAutoSave.ts`) checks for `FILE_NOT_FOUND`, whereas the web persistence API returns `KEY_NOT_FOUND` on the first open of a project with no saved terminal layout.
2. `Failed to fetch branches: Error: fatal: not a git repository (or any of the parent directories): .git` and `Failed to fetch stashes: Error: fatal: not a git repository (or any of the parent directories): .git` — `git-status-store.ts` logs console errors when switching to the seeded non-git projects (`beta`, `gamma`, `delta`).


A `noConsoleErrors` violation is known only when every captured console entry has a string message matching one of the two patterns above. Empty, mixed, or malformed (non-string) captures are unknown. The browser specification uses a `.bombadil.ts` suffix so the repository Bun runner does not discover it as a unit test.

## Unit fixtures

- `react-alpha-chat.dom` and `rune-alpha-chat.dom` are real captures of the seeded alpha chat route. The tests assert their literal `UiState` and pin the literal cross-client diff: 23 React-only and 5 Rune-only `{role, name}` pairs, three shared pairs with different counts, and different fingerprints (`78f6ae68787480dc` and `254e7257d00c1a80`). That diff is the audit signal; a change to normalization in `snapshot.ts` changes it.
- `react-normalization-minimal.dom` and `rune-normalization-minimal.dom` are hand-minimized, not captures. They only check that normalization lines both clients up.
- `react-lane2-escape.trace.jsonl`, `rune-lane4-escape.trace.jsonl` and `react5-masked-escape.trace.jsonl` are trimmed rows of the Q2 verdict lane 2 and lane 4 traces and of the round-2 React run (states 209-212, where an unrelated press hid a still-open Agent launcher from the old formula). The tests check that the literal probe cases for `escapeProbeVerdict` start from these states.
