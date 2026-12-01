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

To replay a recorded binary trace against the same client and seeded server:

```sh
bunx bombadil browser test --reproduce /tmp/bombadil-rune/trace.bin \
  "http://127.0.0.1:8196/rune/#token=troupe-parity-matrix" \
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
  - Excludes the Report a bug dialog's Submit button from both `pressByName` and coordinate clicks.
  - Properties: `loadingNeverStuck` (20 s), `chatRouteHasComposer` (only on `#/c/:chat` with no dialog open and no non-chat tab active), `escapeClosesDialog` (2 s), plus Bombadil's `noConsoleErrors`, `noUncaughtExceptions`, and `noUnhandledPromiseRejections`.
- `seed.ts` — seeds a running `troupe-server` using `tools/parity/world.ts` from this checkout (four projects, git repo changes in `alpha`, scripted agent chat, `--zoom`, `--profile`).
- `run.ts` — single local entrypoint managing server startup, guards, seeding, Bombadil execution, trace export, and cleanup.
- `states.ts` — converts `trace.jsonl` into `states.jsonl`, skipping truncated lines cleanly.

## Safety guards

- **Port range**: `run.ts` refuses any port outside `8190–8199` so it can never collide with a live server on port `8080`.
- **No GitHub credentials**: `run.ts` isolates `GH_CONFIG_DIR` to an empty temporary directory with `GH_TOKEN=""` and refuses to start if `gh auth status` succeeds under the active environment (including when a caller passes a real `GH_CONFIG_DIR`).
- **Report a bug Submit exclusion**: `troupe.bombadil.ts` refuses both named presses and coordinate clicks on `Submit report` / `Submitting…` (and any `Submit` control inside the Report a bug dialog).
- **PID-only cleanup**: `run.ts` stops only the `troupe-server` PID it spawned and removes its temporary state directory on normal exit or `SIGINT`/`SIGTERM`.

## Known React web client console errors

During exploration of the seeded React web client, `noConsoleErrors` may report these known pre-existing errors (recorded in the 2026-11-30 trial report):

1. `Failed to load terminal layout: Key not found: terminals/<project>` — `loadPersistedTerminals` (`src/renderer/hooks/useTerminalAutoSave.ts`) checks for `FILE_NOT_FOUND`, whereas the web persistence API returns `KEY_NOT_FOUND` on the first open of a project with no saved terminal layout.
2. `Failed to fetch branches: Error: fatal: not a git repository (or any of the parent directories): .git` and `Failed to fetch stashes: Error: fatal: not a git repository (or any of the parent directories): .git` — `git-status-store.ts` logs console errors when switching to the seeded non-git projects (`beta`, `gamma`, `delta`).


Run summaries include the subset of violations whose captured console messages all match the known patterns above: `react: N states, K violations (J known console errors)`. Lane 2 passes only when `K - J = 0`. Empty or mixed known/unknown console snapshots remain unclassified. The browser specification uses a `.bombadil.ts` suffix so the repository Bun runner does not discover it as a unit test.
