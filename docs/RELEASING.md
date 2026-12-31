# Trellis 正式版发布流程（Release Runbook）

本文件是今后每个正式版照做的标准流程。当前正式渠道是 **Windows x64**，由 `.github/workflows/release.yml` 在推送 `vX.Y.Z` tag 时构建并发布**非 prerelease** 的 GitHub Release，产出 Windows 安装包、updater 签名（`.sig`）和 `latest.json` / `latest-stable.json`。

## 1. 版本号同步位置清单（发版 PR 内完成）

先确认要发布的版本号 `X.Y.Z`，并在同一个发版 PR 中同步以下位置，不能只改一处：

| 位置 | 字段 / 内容 | 备注 |
| --- | --- | --- |
| `package.json` | `"version": "X.Y.Z"` | `scripts/align-version.ts` 强校验 |
| `src-tauri/Cargo.toml` | `[package]` 下的 `version = "X.Y.Z"` | `scripts/align-version.ts` 强校验 |
| `src-tauri/tauri.conf.json` | `"version": "X.Y.Z"` | `scripts/align-version.ts` 强校验；`tauri.conf.prod.json` 不覆盖版本 |
| `src-tauri/Cargo.lock` | `name = "termul-manager"` 对应 `version = "X.Y.Z"` | 运行 `cargo check --manifest-path src-tauri/Cargo.toml` 后随锁文件一起提交 |
| `CHANGELOG.md` | 将 `## [Unreleased]` 下内容整理为 `## [X.Y.Z] - YYYY-MM-DD` | Release 说明由 `release.yml` 的 git-cliff 从提交历史生成，提交请沿用 conventional commits |

补充：

- 版本号只接受普通 `X.Y.Z`（例如 `0.6.1`、`0.7.0`）；tag 必须写成 `vX.Y.Z`，不能带 `-rc.1`、`-nightly` 或 build metadata；`release.yml` 会拒绝不合法的 tag。
- 发版 PR 的提交/合并分支必须让三个版本源与 tag 完全一致，否则 `align-version.ts` 会在构建前直接失败。
- `com.trellis-studio.app` 是安装版 identifier；开发版使用 `src-tauri/tauri.conf.dev.json` 的 `com.trellis-studio.app.dev`，两者数据、日志、单实例锁、端口、MCP helper 和 updater 相互隔离（详见第 5 节）。**不要把开发版 identifier 改回旧的值，也不需要数据迁移。**
- 图标、用户可见文案、许可证等改动不进版本同步清单，但发版 PR 必须包含本版全部改动并通过门禁。

## 2. 发版 PR

1. 从最新 `main` 切出 `release/vX.Y.Z`（或沿用已确认的预览分支，如本次 `feat/release-v0.6.1-win-preview`），提交上述版本同步与发布说明。
2. 开 PR 到 `main`，按仓库 PR 模板写清「用户可见变化、证据、未跑检查、边界风险」；标题用 conventional commits。
3. 跑齐并等待必需检查：`bun run typecheck`、`bun run test`、Rust `cargo clippy --all-targets -- -D warnings` / `cargo test` / Windows smoke、Rune 检查、`Store vectors are current`、secret scan、PR metadata 等。
4. 请「架构Bot」/主人完成合并前审查，确认后再合并；**不要提前打 tag**。仓库 `main` 有线性历史要求，使用仓库策略允许的合并方式（通常 Squash and merge），不要直接向 `main` 提交。

## 发版前真实 API 冒烟检查

发版 PR 合并前只执行下面 **1 步** 极简真实 API 冒烟，彻底取消全流程人工/Agent 点工巡检（不再逐页截图、逐项点击或模拟整套用户旅程）：

1. 在已配置好真实 API 的开发环境运行 `bun run dev`，打开任意项目并新建一个会话，发送 1 条普通消息（例如「用一句话确认路由连通」）。使用当前默认路由或 Bot 绑定的路由池槽位，确认消息正常上屏、模型流式回复并完成本轮、没有鉴权或路由报错。

通过标准只有这一条：**真实模型在 1 轮基本对话中正常回复**，即视为发版前路由与 API 连通性通过。把执行时间与结果简述记录在发版 PR 即可，无需额外点验清单或截图巡检。若这一步失败，先停手排查 API/路由配置，修复后再合并发版 PR 或打 tag。

## 3. 合并 `main` 后打 tag

只有发版 PR 已合并进 `main` 后才能打 tag：

