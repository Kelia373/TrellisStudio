# Troupe Desktop Automations & GitHub Panel

- **Screen ID:** `3adfa75dcd3147939b47c4754a53db68`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/components/automations/, github/`
- **Stitch Resource:** `projects/4612306044373692624/screens/3adfa75dcd3147939b47c4754a53db68`

## Prompt

Create a desktop application screen for Troupe Desktop Workspace, edge-to-edge full viewport with 0.5px graphite hairlines (#23252a) on a Linear Void (#08090a) dark canvas.

4-Column Desktop Shell Layout:
1. Left Project Rail (248px width):
   - 44px top header with Troupe logo mark and title "Troupe", collapse icon.
   - Navigation rows: "New chat", "Search" (⌘K), "Canvas", and "Automations" highlighted as an active raised keycap (#1d1e20 with subtle top rim highlight).
   - "Projects" section below with expanded "troupe" folder (feat/shell-v2 badge), nested threads, "api-gateway", "docs-site", and "SSH Hosts" ("prod-eu-1" with green Connected dot).
   - 4-icon footer at the bottom.

2. Main Area — Automations Tab (flex):
   - 44px Tab Bar: Tabs including "Agent Chat" and "Automations" (active raised keycap tab), plus a "+" button.
   - Automations Header: Title "Automations", concise description "Scheduled and event-driven agent runs scoped to troupe", filter tabs ("Active", "Proposals", "History" with Active selected), and a single solid primary Interfere Cobalt (#0d74ce) "New automation" button.
   - Automations List: Clean rows/cards on Carbon Panel (#0f1011) with 0.5px border (#23252a):
     1) "Nightly parity matrix check" — cron schedule `0 2 * * *` in JetBrains Mono, enabled cobalt toggle switch, last run "Passed 6h ago" with green indicator, and a "Run" button.
     2) "PR review summary" — trigger "on pull request open", enabled cobalt toggle switch, last run "2h ago", and a "Run" button.
     3) "Dependency audit" — schedule "weekly Monday", disabled toggle switch, and a "Run" button.

3. Right Side Panel (320px width — GitHub View):
   - 44px Panel Header: Title "GitHub" with segmented switch ("Pull Requests" / "Issues", with Pull Requests active) and a refresh icon button.
   - Search Filter: Compact search input for filtering PRs ("Filter pull requests...").
   - Pull Requests List: Dense list rows showing:
     1) Open PR (green icon): "feat(shell): unify 44px top row chrome", `#1542`, author, passing CI check indicator, and review count.
     2) Merged PR (violet #a855f7 icon): "fix(terminal): WebGL dispose guard", `#1539`, author, passing CI check indicator, and review count.
     3) Draft PR (muted gray icon): "chore(rune): sync store vectors", `#1531`, author, CI check indicator, and review count.

4. Right Vertical Tool Strip (44px width):
   - Top icons: Explorer, Changes (with cobalt badge `4`), GitHub (active raised keycap), Notes (with neutral badge `2`).
   - Bottom icons: New Terminal, New Browser, Remote Access.

## Stitch AI Summary

I've generated the **Troupe Desktop Automations & GitHub Panel** screen (`Troupe Desktop Automations & GitHub Panel`) using the **Troupe Workspace** design system.

### Key Highlights
- **4-Column Edge-to-Edge Shell:** Unified 44px top row across the 248px Left Project Rail, Main Tab Bar, and 320px Right Side Panel, separated by 0.5px `#23252a` hairlines on the `#08090a` void canvas.
- **Automations Tab (Main Area):** Features the active **Automations** raised keycap tab, header with **Active / Proposals / History** filter tabs, a single solid cobalt **New automation** primary CTA, and the three automation rows (*Nightly parity matrix check*, *PR review summary*, and *Dependency audit*) with monospace schedules, toggle switches, and run actions.
- **GitHub Side Panel (Right):** Includes the **Pull Requests / Issues** segmented switch, compact PR search filter, and dense PR rows (`#1542`, `#1539`, `#1531`) with Open, Merged, and Draft status indicators, CI checks, and review counts.
- **Right Vertical Tool Strip (44px):** Highlights the active **GitHub** keycap alongside Explorer, Changes (`4`), Notes (`2`), and bottom utility actions.

## Follow-up Suggestions from Stitch

- Show the Issues view in the GitHub panel
- Add a "New automation" creation modal
- Switch to the Automations History tab