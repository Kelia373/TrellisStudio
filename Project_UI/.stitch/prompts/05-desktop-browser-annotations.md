# Troupe Desktop Embedded Browser & UI Annotation

- **Screen ID:** `9942d16b37c34d55aa641a4eb738aea1`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/browser/`
- **Stitch Resource:** `projects/4612306044373692624/screens/9942d16b37c34d55aa641a4eb738aea1`

## Prompt

Troupe Desktop Workspace showing the Embedded Browser Tab with UI Annotation Mode and the Annotation Review Panel. Edge-to-edge full viewport desktop application with 0.5px graphite hairlines (#23252a) on Linear Void (#08090a) background.

1. Collapsed Left Rail (56px icon-only width): Brand mark at top, compact navigation and project icons, stacked utility icons at bottom.
2. Main Area — Embedded Browser & Annotation Workspace:
   - 44px Tab Bar: Expand-rail toggle at left, tabs for "Agent Chat", "localhost:5173 — Preview" (active raised #1d1e20 keycap browser tab with globe icon), and "+" button.
   - Browser Controls Bar: Back, Forward, Reload icon buttons, clean URL input bar showing "http://localhost:5173/settings", Annotate Mode toggle pill (active cobalt #0d74ce state), clear pins button, and Export Annotations action button.
   - Split Browser & Annotation Content:
     - Left Area (Embedded Webview Preview, 68% width): Clean rendered web application settings page preview displaying numbered circular annotation pins (1, 2, 3) anchored to specific UI elements, with a subtle cobalt bounding-box highlight around the selected target element (#2).
     - Right Area (Annotation Review Panel, 32% width): Header "Annotations (3)" with filter tabs (All / Open / Resolved) and a single primary "Export to Chat" cobalt button (#0d74ce). Scrollable list of 3 captured annotation cards: each card shows pin number (1, 2, 3), severity badge ("Bug", "Polish", "UX"), intent label ("Layout", "Contrast"), monospace CSS selector chip (e.g. "button.primary-submit"), concise reviewer note, and edit/delete icon actions.
3. Right Vertical Tool Strip (44px width): Explorer, Changes (badge 4), GitHub, Notes at top; New Terminal, New Browser (highlighted active keycap), Remote Access at bottom.

## Stitch AI Summary

I've generated the **Troupe Desktop Embedded Browser & UI Annotation** workspace (`Troupe Desktop Embedded Browser & UI Annotation`) using the **Troupe Workspace** design system:

- **Collapsed Left Rail (56px):** Icon-only navigation rail with brand mark, project/utility icons, and bottom-aligned settings/tools.
- **44px Tab Bar & Browser Controls:** Unified 44px top row with the active `localhost:5173 — Preview` keycap tab, navigation controls, `http://localhost:5173/settings` URL bar, active **Annotate Mode** toggle pill, Clear, and Export Annotations actions.
- **Split Browser & Annotation Content (68% / 32%):**
  - **Embedded Webview Preview:** Renders the target settings page with numbered annotation pins (`1`, `2`, `3`) and a cobalt bounding-box highlight around the selected element (`#2`).
  - **Annotation Review Panel:** Displays `Annotations (3)` with `All / Open / Resolved` filter tabs, a single primary **Export to Chat** CTA, and structured annotation cards with severity badges (`Bug`, `Polish`, `UX`), intent labels, monospace CSS selector chips, reviewer notes, and edit/delete actions.
- **Right Vertical Tool Strip (44px):** Includes Explorer, Changes (`4`), GitHub, Notes, and bottom-aligned Terminal, highlighted Browser, and Remote Access icons.

## Follow-up Suggestions from Stitch

- Show the expanded Left Rail state
- Add a new annotation pin for mobile viewport testing
- Create a resolved-state view for the Annotation Review Panel