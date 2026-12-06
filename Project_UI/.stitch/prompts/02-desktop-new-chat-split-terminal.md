# Troupe Desktop Split-Pane Workspace

- **Screen ID:** `5cce6775e15a480badff1da8a503aba5`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/chat/ChatStartContextRow.tsx, terminal/`
- **Stitch Resource:** `projects/4612306044373692624/screens/5cce6775e15a480badff1da8a503aba5`

## Prompt

Troupe Desktop Split-Pane Workspace, edge-to-edge full viewport (100vh x 100vw) dark-first developer workspace (#08090a) separated by crisp 0.5px hairlines (#23252a).

4-column layout:
1. Left Project Rail (248px width, #08090a):
   - 44px header with Troupe brand mark and sidebar collapse icon.
   - Top navigation rows: "New chat", "Search" (with ⌘K keycap), "Canvas", "Automations".
   - Projects section: "troupe" project expanded with worktree chip "main" and chat rows; collapsed "api-gateway" and "docs-site".
   - SSH Hosts section: "prod-eu-1" with "Connected" green status dot.
   - 4-icon footer: Settings, Bug report, Color themes, Shortcuts.

2. Main Area — Vertical 50/50 Split Panes separated by a 0.5px vertical hairline (#23252a):
   - Left Split Pane (New Agent Chat Launcher):
     - 44px Tab Bar: Active tab "New chat" styled as a raised keycap (#1d1e20), split-pane action icons, and "+" new tab button.
     - Centered Start Screen: Vertically and horizontally centered empty state:
       - Hero prompt headline: "What should we do in troupe?" (22px Inter semibold, #e5e5e6).
       - Directly below it, an interactive ChatStartContextRow showing workspace selector ("troupe") and base branch / worktree picker ("main" or "New worktree").
       - Prominent centered Chat Composer box (#0f1011 background, 1px #565961 border, 8px radius) with placeholder "Ask anything, type @ for files or / for commands…", mode selector chip, model & reasoning effort picker, attach button, and a single solid primary Launch/Send button (#0d74ce cobalt blue with white ink).
   - Right Split Pane (Connected Terminal):
     - 44px Tab Bar: Active terminal tab "zsh — troupe" with subtle activity dot, second tab "troupe-server", shell picker dropdown, maximize toggle, and "+" button.
     - Floating Terminal Search Bar: Positioned top-right inside the terminal viewport (#161718 surface, 0.5px #23252a border) with search input ("FAIL"), match counter "1 of 3", case-sensitive toggle ("Aa"), previous/next arrows, and close icon.
     - Terminal Surface: Full-bleed JetBrains Mono monospace terminal grid (#08090a) displaying realistic test runner output: `bun run test`, green checkmarks for passing test suites, execution timing summary, and active prompt `~/projects/troupe (main) $` with a blinking cursor.

3. Right Side Panel: Collapsed/hidden to maximize split workspace width.

4. Right Vertical Tool Strip (44px width, #08090a):
   - Top icons: Explorer, Changes (with cobalt count badge "4"), GitHub, Notes.
   - Bottom icons: New Terminal, New Browser, and Remote Access.

## Stitch AI Summary

I've created the **Troupe Desktop Split-Pane Workspace** (`Troupe Desktop Split-Pane Workspace`) using the **Troupe Workspace** design system:

- **Left Project Rail (248px):** Features the 44px header, primary navigation (`New chat`, `Search` with `⌘K`, `Canvas`, `Automations`), the expanded `troupe` project with its `main` worktree chip, `SSH Hosts` (`prod-eu-1` Connected), and the 4-icon footer.
- **Left Split Pane (New Agent Chat Launcher):** Includes the 44px tab bar with the raised `"New chat"` keycap, centered `"What should we do in troupe?"` hero headline, `ChatStartContextRow` (`troupe` workspace + `main` worktree selector), and the centered Chat Composer with mode/model pickers and the single cobalt-blue Launch button.
- **Right Split Pane (Connected Terminal):** Includes the 44px terminal tab bar (`zsh — troupe` and `troupe-server`), the floating top-right terminal search bar (`FAIL`, `1 of 3`, `Aa`, navigation arrows, close), and a full-bleed monospace terminal running `bun run test` with passing suite results and an active prompt.
- **Right Vertical Tool Strip (44px):** Maximizes split-pane width by keeping the right side panel collapsed while retaining quick access to Explorer, Changes (`4`), GitHub, Notes, New Terminal, New Browser, and Remote Access.

## Follow-up Suggestions from Stitch

- Add a mobile responsive view of this workspace
- Show the Right Side Panel expanded with Git Changes
- Customize the terminal output or search state