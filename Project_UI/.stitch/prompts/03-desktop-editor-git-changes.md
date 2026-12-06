# Troupe Desktop Code Editor & Git Changes

- **Screen ID:** `d9932d575b654545b5e6abf467ce89da`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/editor/, find/FindWidget.tsx, git/GitPanel.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/d9932d575b654545b5e6abf467ce89da`

## Prompt

Troupe Desktop Workspace showing the Code & Markdown Editor alongside the Right Git Changes Side Panel, with the Left Rail collapsed to icon-only mode.

PLATFORM: Desktop Application, desktop-first, edge-to-edge full viewport (100vh x 100vw, overflow-hidden) with 0.5px hairlines (#23252a) on Linear Void (#08090a) background.

PAGE STRUCTURE:
1. Collapsed Left Rail (56px icon-only width, border-r border-outline-variant):
   - 44px Header: Centered geometric brand mark.
   - Icon Navigation: Centered icon buttons for New chat, Search, Canvas, Automations, followed by a divider, project monogram/icon tiles (T, A, D), and SSH host icon, and at the bottom a vertical stack of four footer icon buttons (Shortcuts, Color themes, Bug report, Settings).
2. Main Area — Editor Surface (flex-1 min-w-0 flex flex-col border-r border-outline-variant):
   - 44px Tab Bar: Expand-rail toggle button at far left, editor tabs for `ShellFrame.tsx` (active raised keycap #1d1e20 with unsaved dot), `DESIGN.md`, and `WorkspaceLayout.tsx`, plus `+` new tab button.
   - Editor Sub-Toolbar: Compact row showing file path breadcrumb `src / renderer / components / shell / ShellFrame.tsx`, Code vs Markdown preview segmented toggle, Table of Contents toggle button, and language/cursor position metadata (`TypeScript · Ln 84, Col 22`).
   - Code Editor Area with Floating Find Widget: Monospace code editor (JetBrains Mono 12px) with line number gutter, clean syntax-highlighted React TypeScript component code, and a floating VS Code-style `FindWidget` anchored top-right containing a search input ("TopRowProvider"), Match Case (`Aa`) / Whole Word (`ab`) / Regex (`.*`) toggle buttons, match counter "2 of 6", previous/next arrows, replace toggle chevron, and close button. Highlight matches of `TopRowProvider` in the code.
3. Right Side Panel (320px width — Git Changes View, border-r border-outline-variant):
   - 44px Panel Header: Title "Changes" with branch selector pill (`feat/shell-v2`), refresh button, and open-full-diff icon.
   - Commit Composer: Compact commit message textarea at top with summary counter, Amend checkbox, and a single solid primary "Commit" button (#0d74ce).
   - Staged Changes Group (count `2`): File rows (`ShellFrame.tsx`, `RailHeader.tsx`) with modified `M` badge, diff stat (`+48 -12`), and unstage `-` row action.
   - Unstaged Changes Group (count `4`): File rows (`ToolStrip.tsx`, `WorkspaceTabBar.tsx`, `new-panel.tsx` marked `A` in green, `legacy.ts` marked `D` in red) with diff stats and stage `+` / discard row actions.
   - Stashes Section: Compact collapsible footer section "Stashes (1)".
4. Right Vertical Tool Strip (44px width): Explorer, Changes (active raised keycap #1d1e20 with cobalt count badge `6`), GitHub, Notes at top; New Terminal, New Browser, Remote Access at bottom.

## Stitch AI Summary

I have designed the **Troupe Desktop Code Editor & Git Changes** workspace (`Troupe Desktop Code Editor & Git Changes`) using the **Troupe Workspace** design system:

- **Collapsed Left Rail (56px):** Icon-only navigation with the centered Troupe brand mark in the 44px header, core workspace icons (New chat, Search, Canvas, Automations), project monogram tiles (`T`, `A`, `D`), SSH host icon, and the four-icon utility footer.
- **Main Editor Surface:** Unified 44px tab bar with the expand-rail toggle, active `ShellFrame.tsx` raised keycap tab with unsaved indicator, `DESIGN.md`, and `WorkspaceLayout.tsx`. Below it sits the compact sub-toolbar (`src / renderer / components / shell / ShellFrame.tsx`, Code/Preview segmented toggle, TOC button, and `TypeScript · Ln 84, Col 22`) above the syntax-highlighted monospace editor with the floating `FindWidget` (`TopRowProvider`, `2 of 6`, match toggles, and navigation).
- **Right Git Changes Panel (320px) & Tool Strip (44px):** 44px `Changes` header with `feat/shell-v2` branch pill, commit composer with `Amend` checkbox and single primary `Commit` CTA, `Staged Changes (2)` and `Unstaged Changes (4)` groups with `M`/`A`/`D` status badges and diff stats, `Stashes (1)` footer, and the 44px vertical tool strip with `Changes` active (`6` badge).

## Follow-up Suggestions from Stitch

- Show the Markdown Preview mode for DESIGN.md
- Add an inline git diff view in the editor
- Expand the Left Rail back to 248px