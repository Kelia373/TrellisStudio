# Troupe Desktop Global Command Palette (Cmd+K)

- **Screen ID:** `c0ed95df786a4c398bf4f14c50e0e887`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/CommandPalette.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/c0ed95df786a4c398bf4f14c50e0e887`

## Prompt

Troupe Desktop Global Command Palette (Cmd+K) Modal floating over the desktop workspace.

1. Dimmed Background Workspace: Troupe 4-column desktop shell (Left Project Rail, Main Split-Pane Area with code/chat, Right Side Panel, Right Vertical Tool Strip) behind a subtle dark scrim (bg-black/60 backdrop-blur-[1px]).
2. Centered Floating Command Palette (580px width, positioned upper-center, Obsidian #161718 surface with 0.5px brightened outline #23252a / #565961 and soft ambient drop shadow, rounded-lg):
   - Command Search Input Header: Search icon on the left, focused text input showing query "shell" with a blinking cobalt/white caret, and an `Esc` keycap badge on the right. Separated by a crisp 0.5px bottom border.
   - Grouped Results List:
     - Group 1 — Chats: Header label "Chats" (12px label-dense, muted Fog Gray). Two matching chat rows in `troupe`:
       1) "Refactor ShellFrame top row" — picked/highlighted row with 10% neutral fill and NO checkmark, subtle `troupe` context badge, and relative timestamp `2m ago` on the right.
       2) "Audit shell tool-strip focus" — `troupe` context, relative timestamp `Yesterday` on the right.
     - Group 2 — Projects: Header label "Projects". Matching project row: `troupe` with a small colored project dot and path `~/projects/troupe` in monospace.
     - Group 3 — Actions: Header label "Actions". Compact command rows with crisp icons on the left and right-aligned keyboard shortcut keycaps (JetBrains Mono, recessed #1d1e20 keycap):
       - "New terminal tab" (`Cmd+T`)
       - "Toggle right side panel" (`Cmd+B`)
       - "Open Git Changes" (`Cmd+Shift+G`)
       - "Open Color themes" (`Cmd+K T`)
       - "Open Preferences" (`Cmd+,`)
   - Compact Footer Hints: Subtle bottom bar separated by a 0.5px top border showing keyboard navigation hints (`↑↓ Navigate`, `↵ Open`, `Esc Close`) with crisp keycap badges.

## Stitch AI Summary

I've created the **Troupe Desktop Global Command Palette (Cmd+K)** modal (`Troupe Desktop Global Command Palette (Cmd+K)`) using the Troupe Workspace design system.

### Key Design Details
- **Dimmed 4-Column Backdrop**: Renders the Troupe desktop workspace behind a subtle dark scrim so the floating palette commands focus without losing spatial context.
- **Upper-Center Floating Modal (580px)**: Built on the Obsidian (`#161718`) surface with a crisp hairline border, featuring the focused `"shell"` search input, blinking caret, and `Esc` keycap badge.
- **Grouped Results**:
  - **Chats**: Highlights `"Refactor ShellFrame top row"` with a 10% neutral fill (no checkmark) and `2m ago` timestamp, alongside `"Audit shell tool-strip focus"` (`Yesterday`).
  - **Projects**: Displays the `troupe` project row with its status dot and `~/projects/troupe` path.
  - **Actions**: Lists the five requested commands with icons and right-aligned monospace shortcut keycaps (`Cmd+T`, `Cmd+B`, `Cmd+Shift+G`, `Cmd+K T`, `Cmd+,`).
- **Footer Hints**: Includes a compact bottom bar for `↑↓ Navigate`, `↵ Open`, and `Esc Close`.

## Follow-up Suggestions from Stitch

- Show an empty/initial state before typing "shell"
- Add a "Files" result group above Actions
- Make the selected row use a cobalt accent border