```powershell
git checkout main
git pull --ff-only origin main
git log -1 --oneline
git tag vX.Y.Z
git push origin vX.Y.Z
```

- tag 必须指向刚合并进 `main` 的那次提交，且版本号与三个版本源一致。
- 推送 tag 后 `.github/workflows/release.yml` 自动开始（触发条件只有 `push: tags: v*`，没有其他分支或 PR 触发）。
- 一经发布不要移动/删除已发布 tag；失败需要修复后重新走新 tag/新发版 PR，除非主人明确要求并确认。

## 4. `release.yml` 的产出与判定

当前 `release.yml` 只有 Windows x64 构建（`windows-x64` / `x86_64-pc-windows-msvc`），用它发布正式版时流程是：

1. `changelog`：git-cliff 生成 Release 说明，并校验 tag 是纯 `X.Y.Z`。
2. `create_release`：创建或更新草稿 Release，**`prerelease: false`**（更新和创建两条路径都是 false）。
3. `mcp-snapshot`：抓取并校验 MCP registry snapshot；远端不可达会让 Release 失败，等远端恢复后重跑失败 job，不能带开发用 fixture 发版。
4. `build (windows-x64)`：
   - 运行 `bun scripts/align-version.ts` 校验 `package.json` / `src-tauri/Cargo.toml` / `src-tauri/tauri.conf.json` 三处版本与 tag 一致；
   - 先构建 `dist-web/`（内嵌浏览器客户端）和验证 figcraft canvas bundle；
   - 用 `tauri-action` + `src-tauri/tauri.conf.prod.json` 构建 Windows 安装包；
   - 需要 secrets：`TAURI_SIGNING_PUBLIC_KEY`、`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；缺失签名会让构建失败；
   - `prepare-platform-artifacts.mjs` 收集安装包（MSI / NSIS `.exe`）和 updater `.sig` / 平台 manifest。
5. `publish_release`：校验 `windows-x64` 产物齐全，合并生成 `latest-stable.json` 并复制为 `latest.json`，一次性上传所有 release assets、`latest-stable.json`、`latest.json`，最后把草稿 Release 发布为 **`draft: false, prerelease: false`**。

**为什么必须是 `prerelease: false`：** GitHub 的 `.../releases/latest/download/latest.json` 只解析最新非 prerelease Release；如果 Release 仍是 prerelease，已安装应用的更新检查会 404，收不到更新推送。`src-tauri/tauri.conf.json` 的 updater endpoint 正是 `https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest.json`。

**其他发布 workflow 的手动边界：**

- `.github/workflows/docker.yml`：已改为仅 `workflow_dispatch`，不在 PR 上跑；Windows x64 正式渠道没有 Linux `troupe-server` 产物，镜像构建会失败。
- `.github/workflows/publish-aur.yml`：已移除 `push: tags: v*`，仅 `workflow_dispatch`（带 `version` 输入）。
- `.github/workflows/publish-container-image.yml`：仅由手动 `nightly.yml` 调用或 `workflow_dispatch` 手动触发，tag 发版不调用。
- `.github/workflows/publish-homebrew.yml`：仅 `workflow_call` / `workflow_dispatch`，`release.yml` 不调用；等 macOS 产物恢复后再手动触发。
- 今后恢复 Linux/macOS 产物前，不要给这些 workflow 加回 tag 自动触发。

## 5. 开发版与安装版隔离（本机同时使用安装版 + `bun run dev`）

| 项目 | 安装版（GitHub Release） | 开发版（`bun run dev`，debug 构建） |
| --- | --- | --- |
| 配置 | `src-tauri/tauri.conf.json` + `tauri.conf.prod.json` | `src-tauri/tauri.conf.dev.json` |
| identifier | `com.trellis-studio.app` | `com.trellis-studio.app.dev` |
| productName | `Trellis` | `Trellis Dev` |
| app_data_dir（Roaming） | `%APPDATA%\com.trellis-studio.app` | `%APPDATA%\com.trellis-studio.app.dev` |
| logs / local data / OAuth tokens | `%LOCALAPPDATA%\com.trellis-studio.app`（日志 `logs\termul.log`，`mcp-oauth`） | `%LOCALAPPDATA%\com.trellis-studio.app.dev` |
| 单实例互斥量 | identifier 派生，发布版独立 | identifier 派生，开发版独立 |
| quick-chats / MCP helper | `%USERPROFILE%\.troupe` | `%USERPROFILE%\.troupe-dev` |
| 本地 Trellis MCP 监听默认端口 | `47821`（+ 0..9 顺延） | `47921`（+ 0..9 顺延） |
| Vite dev server | 不使用（内嵌产物） | `http://localhost:5180`（`strictPort`，仅开发版） |
| 自动更新 | 启用签名 updater | 禁用：debug 构建不注册 updater 插件；前端检测到 `DEV` + Tauri 运行时后跳过启动自动检查、周期检查与手动检查 |
| 共享实时 web 服务 | 按需启动，`127.0.0.1:0` 临时端口 | 同左，OS 分配临时端口，不抢固定端口 |

