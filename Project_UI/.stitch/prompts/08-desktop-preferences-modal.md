# Troupe Desktop Preferences Settings Modal

- **Screen ID:** `bec4be295ba7487cbcfb136d3345eec0`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/pages/AppPreferences.tsx, ProjectSettings.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/bec4be295ba7487cbcfb136d3345eec0`

## Prompt

Troupe Desktop Preferences Settings Modal centered over a dimmed 4-column Troupe desktop workspace backdrop.

1. Dimmed Background Workspace:
- Full-viewport 4-column Troupe desktop workspace in the background (left project rail, main split-pane area, right side panel, right 44px tool strip) covered by a subtle dark scrim (bg-black/60 backdrop-blur-[2px]).

2. Centered Settings Window Modal (920px × 640px, rounded-xl, Carbon Panel #0f1011 surface, 0.5px Graphite Hairline #23252a border, deep ambient shadow):
- Left Settings Navigation Sidebar (220px width, #0f1011 / #08090a subtle contrast, border-r border-outline-variant):
  - Top header "Preferences" (14px semibold) and compact search input ("Search settings…") with search icon.
  - Categorized dense 12px navigation list:
    - "Preferences" (active raised #1d1e20 keycap with 1px top rim highlight and #e5e5e6 text)
    - Terminal, Terminal Profiles, AI Agents, Providers, MCP Servers, Troupe MCP, Skills, Subagents, Browser, Computer Use, Keyboard Shortcuts, Experimental, About.
  - Bottom secondary action link: "Switch to Project settings (troupe)" in muted fog gray / electric sky hover.
- Right Settings Content Pane (flex-1, scrollable, flex-col):
  - Modal Header: Section title "Preferences" (14px/16px semibold) with close `X` icon button at top-right.
  - Appearance & Theme Group:
    - Color theme selector preview cards in a horizontal row: Troupe Dark (picked, cobalt #0d74ce border/ring + checkmark), Troupe Light, Catppuccin, Cursor, Dracula. Each card shows a mini dark/light/tinted UI preview swatch and label.
    - UI zoom percentage select (`100%`)
    - Translucent rail toggle switch
    - Reduced motion toggle switch
  - Workspace Behavior Group:
    - Restore terminal sessions on startup toggle switch (on, cobalt #0d74ce)
    - Confirm before closing running terminal toggle switch (on)
    - Default shell selector (`zsh (/bin/zsh)`)
    - Notifications for idle agent turns toggle switch (on)
  - AI Agents & Timeouts Section Preview:
    - Turn timeout input (`300s` in JetBrains Mono)
    - Idle window input (`60s` in JetBrains Mono)
  - Footer Bar (border-t border-outline-variant):
    - Secondary "Reset all settings" button on the left
    - Status text "All changes saved" with subtle check icon on the right.

## Stitch AI Summary

I have generated the **Troupe Desktop Preferences Settings Modal** (`Troupe Desktop Preferences Settings Modal`) using the Troupe Workspace design system.

### Key Design Highlights
- **Dimmed Workspace Backdrop:** A subtle dark scrim over the 4-column Troupe desktop workspace keeps spatial context while focusing attention on the modal.
- **Left Settings Navigation (220px):** Features the "Preferences" header, compact search input (`Search settings…`), the dense 12px categorized navigation list with **Preferences** highlighted as a raised `#1d1e20` keycap, and the bottom `Switch to Project settings (troupe)` action link.
- **Right Content Pane:**
  - **Appearance & Theme:** Interactive-style theme preview cards (**Troupe Dark** selected with cobalt ring, Troupe Light, Catppuccin, Cursor, Dracula), UI zoom (`100%`), Translucent rail, and Reduced motion toggles.
  - **Workspace Behavior:** Terminal session restoration, close confirmation, default shell (`zsh (/bin/zsh)`), and idle agent turn notifications.
  - **AI Agents & Timeouts:** Monospace inputs for Turn timeout (`300s`) and Idle window (`60s`).
  - **Footer Bar:** Secondary `Reset all settings` button on the left and `All changes saved` status indicator on the right.

## Follow-up Suggestions from Stitch

- Show the AI Agents settings tab
- Show the Keyboard Shortcuts settings tab
- Switch to Project settings (troupe) view