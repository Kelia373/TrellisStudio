# Troupe Mobile Web Shell — Agent Chat

- **Screen ID:** `2153cb4cccb94a008e8a2a3cb824e9b3`
- **Device:** `MOBILE` (780x1768)
- **Original Source:** `src/renderer/components/mobile/MobileChatShell.tsx, MobileShellHeader.tsx`
- **Stitch Resource:** `projects/4612306044373692624/screens/2153cb4cccb94a008e8a2a3cb824e9b3`

## Prompt

Troupe Mobile Web Shell showing an active Agent Chat conversation in a Claude-style narrow touch interface. Mobile-first iOS/Android touch viewport with 15px readable text floor, minimum 44px touch targets, safe-area padding, and NO bottom navigation bar.

1. Slim Mobile Shell Header (52px height, docked top, bg-surface-container-low with 0.5px border-b border-outline-variant):
- Left: 44px x 44px hamburger menu button (menu icon).
- Center-Left: Two-line title block with chat title "Refactor ShellFrame top row" (15px semibold, truncated if needed) over clickable project subtitle button "troupe · feat/shell-v2 ▾" (12px muted fog gray).
- Right: Compact attention pill badge ("1" in primary cobalt or amber/cobalt attention pill), New chat compose icon button (edit_square / compose icon), and Overflow menu button (more_vert), each meeting 44px tap targets.

2. Scrollable Agent Chat Thread (bg-surface #08090a):
- User message bubble right/top aligned on surface-container-high (#1d1e20) with crisp 15px Bone White (#e5e5e6) text, e.g., "Unify the 44px top row across ShellFrame.tsx so the project rail, workspace tabs, and explorer header align on a single 0.5px hairline without vertical jitter."
- Agent turn showing:
  * Collapsible "Thinking (4s)" disclosure row with chevron icon.
  * Compact Tool Call status card: "Edited ShellFrame.tsx · +24 -8" with green checkmark/status indicator and monospace diff counts (+24 in Terminal Green #22c55e, -8 in Signal Crimson #ef4444).
  * Clear markdown prose (15px) explaining the fix, followed by a horizontal-scrolling monospace code snippet block (JetBrains Mono, 12px/13px) with a Copy button in the top-right corner of the code block.
  * Interactive inline permission/question prompt card on Carbon Panel (#0f1011) with 0.5px Graphite Hairline (#23252a) border asking "Run bun run test to verify shell layout?" with secondary "Skip" button (#1d1e20) and single solid primary "Allow" button (Interfere Cobalt #0d74ce), both 44px tall.

3. Pinned Bottom Chat Composer:
- Full-width rounded composer card (bg-surface-container-low #0f1011, 1px #23252a border) clearing the bottom safe area (pb-safe).
- 16px text input ("Reply to agent…").
- Bottom action row inside composer: compact attachment icon button (44px target), model selector chip ("Sonnet ▾"), and a single solid primary Send icon button (Interfere Cobalt #0d74ce with crisp white arrow-up icon).

## Stitch AI Summary

I've designed the **Troupe Mobile Web Shell — Agent Chat** (`Troupe Mobile Web Shell — Agent Chat`) using the **Troupe Workspace** design system:

- **Slim 52px Mobile Shell Header:** Includes a 44px hamburger menu button, a two-line title block (`Refactor ShellFrame top row` over `troupe · feat/shell-v2 ▾`), a compact attention pill badge (`1`), a New Chat compose button, and an overflow menu—all with 44px minimum touch targets and no bottom navigation bar.
- **Scrollable Agent Chat Thread:** Features a right-aligned user message bubble, a collapsible `Thinking (4s)` disclosure row, a compact `Edited ShellFrame.tsx · +24 -8` tool call status card, 15px readable markdown prose with a horizontal-scrolling `JetBrains Mono` code block and copy button, and an inline permission prompt card (`Run bun run test to verify shell layout?`) with 44px-tall `Skip` and solid primary `Allow` buttons.
- **Pinned Bottom Chat Composer:** Full-width rounded composer clearing the bottom safe area with a 16px `Reply to agent…` input, attachment icon, `Sonnet` model selector chip, and a single solid primary Send button.

## Follow-up Suggestions from Stitch

- Design the mobile slide-out navigation drawer (Chats / Terminals / Editors)
- Create a mobile Terminal view matching this shell
- Add a Diff Review sheet for ShellFrame.tsx