说明：

- Tauri 的 `app_data_dir` / `app_log_dir` / `app_cache_dir` 由 identifier 派生；`store.json`、`projects.json`、SQLite（如 annotations.db）、acp-sessions、acp-catalog、acp-registry-binaries、mcp-catalog、browser-policy、comu policy、automations、bots、secrets 等全部位于各自 `app_data_dir`，因此天然隔离。
- 硬编码在 identifier 之外的路径只有 home 下的 `.troupe` 状态、MCP OAuth token 目录、MCP 默认端口和 diagnostics 桌面日志查找；已用 `src-tauri/src/identity.rs` 按 debug/release 分开（安装版仍用 `.troupe`、47821、`com.trellis-studio.app`，开发版用 `.troupe-dev`、47921、`com.trellis-studio.app.dev`）。
- 未注册 deep link 插件；不存在按 tag/版本共享的深链协议冲突。外部 agent 的共享目录（如 `~/.claude`、`~/.codex`、`~/.gemini`）是各 agent CLI 自己的数据，只有两个实例添加同一账号时才共享，属于预期行为。
- 旧 Troupe（0.5/0.6.0，`com.termul-manager.app`）的数据目录是 `%APPDATA%\com.termul-manager.app`、`%LOCALAPPDATA%\com.termul-manager.app`、开发版对应的 `com.termul-manager.app.dev` 目录，以及 `%USERPROFILE%\.troupe`；新版 Trellis 用新 identifier，不会读取旧 Troupe 数据。需要清理时手动删除这些目录即可（不迁移）。旧 0.4.x 时期的遗留服务端状态目录 `%LOCALAPPDATA%\Termul`（如有）也不再被读取。

## 6. 本机从 Release 下载安装与自动更新验证

每次正式版发布后，按以下顺序验收并在 PR/发版记录里贴凭证：

1. **确认 Release 是正式版**：在 GitHub Release 页面确认 `vX.Y.Z` 的 Release 不是 prerelease；查看资产包含 Windows 安装包（`Trellis_..._x64-setup.exe` / `.msi` 及 `.sig`）、`latest.json`、`latest-stable.json`。
2. **验证 updater 端点**：
   ```sh
   curl -fsSL https://github.com/Kelia373/TrellisStudio/releases/latest/download/latest.json
   ```
   必须 HTTP 200，`version` 为 `X.Y.Z`，`platforms` 含 `windows-x86_64` 系列记录，URL 指向本 tag，`signature` 非空；`latest-stable.json` 同样存在且内容一致。
3. **本机从 Release 页下载安装**：用 Release 页的 Windows 安装包安装 Trellis（不要用开发构建替代），启动后确认：
   - 窗口标题/关于页显示 `Trellis` 和正确版本号 `vX.Y.Z`；
   - 数据目录为 `%APPDATA%\com.trellis-studio.app`，未读取旧 Troupe 目录；
   - 安装完成后的 `trellis-studio` 进程能正常启动，且与同时运行的 `bun run dev` 互不杀进程、数据互不可见。
4. **验证旧版应用内自动更新**：在另一台测试机/另一个用户配置上先安装上一个 Trellis 正式版（`vX.Y.Z-1`），再发布新版本；打开旧版，在「设置 → 关于 / 检查更新」或「帮助 → Check for Updates」触发检查，确认检测到新版本 `vX.Y.Z`，下载并安装重启后版本变为新版本且用户数据保留。看 `%LOCALAPPDATA%\com.trellis-studio.app\logs\termul.log` 的 `[updater]` 记录和 Release 的 `latest.json` 请求日志。若旧版检查报 404，先检查 GitHub Release 是否被误设为 prerelease。
   - **0.6.1 首次正式版说明**：0.6.1 是 Trellis 第一个正式版，旧 Troupe（旧 identifier/旧仓库 updater endpoint）不会自动迁移到它；本次验收重点是「本机从 Release 页新装 0.6.1 + `latest.json` 可达 + 与 `bun run dev` 隔离」。旧版→新版的自动更新检测从下一个正式版（如 0.6.2/0.7.0）开始按上述步骤强制验证。
