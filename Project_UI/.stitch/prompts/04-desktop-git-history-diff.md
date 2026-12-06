# Troupe Desktop Git History & Diff Inspector

- **Screen ID:** `1c8b5198f3f34163adc64a5b90a84958`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/git/GitHistoryPanel.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/1c8b5198f3f34163adc64a5b90a84958`

## Prompt

Troupe Desktop Workspace showing the Git History Tab with a Commit Lane Graph and Selected Commit Diff Inspector. Edge-to-edge full viewport desktop application on Linear Void (#08090a) with 0.5px Graphite Hairlines (#23252a).

1. Left Project Rail (248px width, bg-surface-container-low #0f1011, right border #23252a):
- 44px header with Troupe brand mark and collapse icon.
- Top nav rows: New chat, Search (⌘K), Canvas, Automations.
- Projects section: 'troupe' expanded with 'feat/shell-v2' badge and recent chat rows, plus collapsed 'api-gateway' and 'docs-site'.
- SSH Hosts section: 'prod-eu-1' with green Connected indicator.
- 4-icon footer bar at the bottom.

2. Main Area — Git History View (flex-1):
- 44px Tab Bar: Tabs including 'Agent Chat', 'Git Changes', and 'Git History' (active raised keycap tab #1d1e20 with crisp 1px top rim highlight), plus '+' button.
- Git History Toolbar: Compact bar with commit search/filter input ('Filter commits by message, author, or hash…'), branch scope selector ('All branches'), and Refresh icon button.
- Two-Column Git History Split:
  - Left Column (48% width, right border #23252a): Dense commit list rows displaying a clean multi-column SVG commit lane graph (parallel branch lines in cobalt #0d74ce, cyan #38bdf8, violet #a855f7, and green #22c55e, merge curves, and commit nodes) on the left of each row, followed by commit subject, inline compact Git ref chips ('HEAD -> feat/shell-v2', 'origin/dev', 'v0.6.0'), author name, relative timestamp, and monospace 7-char short SHA hash. The commit row 'feat(shell): unify 44px top row across rail and tab bar' is selected with a raised #1d1e20 highlight.
  - Right Column (52% width): Commit Detail & Unified Diff Inspector. Header with full commit title ('feat(shell): unify 44px top row across rail and tab bar'), full 40-char SHA hash with copy button, author, timestamp, and summary stats ('4 files changed, +118 -42'). Collapsible changed files list (e.g. ShellFrame.tsx, WorkspaceTabBar.tsx, RailHeader.tsx, ToolStrip.tsx) above a monospace (JetBrains Mono) unified code diff view showing file header, hunk headers ('@@ -82,14 +82,19 @@'), added lines ('+' with subtle green tint), and deleted lines ('-' with subtle crimson tint) with dual line numbers.

3. Right Side Panel: Collapsed.
4. Right Vertical Tool Strip (44px width, left border #23252a): Explorer, Changes (with cobalt badge '4'), GitHub, Notes at top; New Terminal, New Browser, Remote Access at bottom.

## Stitch AI Summary

I have generated the **Troupe Desktop Git History & Diff Inspector** screen (`Troupe Desktop Git History & Diff Inspector`) using the **Troupe Workspace** design system.

### Key Design Highlights
- **Edge-to-Edge Desktop Shell**: Built on Linear Void (`#08090a`) with 0.5px Graphite Hairlines (`#23252a`), featuring the expanded 248px Left Project Rail, collapsed Right Side Panel, and 44px Right Vertical Tool Strip with the `4` Changes badge.
- **44px Tab Bar & Git History Toolbar**: "Git History" is highlighted as a raised keycap tab (`#1d1e20`), paired with a compact toolbar containing the commit filter input, "All branches" selector, and refresh action.
- **Two-Column Git History Split**:
  - **Left Column (48%)**: Dense commit rows with a multi-column SVG commit lane graph, inline Git ref chips (`HEAD -> feat/shell-v2`, `origin/dev`, `v0.6.0`), author, relative timestamp, and 7-char monospace SHA.
  - **Right Column (52%)**: Full commit header with copyable SHA, summary stats (`4 files changed, +118 -42`), collapsible changed files list, and a monospace unified diff view with dual line numbers and hunk headers.

## Follow-up Suggestions from Stitch

- Expand the Right Side Panel to show Git Changes alongside Git History
- Add a commit context menu popover on the selected commit row
- Create a mobile-responsive version of the Git History view