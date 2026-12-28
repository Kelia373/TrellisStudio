<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="Trellis logo" width="84" height="84" />

# Trellis

**Orchestrate AI Bots, coding agents, and workspaces from one native desktop studio**

Trellis is an open-source, Tauri-powered desktop workbench for multi-agent engineering. Manage persistent AI **Bots** with portable `SOUL.md` personas and `MEMORY.md` long-term memory, run **Claude Code**, **Antigravity**, **Codex**, **OpenCode**, **Command Code**, and custom API providers under a unified Accounts × Agents model, inspect real-time context & token telemetry, monitor cross-provider usage analytics, and ship code with native Git worktrees, terminals, editors, and SSH.

[![GitHub Stars](https://img.shields.io/github/stars/Kelia373/TrellisStudio?style=social)](https://github.com/Kelia373/TrellisStudio/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/Kelia373/TrellisStudio)](https://github.com/Kelia373/TrellisStudio/issues)
[![License](https://img.shields.io/github/license/Kelia373/TrellisStudio)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/Kelia373/TrellisStudio?include_prereleases)](https://github.com/Kelia373/TrellisStudio/releases)

[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0d74ce)](https://github.com/Kelia373/TrellisStudio)
[![Tauri](https://img.shields.io/badge/Tauri-2.0-FFC131?logo=tauri&logoColor=white)](https://tauri.app)
[![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=white)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)

[Features](#-features) · [Screenshots](#-screenshots) · [Install](#-install) · [Getting Started](#-getting-started) · [Documentation](#-documentation) · [Contributing](CONTRIBUTING.md) · [Report Bug](https://github.com/Kelia373/TrellisStudio/issues/new?template=bug_report.md) · [Request Feature](https://github.com/Kelia373/TrellisStudio/issues/new?template=feature_request.md)

<br />

<img src="img/01-bots-workbench.png" alt="Trellis Bots Workbench and Context Telemetry Popover" width="100%" />

</div>

---

## ✨ Features

### 🤖 Bots Assets & Multi-Bot Collaboration

| Feature | Description |
| --- | --- |
| **Portable Persona & Memory** | Every Bot owns a dedicated directory with `SOUL.md` (persistent role instructions & boundaries) and `MEMORY.md` (dated long-term facts, topic notes, and full revision history) |
| **Offline DiceBear v9 Avatars** | Built-in offline avatar generator supporting three high-contrast styles (`bottts`, `open-peeps`, `pixel-art`) with calm surface backdrops and deterministic seeds |
| **Unified Yellow Working Signal** | Theme-independent yellow spinning indicator consistently signals active turns across the sidebar Rail, Bot rows, workspace tabs, and activity logs |
| **Bot Groups & Anti-Bypass Delegation** | Organize specialist Bots into collaborative squads. Delegated sub-tasks return to the dispatching Bot first (marked as **Forwarded / Returned to Dispatcher**) so child Bots never bypass orchestration review |
| **Items Lifecycle Management** | Track concrete deliverables and owner decisions per Bot across `Planned`, `In progress`, `Needs you`, `Waiting`, and `Done` states |

### 🧭 Dual-Mode `[ Bots | Projects ]` Workbench

| Feature | Description |
| --- | --- |
| **Clear Dual-Mode Rail** | Switch cleanly between **Bots** (persona-first orchestration) and **Projects** (repository & Git worktree workspaces) from the top sidebar segmented control |
| **Flexible Bots Organization** | Reorder Bots via manual drag-and-drop, sort by **Recent activity** or **Name**, filter via inline search, and toggle **Hide paused** to keep active squads uncluttered |
| **Pane-Based Split Layout** | Arrange agent chats, multi-shell terminals, code/Markdown editors, diffs, and browser tabs side by side in resizable panes with drag-and-drop tabs |

### 🔑 Unified Accounts × Agents Model & Live Quota Sync

| Feature | Description |
| --- | --- |
| **OAuth Subscription Accounts** | Native multi-account management for **Claude Code**, **Antigravity**, **Codex**, **Command Code**, **OpenCode**, Gemini CLI, Cursor, and custom ACP agents |
| **Custom API Accounts** | Connect OpenAI- and Anthropic-compatible providers (**DeepSeek**, **MiniMax**, and custom endpoints) paired with any supported agent body and unified **3-tier permissions** (`Ask` / `Workspace` / `Full`) |
| **5-Minute Global Quota Probe** | Automatically probes all activated accounts every 5 minutes in parallel and synchronizes remaining limits, reset timers, and warning states to the bottom-left **Usage & Quota** rail flyout |

### 📊 Context Insights & Turn Performance Telemetry

| Feature | Description |
| --- | --- |
| **Dual-Layer Context Estimator** | Click the subtle ring indicator beside the Send button to open a flat popover showing live agent-reported context usage with deterministic local transcript fallback |
| **7-Segment OKLCH Token Donut** | Visualizes exact token composition across **System & tools**, **Injected context**, **Skill injection**, **User messages**, **Tool calls**, **Model thinking**, and **Assistant reply** |
| **Per-Turn Telemetry & 3-Track Timeline** | Measures **TTFT** (time to first token), **Model generation TPS**, **End-to-end throughput & duration**, **Prompt cache hit rate**, and a normalized **Model / Tool / Other** execution timeline |

### 📈 Zero-Nested-Cards Usage Analytics

| Feature | Description |
| --- | --- |
| **Multi-Source Log Aggregation** | Merges Trellis native sessions with local CLI history from **Claude Code**, **Codex**, **OpenCode**, and **Command Code** into one unified view |
| **Calm, Frameless Hierarchy** | Borderless hairline KPI strip (Total tokens, Estimated cost, Cache hit rate & savings, Active days), **full-width adaptive daily intensity bar chart** (`7d` / `30d` / `90d` / `All`), and 4-segment Token breakdown (`Cached read`, `Fresh input`, `Output`, `Reasoning`) |
| **Live Toggles & Account Drill-Down** | Include or exclude any account from the overview KPIs instantaneously, or click an account row to drill down into model-level and project-level usage |

### 🔌 Cleanly Separated Connectors, MCP Tools & Skills

| Feature | Description |
| --- | --- |
| **Native & Composio Connectors** | First-class **GitHub** (repo-scoped) and **Google Workspace (Gmail)** connectors plus **Composio** encrypted proxy unlocking **250+ apps** (Notion, Linear, Slack, Jira, Calendar, and more), synced live to the composer's bottom-right per-Bot shortcut |
| **MCP Tools Scope Control** | Configure global MCP servers once, then choose **Inherit global** or **Selected only** per Bot — plus optional Bot-private `.trellis/bot-tools.json` servers |
| **Skills Scope Control** | Manage reusable instruction skills globally or per project, and control per-Bot exposure via the same **Inherit global / Selected only** switch |

### 🌿 Git, Worktrees & Engineering Tools

| Feature | Description |
| --- | --- |
| **Git Changes, Partial Staging & Diffs** | Stage/unstage individual hunks or line selections, inspect inline and side-by-side word-level diffs, generate **AI commit messages**, and navigate multi-branch commit graphs |
| **First-Class Worktrees** | Spin up isolated Git worktrees from any base branch (or directly from the Agent Launcher with `Ctrl+T`) and switch seamlessly in the Projects rail |
| **Code, Markdown & HTML Editors** | CodeMirror 6 code editor with syntax highlighting, BlockNote rich Markdown editor with TOC outline & inline **Mermaid** diagrams, live split HTML preview, and bundled ripgrep search |
| **Multi-Shell Terminal & AI Assist** | Native PTY terminals (`PowerShell`, `CMD`, `Git Bash`, `WSL`, `zsh`, `bash`, `fish`) with right-click **Explain with AI** / **Fix Command with AI** |
| **Embedded Browser & Annotations** | Browse local dev servers inside workspace tabs, preview mobile/tablet viewports, and annotate DOM elements or regions directly for agents |
| **Computer Use (Comu)** | Let ACP agents inspect accessibility trees and operate desktop apps with per-app approval, a virtual cursor, and a hard self-protection boundary ([docs](docs/comu.md)) |
| **Native SSH, SFTP & Remote PWA** | Rust-native [`russh`](https://crates.io/crates/russh) sessions with OS keychain custody, built-in SFTP browser/editor, cloudflared quick tunnels, and mobile PWA support |

---

## 📸 Screenshots

### Bots Workbench & Context Telemetry Popover

Dual-mode `[ Bots | Projects ]` sidebar with offline DiceBear v9 avatars, unified yellow running indicators, Bot groups, synchronized quota bars, and the floating 7-segment token donut + 3-track turn telemetry popover.

![Bots Workbench & Context Telemetry](img/01-bots-workbench.png)

### Zero-Nested-Cards Usage Analytics

Aggregated historical usage across Trellis sessions and local CLI logs with borderless KPIs, full-width adaptive daily intensity bars, token composition breakdown, and per-account overview toggles.

![Usage Analytics](img/02-usage-analytics.png)

### Bot Capabilities: Connectors, MCP Tools & Skills

Dedicated Bot settings cleanly separating **External Connectors** (GitHub, Google, Composio 250+ apps), **MCP Tools / Skills** (`Inherit global` vs `Selected only`), and `SOUL.md` / `MEMORY.md` assets.

![Bot Capabilities](img/03-bot-capabilities.png)

### Unified Accounts × Agents & Synchronized Quota

OAuth subscription accounts and Custom API accounts (with unified 3-tier execution permissions) paired with the live 5-minute background quota flyout.

![Accounts & Quota](img/04-accounts-quota.png)

### Projects Mode: Code Editor & Multi-Shell Terminal

Switch to **Projects** mode for repository worktree management, split-pane CodeMirror editing, integrated multi-shell terminals, and instant project file exploration.

![Projects Workspace](img/05-projects-editor-terminal.png)

### Native Git Changes, Inline Diff & History Graph

Stage hunks directly from word-level diffs, draft commit messages with AI, and inspect multi-branch commit graphs without leaving the workspace.

![Git Panel & History Graph](img/06-git-worktrees.png)

---

## 📦 Install

Download prebuilt installers for **Windows** (`.exe` / `.msi`), **macOS** (`.dmg`), and **Linux** (`.AppImage` / `.deb`) from [GitHub Releases](https://github.com/Kelia373/TrellisStudio/releases), or build directly from source below.

---

## 🚀 Getting Started

### Prerequisites

| Dependency | Version | Notes |
| --- | --- | --- |
| [Bun](https://bun.sh) | 1.3+ | JavaScript runtime and package manager |
| [Rust](https://www.rust-lang.org/tools/install) | Latest stable | Required for Tauri 2.0 native builds |

#### Platform-Specific Requirements

<details>
<summary>Windows</summary>

- Microsoft Visual C++ Build Tools (included in Visual Studio 2022)
- [WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (pre-installed on Windows 10+)

</details>

<details>
<summary>macOS</summary>

```bash
xcode-select --install
```

</details>

<details>
<summary>Linux (Debian/Ubuntu)</summary>

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev \
    build-essential curl wget file \
    libxdo-dev libssl-dev \
    libayatana-appindicator3-dev \
    librsvg2-dev patchelf
```

> WebKitGTK 2.40+ is required at runtime for embedded browser features (Debian 12, Ubuntu 24.04, or an updated Ubuntu 22.04).

</details>

<details>
<summary>Linux (Fedora)</summary>

```bash
sudo dnf install webkit2gtk4.1-devel \
    gcc gcc-c++ libopenssl-devel \
    appindicator-devel librsvg2-devel \
    patchelf
```

</details>

### Quick Start

```bash
# Clone the repository
git clone https://github.com/Kelia373/TrellisStudio.git
cd TrellisStudio

# Install dependencies
bun install

# Launch Trellis in development mode
bun run dev
```

### Building for Production

```bash
# Build for your current platform
bun run build

# Platform-specific targets
bun run build:tauri:win        # Windows (x64)
bun run build:tauri:mac-arm    # macOS (Apple Silicon)
bun run build:tauri:mac-x64    # macOS (Intel)
bun run build:tauri:linux      # Linux (x64)

# Debug build (faster compilation)
bun run build:tauri:debug
```

Build artifacts are output to `src-tauri/target/release/bundle/`.

---

## 📖 Documentation

### Keyboard Shortcuts

| Action | Default Shortcut |
| --- | --- |
| Agent Launcher | `Ctrl+T` |
| New Project | `Ctrl+N` |
| Command Palette | `Ctrl+K` / `Ctrl+Shift+P` |
| Command History | `Ctrl+R` |
| Next / Previous Tab | `Ctrl+PageDown` / `Ctrl+PageUp` |

> All shortcuts are rebindable in **Settings → Keyboard shortcuts**. On macOS, use `Cmd` in place of `Ctrl`.

### Architecture & Tech Stack

| Layer | Technology |
| --- | --- |
| Desktop Runtime | [Tauri 2.0](https://tauri.app) |
| Native Backend | [Rust](https://www.rust-lang.org) (`russh`, `tauri-pty`, local CLI log & quota probes) |
| Frontend Framework | [React 18](https://react.dev) + [TypeScript 5](https://www.typescriptlang.org) + [Vite](https://vitejs.dev) |
| Styling & Primitives | [Tailwind CSS v4](https://tailwindcss.com) (OKLCH semantic tokens) + [shadcn/ui](https://ui.shadcn.com) |
| State & Data | [Zustand](https://zustand-demo.pmnd.rs) + [TanStack Query](https://tanstack.com/query) |
| Avatars & Motion | [DiceBear v9](https://www.dicebear.com) + [Framer Motion](https://www.framer.com/motion) |
| Terminal & Editors | [xterm.js](https://xtermjs.org) + [CodeMirror 6](https://codemirror.net) + [BlockNote](https://www.blocknotejs.org) |

#### Project Structure

```text
src/
├── renderer/           # React frontend (OKLCH design system)
│   ├── components/     # Bots, chat telemetry, quota flyout, workspace, Git, editors
│   ├── hooks/          # Quota probe scheduler, ACP lifecycle, persistence hooks
│   ├── lib/            # Runtime facades, bots/connectors/usage APIs, desktop adapters
│   ├── pages/          # App Settings (Usage Analytics, Accounts) & Bot Settings
│   └── stores/         # Reactive Zustand stores
├── shared/             # Shared IPC & domain contracts
src-tauri/              # Rust backend, PTY/SSH/ACP hosts, bundling & icons
docs/                   # Architecture, design baseline & feature specifications
```

---

## 🛠️ Development

```bash
bun run dev              # Launch desktop app in dev mode with HMR
bun run test             # Run unit test suite
bun run test:watch       # Watch mode tests
bun run typecheck        # TypeScript check across node/web/test configs
bun run lint             # Biome lint
bun run check            # Biome lint + format verification
bun run tauri <command>  # Direct Tauri CLI access
```

---

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/chart?repos=Kelia373/TrellisStudio&type=date&legend=top-left)](https://www.star-history.com/?type=date&repos=Kelia373%2FTrellisStudio)

---

## 🤝 Contributing

Contributions are welcome! Please read the [Contributing Guide](CONTRIBUTING.md) before opening a pull request.

## 📄 License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for full details.

## 🙏 Acknowledgments

- **[Troupe](https://github.com/gnoviawan/troupe)** (`gnoviawan/troupe`, MIT License) — Upstream open-source project on which Trellis is built, along with Tauri porting contributions by `mannnrachman`
- [Composio](https://composio.dev) — Encrypted multi-app OAuth connector ecosystem
- [DiceBear v9](https://www.dicebear.com) — Offline Bot avatar styles (`bottts`, `open-peeps`, `pixel-art`)
- [Tauri](https://tauri.app) & [shadcn/ui](https://ui.shadcn.com) — Native desktop runtime and accessible UI primitives
- [xterm.js](https://github.com/xtermjs/xterm.js), [Windows Terminal](https://github.com/microsoft/terminal) & [Hyper](https://github.com/vercel/hyper) — Terminal emulation and workspace UX inspiration
- [FigCraft](https://github.com/storytold/figcraft) — Embedded canvas foundation (MIT OR Apache-2.0)
- [Cua](https://github.com/trycua/cua) — Computer Use (`Comu`) native desktop driver engine adapted from `cua-driver` (MIT, [licence](comu/licenses/MIT-cua.txt))
- Embedded canvas fonts: [Inter](https://github.com/rsms/inter) (OFL-1.1), [Noto Sans Georgian](https://github.com/notofonts/georgian) (OFL-1.1), [Ubuntu](https://design.ubuntu.com/font) (UFL-1.0), [Hack](https://github.com/source-foundry/Hack) (MIT), [Noto Emoji](https://github.com/googlefonts/noto-emoji) (OFL-1.1), and [emoji-icon-font](https://github.com/jslegers/emoji-icon-font) (MIT)

---

<div align="center">

Built with ❤️ by [Kelia373](https://github.com/Kelia373) · Built on open-source foundations from [gnoviawan/troupe](https://github.com/gnoviawan/troupe)

</div>
