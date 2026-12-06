---
name: Troupe Workspace
colors:
  background: '#08090a'
  on-background: '#e5e5e6'
  surface: '#08090a'
  surface-dim: '#08090a'
  surface-bright: '#23252a'
  surface-container-lowest: '#08090a'
  surface-container-low: '#0f1011'
  surface-container: '#161718'
  surface-container-high: '#1d1e20'
  surface-container-highest: '#23252a'
  on-surface: '#e5e5e6'
  on-surface-variant: '#8a8f98'
  outline: '#565961'
  outline-variant: '#23252a'
  primary: '#0d74ce'
  on-primary: '#ffffff'
  primary-container: '#112538'
  on-primary-container: '#3b9eff'
  secondary: '#1d1e20'
  on-secondary: '#d0d6e0'
  secondary-container: '#161718'
  on-secondary-container: '#e5e5e6'
  tertiary: '#38bdf8'
  on-tertiary: '#08090a'
  error: '#ef4444'
  on-error: '#ffffff'
  error-container: '#3b1518'
  on-error-container: '#fca5a5'
  success: '#22c55e'
  warning: '#eab308'
  done: '#a855f7'
  connection: '#38bdf8'
typography:
  hero:
    fontFamily: Inter
    fontSize: 22px
    fontWeight: '600'
    lineHeight: 28px
    letterSpacing: -0.02em
  title-sm:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '600'
    lineHeight: 20px
    letterSpacing: -0.01em
  body-sm:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '400'
    lineHeight: 20px
    letterSpacing: '0'
  label-dense:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '500'
    lineHeight: 16px
    letterSpacing: '0'
  code-mono:
    fontFamily: JetBrains Mono
    fontSize: 12px
    fontWeight: '400'
    lineHeight: 18px
    letterSpacing: '0'
rounded:
  sm: 0.25rem
  DEFAULT: 0.5rem
  md: 0.5rem
  lg: 0.75rem
  xl: 1rem
  full: 9999px
spacing:
  unit: 4px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  gutter: 1px
  margin-mobile: 16px
  margin-desktop: 0px
---

# Design System: Troupe Workspace

## 1. Visual Theme & Atmosphere
Troupe is a dark-first, information-dense developer workspace engineered for AI-assisted coding, terminal orchestration, and multi-project workflows. Inspired by Linear's disciplined void neutrals and tactile hardware keycaps, the interface eliminates decorative chrome so code, agent conversations, diffs, and terminals command full attention.

Every column—left project rail, main split-pane canvas, right side panel, and edge tool strip—runs edge-to-edge on a shared deep void canvas separated only by ultra-crisp 0.5px hairlines. Motion is purposeful and snappy, surfaces stay quiet, and a single saturated cobalt blue signals live work or the one primary action per view.

## 2. Color Palette & Roles
### Primary Foundation
- **Linear Void (`#08090a`)**: Root page canvas, terminal background, rail, and main workspace surface.
- **Carbon Panel (`#0f1011`)**: Raised modal cards, embedded composers, and elevated panels.
- **Obsidian Menu (`#161718`)**: Popovers, dropdown menus, and secondary floating surfaces.
- **Recessed Well (`#1d1e20`)**: Active keycap tabs, selected sidebar rows, input wells, and subtle control fills.
- **Graphite Hairline (`#23252a`)**: 0.5px column dividers and card edges; lifted `#565961` for WCAG-compliant text field borders.

### Accent & Interactive
- **Interfere Cobalt (`#0d74ce`)**: Solid primary CTA fill, send/composer action button, and attention count badges with crisp white (`#ffffff`) ink. Strictly one filled primary action per view.
- **Electric Sky (`#3b9eff`)**: Primary links, active text highlights, and live agent progress accents.

### Typography & Text Hierarchy
- **Bone White (`#e5e5e6`)**: Primary copy, active tab labels, headings, and terminal foreground.
- **Mist Gray (`#d0d6e0`)**: Secondary labels and list emphasis.
- **Fog Gray (`#8a8f98`)**: Muted metadata, timestamps, placeholders, and inactive icons.

### Functional States
- **Terminal Green (`#22c55e`)**: Success badges, added diff lines, passing CI checks.
- **Amber Caution (`#eab308`)**: Modified diff markers, warnings, and needs-input alerts.
- **Signal Crimson (`#ef4444`)**: Destructive actions, errors, and deleted diff lines.
- **Merged Violet (`#a855f7`)**: GitHub merged PRs and completed issues.
- **Live Cyan (`#38bdf8`)**: Active remote/SSH connection indicator lamp.

## 3. Typography Rules
- **UI Sans (`Inter`)**: Crisp geometric legibility at compact densities. Dense workspace chrome (rail rows, menus, tabs, tool headers, badges) uses 12px/16px (`label-dense`), differentiating hierarchy through ink contrast rather than size jumps. Form inputs, buttons, and dialog body copy use 14px/20px (`body-sm`). The start-screen headline uniquely uses 22px (`hero`).
- **Code & Terminal (`JetBrains Mono` / `Paper Mono`)**: Used strictly for terminals, editors, diffs, file paths, git hashes, and shortcut keycaps with `tabular-nums` for counts and timestamps.
- **Mobile Phone Floor**: On touch mobile viewports, body and row text lifts to 15px (16px for text inputs) with minimum 44px tap targets.

## 4. Component Stylings
- **Buttons**: 8px radius (`0.5rem`). Primary (`default` / `composer`) uses Interfere Cobalt fill with subtle top inner highlight emboss; secondary/outline uses raised `#1d1e20` control fill with 0.5px edge and tight drop shadow; ghost uses translucent 6% foreground hover wash.
- **Keycap Active Indicators**: Selected tabs, active sidebar chat rows, and active right-strip tool icons render as raised `#1d1e20` keycaps with a crisp 1px top rim highlight and subtle drop shadow.
- **Menus & Popovers**: Obsidian `#161718` surface, 0.5px brightened outline, soft ambient drop shadow. Hover row uses 6% foreground tint; picked row uses 10% foreground tint with no checkmark.
- **Inputs & Switches**: 8px radius on Carbon `#0f1011` fill with 1px `#565961` border and neutral focus ring. Toggle switches use cobalt active tracks with crisp white circular thumbs.

## 5. Layout Principles
- **Edge-to-Edge Desktop Shell**: 4-column full-viewport layout: Left Project Rail (248px expanded / 56px collapsed) | Main Split-Pane Area (flex) | Right Side Panel (300px, toggleable) | Right Vertical Tool Strip (44px).
- **Aligned 44px Top Row**: Rail Header, Main Tab Bar, and Right Panel Header share a single unified 44px horizontal baseline with no heavy window titlebar.
- **Mobile Web Shell**: Slim 52px header (hamburger, title + project subtitle, attention pill, compose, overflow), full-screen slide drawer with segmented tabs (Chats / Terminals / Editors), and rounded bottom action sheets.
