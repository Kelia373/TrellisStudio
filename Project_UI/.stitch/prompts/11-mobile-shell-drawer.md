# Troupe Mobile Web Shell — Navigation Drawer

- **Screen ID:** `e647d2b61d644a9ea99f61e62aeb5d86`
- **Device:** `MOBILE` (780x1768)
- **Original Source:** `src/renderer/components/mobile/MobileShellDrawer.tsx, MobileRecentsList.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/e647d2b61d644a9ea99f61e62aeb5d86`

## Prompt

Troupe Mobile Web Shell Full-Screen Navigation Drawer displaying Recents list, section tabs, and pinned footer.

PLATFORM: Mobile Web App (iOS/Android touch viewport), mobile-first, 15px readable text floor, minimum 44px touch targets, safe-area padded full-screen drawer on Linear Void (#08090a) background with crisp 0.5px Graphite Hairline (#23252a) dividers.

PAGE STRUCTURE:
1. Drawer Top Row:
   - Full-width project switcher row showing a project dot, active project name "troupe", worktree subtitle "feat/shell-v2" in monospace/muted text, and chevron, paired with a 44px Close (×) button on the right.
2. Segmented Section Tabs (Single Row):
   - Three equal segmented tabs: "Chats" (active raised keycap #1d1e20 with attention count badge "2" in cobalt #0d74ce), "Terminals", and "Editors".
3. Chat Search Input:
   - Full-width 44px search input ("Search chats…") on Carbon Panel (#0f1011) with #565961 border and clear/search icon.
4. Scrollable Recents List (44px+ touch rows, clean Claude-style rows with no trailing clutter):
   - Active Group:
     - "Refactor ShellFrame top row" (live working status glyph in Electric Sky #3b9eff, timestamp "14:22", selected raised keycap state #1d1e20)
     - "Debug mobile drawer focus" (needs-input indicator in Amber Caution #eab308, timestamp "13:50")
   - Today Group:
     - "Fix xterm WebGL resize" (timestamp "11:05")
     - "Audit parity matrix vectors" (timestamp "09:30")
   - Yesterday Group:
     - "Add GitHistoryPanel mobile rows" (timestamp "Yesterday 18:40")
     - "Upgrade Tailwind tokens" (timestamp "Yesterday 15:12")
5. Pinned Drawer Footer (Safe-area padded):
   - Compact icon/label navigation row for Settings, Snapshots, and Git history.
   - Bottom action row pairing a labelled connection status indicator ("Connected" with Live Cyan #38bdf8 dot) on the left with a single solid primary pill button "New chat" (#0d74ce fill, white text) on the right.

## Stitch AI Summary

I've generated the **Troupe Mobile Web Shell — Navigation Drawer** (`Troupe Mobile Web Shell — Navigation Drawer`) using the **Troupe Workspace** design system.

### Key Design Details
- **Drawer Top Row:** Full-width project switcher displaying the active `troupe` project, `feat/shell-v2` worktree subtitle, and a 44px close (`×`) touch target.
- **Segmented Section Tabs:** Equal-width **Chats** (active raised keycap with cobalt attention badge `2`), **Terminals**, and **Editors** tabs.
- **Search & Recents List:** Full-width 44px search input (`Search chats…`) above grouped 44px+ touch rows for **Active** (`Refactor ShellFrame top row` selected with live status, `Debug mobile drawer focus` with needs-input indicator), **Today**, and **Yesterday**.
- **Pinned Safe-Area Footer:** Compact navigation row for **Settings**, **Snapshots**, and **Git history**, paired with a **Connected** status indicator and a primary **New chat** pill button.

## Follow-up Suggestions from Stitch

- Show the Terminals tab view
- Show the Editors tab view
- Create a mobile Project Switcher bottom sheet