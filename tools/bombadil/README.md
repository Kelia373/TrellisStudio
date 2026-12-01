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
  - Mixes named mirror/DOM activations (`pressByName(role, name)`) with Bombadil's default coordinate clicks, typing, scrolling, and Escape presses.
  - Records `snapshotUi` on every state as the `uiState` extractor.
  - Excludes the Report a bug dialog's Submit button from every action (see Safety guards).
  - Properties: `loadingNeverStuck` (20 s), `chatRouteHasComposer` (only on `#/c/:chat` with no dialog open and no non-chat tab active), `escapeClosesDialog` (the dialog is gone in the first state after an Escape or within 2 s of it; skipped while something inside the dialog owns the Escape), plus Bombadil's `noConsoleErrors`, `noUncaughtExceptions`, and `noUnhandledPromiseRejections`.
- `seed.ts` — seeds a running `troupe-server` using `tools/parity/world.ts` from this checkout (four projects, git repo changes in `alpha`, scripted agent chat, `--zoom`, `--profile`).
- `run.ts` — single local entrypoint managing server startup, guards, seeding, Bombadil execution, trace export, and cleanup.
- `states.ts` — converts `trace.jsonl` into `states.jsonl`, skipping truncated lines cleanly.

## Safety guards

- **Port range**: `run.ts` and the `seed.ts` CLI share one validator (`ports.ts`) and refuse any port outside `8190–8199`, so neither can reach a live server on port `8080`.
- **No GitHub credentials**: `run.ts` always gives the server a fresh empty `GH_CONFIG_DIR` and blank `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN`. A caller-set `GH_CONFIG_DIR` is refused, never passed through. Before any server starts it runs an offline check and refuses when `hosts.yml` exists in that directory, when `gh` is not on `PATH`, when `gh auth token` exits 0, or when `gh auth token` does not finish within 5 s.
- **Clean server environment**: inherited `TROUPE_*` / `TERMUL_*` variables and `GH_HOST` are stripped; only the ones `run.ts` sets reach the server.
- **Own server only**: each run uses a random web token, and seeding fails as soon as the spawned server exits, so a run that lost a port race cannot seed another lane's server.
- **Report a bug Submit exclusion**: named presses never press `Submit report` / `Submitting…` (or any `Submit` inside the Report a bug dialog). On Rune every Bombadil default click is dropped while the Report a bug dialog is open, because the mirror bounds and the drawn canvas disagree at zoom other than 1.0; named presses still exercise the dialog. On React default clicks on Submit (by name or within 2 px of its box) are dropped. Enter is never sent inside the dialog.
- **PID-only cleanup**: `run.ts` stops only the `troupe-server` it spawned, by PID, and checks it has not already exited before signalling it. On `SIGINT`, `SIGTERM` or `SIGHUP` it stops Bombadil and then the server and removes the temporary state; a second signal SIGKILLs Bombadil and cleans up at once.

## Known violations

A violation is known only when it matches one of these entries exactly. Every other violation is unknown, and `run.ts` exits 2 when any unknown violation remains. Run summaries print counts for every kind:

```
react: 129 states, 6 violations (5 known, 1 unknown; escapeClosesDialog 1/2 known, noConsoleErrors 4/4 known), trace /tmp/.../trace.bin
```

Lane 2 passes when the unknown count is 0.

### `escapeClosesDialog` on the `Agent launcher` dialog

The property requires the dialog to be gone in the first state after the Escape or within 2 s of it (the first-state rule absorbs state-sampling delay on a loaded host). It applies only when a dialog is open and no inner overlay owns the Escape (an expanded combobox such as the command palette over Preferences, an open menu, a second dialog, or a shortcut recorder capturing keys, `data-recording="true"`). A violation is known when the dialog open right before the Escape is `Agent launcher`:

1. React: the Agent launcher (`src/renderer/components/workspace/PaneContent.tsx:651-668`) closes on Escape only when the key event starts inside the launcher. Opened from an outside button such as `New chat in gamma`, focus stays on that button and Escape does nothing (Q2 verdict, lane 2 state 96).
2. Rune: the Agent launcher ignores Escape (Q2 verdict, lane 4 states 44, 48 and 78).

### Known React web client console errors

During exploration of the seeded React web client, `noConsoleErrors` may report these known pre-existing errors (recorded in the 2026-11-30 trial report):

1. `Failed to load terminal layout: Key not found: terminals/<project>` — `loadPersistedTerminals` (`src/renderer/hooks/useTerminalAutoSave.ts`) checks for `FILE_NOT_FOUND`, whereas the web persistence API returns `KEY_NOT_FOUND` on the first open of a project with no saved terminal layout.
2. `Failed to fetch branches: Error: fatal: not a git repository (or any of the parent directories): .git` and `Failed to fetch stashes: Error: fatal: not a git repository (or any of the parent directories): .git` — `git-status-store.ts` logs console errors when switching to the seeded non-git projects (`beta`, `gamma`, `delta`).


A `noConsoleErrors` violation is known only when every captured console entry has a string message matching one of the two patterns above. Empty, mixed, or malformed (non-string) captures are unknown. The browser specification uses a `.bombadil.ts` suffix so the repository Bun runner does not discover it as a unit test.

## Unit fixtures

- `react-alpha-chat.dom` and `rune-alpha-chat.dom` are real captures of the seeded alpha chat route. The tests assert their literal `UiState` and pin the literal cross-client diff: 23 React-only and 5 Rune-only `{role, name}` pairs, three shared pairs with different counts, and different fingerprints (`78f6ae68787480dc` and `254e7257d00c1a80`). That diff is the audit signal; a change to normalization in `snapshot.ts` changes it.
- `react-normalization-minimal.dom` and `rune-normalization-minimal.dom` are hand-minimized, not captures. They only check that normalization lines both clients up.
- `react-lane2-escape.trace.jsonl` and `rune-lane4-escape.trace.jsonl` are trimmed rows of the Q2 verdict lane 2 and lane 4 traces, used to test `escapeClosesDialog` and known-violation classification.
