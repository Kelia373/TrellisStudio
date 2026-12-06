# Troupe Desktop Main Workspace

- **Screen ID:** `283cf734d4d84d23a775271ab9120392`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/shell/, chat/, file-explorer/`
- **Stitch Resource:** `projects/4612306044373692624/screens/283cf734d4d84d23a775271ab9120392`

## Prompt

Troupe Desktop Main Workspace showing an active Agent Chat session alongside the File Explorer side panel.

PLATFORM: Desktop Application (macOS/Windows/Linux), desktop-first, edge-to-edge full viewport with 0.5px column hairlines (#23252a) and a unified 44px top row across all columns on a deep Linear Void (#08090a) background.

1. Left Project Rail (248px width):
- Rail Header (44px): Minimal geometric brand mark on the left and a sidebar collapse icon button on the right.
- Top Nav Rows: Compact 12px rows for New chat, Search (with Cmd+K shortcut keycap), Canvas, and Automations.
- Projects Section: Header "Projects" with a + button. Expandable project rows (troupe, api-gateway, docs-site) with subtle project indicator dots. Under the active project troupe, show a worktree chip (feat/shell-v2) and nested chat session rows ("Refactor ShellFrame top row" active as a raised keycap row #1d1e20, "Fix xterm WebGL resize", "Audit parity matrix") with live status indicators and relative timestamps.
- SSH Section: Compact collapsible SSH Hosts section showing one connected host (prod-eu-1) with connection status word.
- Rail Footer: Single horizontal row of four compact 32px icon buttons at bottom-left: Settings, Report a bug, Color themes, and Keyboard shortcuts.

2. Main Pane Area (Flexible Center Column):
- Unified 44px Workspace Tab Bar: Tabs for "Refactor ShellFrame top row" (active raised keycap tab with live agent pulse dot), "zsh" terminal tab, "ShellFrame.tsx" editor tab, and a + new tab button at the end.
- Agent Chat Thread: Scrollable conversation container with:
  - A concise user prompt message
  - A collapsible "Thinking" reasoning accordion
  - An interactive Tool Call card ("Edited src/renderer/components/shell/ShellFrame.tsx" with +24 -8 diff stat and collapsible code preview)
  - An agent markdown response containing a structured explanation and a formatted TypeScript code block with copy button.
- Floating Chat Input Bar (Composer): Bottom composer card (#0f1011) with message textarea, staged file attachment chip (ShellFrame.tsx), bottom toolbar containing attachment icon, @ mention trigger, agent mode chip ("Code"), model & effort selector pill ("Claude Sonnet · Medium"), and a single solid primary Send button (#0d74ce) on the right.

3. Right Side Panel (296px width — Explorer View):
- 44px Panel Header: Title "Explorer" with collapse-all, new file, new folder, and refresh icon buttons.
- Filter Input: Compact file filter search input.
- Project File Tree: Indented recursive file tree (src/renderer/components/shell/, ShellFrame.tsx, ShellRail.tsx, RailFooter.tsx, src/renderer/layouts/WorkspaceLayout.tsx, DESIGN.md, package.json) with file-type icons and subtle row hover state.

4. Right Vertical Tool Strip (44px width):
- Top Tool Group: Four 32px icon buttons stacked vertically: Explorer (active raised keycap), Changes (with numeric count badge 4), GitHub, and Notes (with neutral count badge 2).
- Bottom Tool Group: New Terminal button, New Browser tab button, and Remote Access status button.

## Stitch AI Summary

I've generated the **Troupe Desktop Main Workspace** screen (`Troupe Desktop Main Workspace`) using your Troupe Workspace design system.

### Key Design Details
- **Edge-to-Edge 4-Column Shell:** Built on the `#08090a` Linear Void canvas with `0.5px` `#23252a` column hairlines and a unified `44px` top row across the Project Rail, Workspace Tab Bar, and Explorer header.
- **Left Project Rail (248px):** Includes the minimal brand mark and collapse toggle, compact `12px` navigation rows (`New chat`, `Search` with `Cmd+K` keycap, `Canvas`, `Automations`), expandable Projects (`troupe` with `feat/shell-v2` worktree chip and nested chat sessions), collapsible `SSH Hosts` (`prod-eu-1` connected), and the 4-icon footer.
- **Center Main Pane:** Features the `44px` tab bar (`Refactor ShellFrame top row` active keycap with live pulse dot, `zsh`, `ShellFrame.tsx`, `+`), the scrollable Agent Chat thread (user prompt, collapsible `Thinking` accordion, `Edited src/renderer/components/shell/ShellFrame.tsx` tool call card with `+24 -8` diff stat, and TypeScript code block with copy button), and the floating `#0f1011` Composer with staged `ShellFrame.tsx` chip, `Code` mode, `Claude Sonnet · Medium` selector, and `#0d74ce` Send button.
- **Right Side Panel (296px) & Tool Strip (44px):** Displays the `Explorer` header with action icons, filter input, and indented file tree (`ShellFrame.tsx`, `ShellRail.tsx`, `RailFooter.tsx`, `WorkspaceLayout.tsx`, `DESIGN.md`, `package.json`), paired with the `44px` vertical tool strip (`Explorer` active, `Changes` badge `4`, `GitHub`, `Notes` badge `2`, plus bottom terminal/browser/remote actions).

## Follow-up Suggestions from Stitch

- Show the Changes diff view in the right panel
- Generate the zsh Terminal tab view
- Create the mobile web shell version