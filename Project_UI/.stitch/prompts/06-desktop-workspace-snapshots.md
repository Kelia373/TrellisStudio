# Troupe Desktop Workspace Snapshots

- **Screen ID:** `d93bb43540724052a80ad8dda9d8ae8a`
- **Device:** `DESKTOP` (2560x2048)
- **Original Source:** `src/renderer/pages/WorkspaceSnapshots.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/d93bb43540724052a80ad8dda9d8ae8a`

## Prompt

Troupe Desktop Workspace showing the Workspace Snapshots page inside the standard Troupe shell.

PLATFORM: Desktop Application, desktop-first, edge-to-edge full viewport with 0.5px column hairlines (#23252a) on a #08090a Linear Void background.

PAGE STRUCTURE:
1. Left Project Rail (248px width): Standard Troupe Rail with 44px header ("Troupe" with collapse icon), New chat / Search (⌘K) / Canvas / Automations nav rows, Projects list (`troupe` active with worktree chip `feat/shell-v2` and chat rows, plus `api-gateway` and `docs-site` collapsed), SSH Hosts section (`prod-eu-1` Connected with green dot), and 4-icon footer.
2. Main Area — Workspace Snapshots Page:
   - 44px Top Fallback Header: Aligned 44px top row with 0.5px bottom hairline. Page title "Snapshots" with breadcrumb for active project `troupe` (`troupe / Snapshots`) and a back-to-workspace button on the left.
   - Snapshots Page Header: Section heading "Workspace snapshots", subtitle "Save and restore open terminals, split pane layouts, and working directories for troupe.", and a single solid primary Interfere Cobalt (#0d74ce) "Create snapshot" button on the right.
   - Snapshots Card Grid (2-column responsive layout): Four clean snapshot cards on #0f1011 Carbon Panel with 0.5px #23252a borders:
     1) "Before Rune Shell Migration" — concise description, relative timestamp (e.g. "2 hours ago"), metadata chips ("3 panes", "2 terminals", "1 editor"), and compact secondary action buttons for Rename, Restore, and Delete (destructive icon action).
     2) "Parity Matrix Test Setup" — concise description, relative timestamp (e.g. "Yesterday"), metadata chips ("4 panes", "3 terminals", "1 editor"), and compact secondary action buttons for Rename, Restore, and Delete.
     3) "Release v0.6.0 Verification" — concise description, relative timestamp (e.g. "3 days ago"), metadata chips ("2 panes", "1 terminal", "1 editor"), and compact secondary action buttons for Rename, Restore, and Delete.
     4) "SSH Staging Debug Layout" — concise description, relative timestamp (e.g. "1 week ago"), metadata chips ("3 panes", "2 terminals", "1 browser"), and compact secondary action buttons for Rename, Restore, and Delete.
3. Right Side Panel: Collapsed.
4. Right Vertical Tool Strip (44px width): Standard Troupe right tool strip with Explorer, Changes (badge `4`), GitHub, Notes at top; New Terminal, New Browser, Remote Access at bottom.

## Stitch AI Summary

I've generated the **Troupe Desktop Workspace Snapshots** screen (`Troupe Desktop Workspace Snapshots`) using the **Troupe Workspace** design system:

- **Edge-to-Edge Desktop Shell**: 248px left project rail (`troupe` active with `feat/shell-v2` worktree chip, `prod-eu-1` SSH host, and 4-icon footer), collapsed right side panel, and 44px right vertical tool strip with the `4` badge on Changes.
- **44px Top Header**: Includes the `← Back to workspace` action and `troupe / Snapshots` breadcrumb aligned with the rail header.
- **Workspace Snapshots Content**: Features the section heading, subtitle, single solid primary **Create snapshot** button, and a 2-column grid of the four snapshot cards (**Before Rune Shell Migration**, **Parity Matrix Test Setup**, **Release v0.6.0 Verification**, and **SSH Staging Debug Layout**) with timestamps, pane/terminal/editor/browser metadata chips, and Rename, Restore, and Delete actions.

## Follow-up Suggestions from Stitch

- Add a "Create snapshot" modal dialog state
- Show a confirmation state for restoring a snapshot
- Add search and filter controls above the snapshot grid