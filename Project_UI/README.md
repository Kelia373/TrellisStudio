# Troupe Workspace UI — Stitch Design Project

本项目是基于 Troupe 原软件（`src/renderer/` 与 `DESIGN.md`）完整重构的 **Google Stitch 设计工程**，严格还原原软件已有的桌面端与移动端核心 UI 界面及设计系统，便于后续在 Stitch 可视化画布中进行改版、微调或导出为前端组件代码。

## Stitch 云端项目信息

- **项目名称**：`Troupe Workspace UI`
- **Stitch Project ID**：`4612306044373692624`
- **在线画布地址**：https://stitch.withgoogle.com/projects/4612306044373692624
- **Design System**：`Troupe Workspace`（`assets/f0c055e7a0044fed9a1173059cce80be`）

## 目录结构

```text
Project_UI/
├── README.md                  # 本说明文档与后续修改指南
└── .stitch/
    ├── DESIGN.md              # Stitch 标准设计系统规范（含 YAML 色板/字体/间距令牌）
    ├── metadata.json          # 项目 ID、设计系统 ID 及全部 11 个 Screen 的完整元数据
    ├── prompts/               # 11 个页面的完整结构化 Prompt 与 Stitch AI 生成说明
    └── designs/               # 离线 HTML 代码与 PNG 预览图导出目录（通过 Stitch MCP download_file 同步）
```

## 已重构的全部界面清单（共 11 个 Screen）

### 桌面端（DESKTOP · 2560×2048）

| # | 页面名称 | Screen ID | 对应原项目源码 |
|---|---|---|---|
| 01 | **Troupe Desktop Main Workspace**（Agent Chat + File Explorer + 4 列主框架） | `283cf734d4d84d23a775271ab9120392` | `src/renderer/components/shell/`, `chat/`, `file-explorer/` |
| 02 | **Troupe Desktop Split-Pane Workspace**（空对话启动页 + 分屏 Terminal 终端） | `5cce6775e15a480badff1da8a503aba5` | `src/renderer/components/chat/ChatStartContextRow.tsx`, `terminal/` |
| 03 | **Troupe Desktop Code Editor & Git Changes**（折叠 Rail + 代码编辑器 + FindWidget + Git Changes） | `d9932d575b654545b5e6abf467ce89da` | `src/renderer/components/editor/`, `find/FindWidget.tsx`, `git/GitPanel.tsx` |
| 04 | **Troupe Desktop Git History & Diff Inspector**（分支泳道图 + 统一 Diff 查看器） | `1c8b5198f3f34163adc64a5b90a84958` | `src/renderer/components/git/GitHistoryPanel.tsx` |
| 05 | **Troupe Desktop Embedded Browser & UI Annotation**（内嵌浏览器 + 标注锚点 + 评审面板） | `9942d16b37c34d55aa641a4eb738aea1` | `src/renderer/components/browser/` |
| 06 | **Troupe Desktop Workspace Snapshots**（工作区快照列表与恢复/创建入口） | `d93bb43540724052a80ad8dda9d8ae8a` | `src/renderer/pages/WorkspaceSnapshots.tsx` |
| 07 | **Troupe Desktop Automations & GitHub Panel**（自动化列表 + 右侧 GitHub PR 面板） | `3adfa75dcd3147939b47c4754a53db68` | `src/renderer/components/automations/`, `github/` |
| 08 | **Troupe Desktop Preferences Settings**（全窗口设置页：`← Back to app` + 分组侧栏 + 5 个设置卡片分区） | `59461e4c49b448628e9a9a330c6e7a34` | `src/renderer/components/settings/SettingsWindow.tsx`, `SettingsLayout.tsx`, `pages/AppPreferences.tsx` |
| 09 | **Troupe Desktop Global Command Palette (Cmd+K)**（全局命令面板浮层） | `c0ed95df786a4c398bf4f14c50e0e887` | `src/renderer/components/CommandPalette.tsx` |

### 移动端（MOBILE · 780×1768）

| # | 页面名称 | Screen ID | 对应原项目源码 |
|---|---|---|---|
| 10 | **Troupe Mobile Web Shell — Agent Chat**（移动端顶栏、聊天流、权限确认卡片、底部输入框） | `2153cb4cccb94a008e8a2a3cb824e9b3` | `src/renderer/components/mobile/MobileChatShell.tsx`, `MobileShellHeader.tsx` |
| 11 | **Troupe Mobile Web Shell — Navigation Drawer**（全屏导航抽屉、分段标签、最近记录分组、底部栏） | `e647d2b61d644a9ea99f61e62aeb5d86` | `src/renderer/components/mobile/MobileShellDrawer.tsx`, `MobileRecentsList.tsx` |

## 后续如何修改 UI

1. **在 Stitch 画布直接改**：打开 https://stitch.withgoogle.com/projects/4612306044373692624 即可看到完整设计系统与 11 个页面，支持直接对话修改、生成变体或调整全局主题。
2. **通过 Agent 精准修改单个页面**：直接告诉我需要改哪个页面（如“把 01 主界面的左侧 Rail 宽度改窄”或“给 08 设置弹窗切换成浅色主题”），我会用 Stitch `edit_screens` 或 `update_design_system` 定向修改。
3. **同步离线 HTML / PNG 到本地**：在 Stitch MCP 保持连接时，调用 `download_file` 传入 `.stitch/metadata.json` 中的 `htmlResourceName` 与 `screenshotResourceName` 即可拉取到 `.stitch/designs/`。
4. **改版定稿后回写代码**：定稿后可直接通过 `stitch::react-components` 技能将 Stitch 页面同步转换回 React 组件代码。