5. **记录凭证**：把安装后的版本截图/命令行版本输出、`latest.json` 关键字段、更新前后日志片段和 PR 链接贴到发版 PR / 交付回报中；验证失败先停手回报，不要擅自删 Release、改 tag 或绕过签名。

## 7. 发布说明写作与生成规范

发版 PR 同时提供两份面向用户的发布说明：`docs/release-notes/vX.Y.Z.md` 是 GitHub Release 正文（`release.yml` 优先读取该非空文件，再附加安装说明；文件不存在或为空时回退到 git-cliff 自动生成的变更日志），`docs/release-notes/vX.Y.Z.json` 是应用内更新弹窗使用的本地化文本（`zh-CN` 与 `en`）。两份文件都必须写给真实用户看，并遵循以下规范：

1. **写作原则**：面向真实用户写自然语言的结果描述，说明用户能感知到的变化、能做什么以及问题如何被解决，不要写成提交日志或实现清单。自动过滤 `chore`、`ci`、`test`、`release`、`docs`、`refactor` 等工程杂项，以及内部模块名、文件名、函数名、协议字段等代码标识符；除非用户日常直接接触某个产品概念，否则不要堆砌技术缩写。
2. **大小版本分流模板**：
   - **功能/常规版**（如 `v1.1.0` 或包含多项新能力的版本）：按「✨ 新功能 / ⚡ 体验与性能优化 / 🐛 问题修复」三段组织，每段用简洁的加粗小标题条目描述一项用户可感知的变化。
   - **极简补丁版**（纯修复）：直接用精简要点列表说明修复了什么用户问题，不必硬凑三段结构。
3. **图片与媒体红线**：`docs/release-notes/vX.Y.Z.md` 中若包含 `Before → After` 对比图或动图，**严禁使用仓库相对路径**（GitHub Release 页面会裂图），必须使用完整的 `https://` 外链或 Cloudflare R2 资源地址（例如 `https://dl.marginworks.org/trellis/...`）。
4. **发版前 AI 固定起草口令（一次产出双文件）**：每次打 tag 前，使用下面的标准提示词读取 `<上一Tag>..HEAD` 的 PR 与改动，按上述分流规则**一次同时生成** `docs/release-notes/vX.Y.Z.md`（GitHub Release 正文）与 `docs/release-notes/vX.Y.Z.json`（应用内更新弹窗，含 `zh-CN` 与 `en`），自动过滤工程杂项并改写为面向用户的自然语言描述；若本版有明显 UI 视觉变化，在对应条目旁标出 `[待补 Before/After 图]`。

   ```text
   你要为 Trellis vX.Y.Z 起草发布说明。请读取 git 范围 <上一Tag>..HEAD 内的提交、PR 标题与描述、以及对应的用户可见改动，读取 docs/RELEASING.md 第 7 节《发布说明写作与生成规范》，然后一次产出以下两个文件：
   1. docs/release-notes/vX.Y.Z.md：GitHub Release 中文正文，面向真实用户写自然语言结果描述，自动过滤 chore/ci/test/release/docs/refactor 等工程杂项以及内部模块名、文件名和代码标识符。若本版包含多项新功能或较大版本变化，按「## ✨ 新功能 / ## ⚡ 体验与性能优化 / ## 🐛 问题修复」三段组织；若只是极简修复补丁，用精简要点列表直接说明修复了什么用户问题。若本版有明显 UI 视觉变化，在对应条目旁标出 `[待补 Before/After 图]`；任何 Before → After 对比图或动图都严禁使用仓库相对路径，必须使用完整 https:// 外链或 Cloudflare R2 地址。
   2. docs/release-notes/vX.Y.Z.json：严格沿用 docs/release-notes/v1.0.1.json 的 `{ "zh-CN": "...", "en": "..." }` 结构，用精炼的要点列表概括本版重点变化，供应用内更新弹窗展示；中英文内容对应，每条以 `\n- ` 分隔，保持合法 JSON。
   不要写入与用户无关的内部重构、测试或 CI 内容；完成后校验 JSON 可解析并输出两份文件的变更摘要。
   ```
