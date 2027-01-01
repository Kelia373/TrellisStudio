/**
 * Dynamic UI string patterns for Simplified Chinese.
 *
 * Each pattern matches a COMPLETE UI phrase (anchored with ^ and $) so it never
 * performs risky substring replacements inside arbitrary user or agent prose.
 */

interface TranslationPattern {
  regex: RegExp
  replace: (...args: string[]) => string
}

const ACTIVITY_PART_SOURCE =
  'thought(?: \\d+ times)?|ran \\d+ (?:commands?|searches?|background agents?|agents?)|read \\d+ files?|created \\d+ files?|edited \\d+ files?|deleted \\d+ files?|moved \\d+ files?|fetched \\d+ pages?|sent \\d+ agent commands?|switched mode(?: \\d+ times)?|used \\d+ tools?'

/** Full rollup labels only, so arbitrary prose is never rewritten piecemeal. */
const ACTIVITY_LABEL_RE = new RegExp(
  `^(?:${ACTIVITY_PART_SOURCE})(?:, (?:${ACTIVITY_PART_SOURCE}))*(?:, and \\d+ more)?$`,
  'i'
)

const ACTIVITY_SEGMENTS: readonly TranslationPattern[] = [
  { regex: /^thought (\d+) times$/, replace: (_, n) => `思考 ${n} 次` },
  { regex: /^thought$/, replace: () => '思考' },
  { regex: /^ran (\d+) commands?$/, replace: (_, n) => `运行 ${n} 个命令` },
  { regex: /^ran (\d+) background agents?$/, replace: (_, n) => `运行 ${n} 个后台智能体` },
  { regex: /^ran (\d+) agents?$/, replace: (_, n) => `运行 ${n} 个智能体` },
  { regex: /^ran (\d+) searches?$/, replace: (_, n) => `执行 ${n} 次搜索` },
  { regex: /^read (\d+) files?$/, replace: (_, n) => `读取 ${n} 个文件` },
  { regex: /^created (\d+) files?$/, replace: (_, n) => `创建 ${n} 个文件` },
  { regex: /^edited (\d+) files?$/, replace: (_, n) => `编辑 ${n} 个文件` },
  { regex: /^deleted (\d+) files?$/, replace: (_, n) => `删除 ${n} 个文件` },
  { regex: /^moved (\d+) files?$/, replace: (_, n) => `移动 ${n} 个文件` },
  { regex: /^fetched (\d+) pages?$/, replace: (_, n) => `抓取 ${n} 个页面` },
  { regex: /^sent (\d+) agent commands?$/, replace: (_, n) => `发送 ${n} 条智能体指令` },
  { regex: /^switched mode (\d+) times$/, replace: (_, n) => `切换模式 ${n} 次` },
  { regex: /^switched mode$/, replace: () => '切换模式' },
  { regex: /^used (\d+) tools?$/, replace: (_, n) => `使用 ${n} 个工具` }
]

/**
 * Translates a tool-activity rollup ("Thought 3 times, ran 2 commands, and 5
 * more"). Returns null when any segment is unknown so the caller can leave the
 * original label untouched.
 */
function translateActivityLabel(label: string): string | null {
  let body = label
  let suffix = ''
  const more = /^(.*), and (\d+) more$/.exec(label)
  if (more) {
    body = more[1]
    suffix = `，还有 ${more[2]} 项`
  }
  const translated: string[] = []
  for (const part of body.split(', ')) {
    const segment = part.charAt(0).toLowerCase() + part.slice(1)
    const entry = ACTIVITY_SEGMENTS.find((candidate) => candidate.regex.test(segment))
    const result = entry?.regex.exec(segment)
    if (!entry || !result) return null
    translated.push(entry.replace(...result))
  }
  return translated.join('，') + suffix
}

export const ZH_CN_PATTERNS: readonly TranslationPattern[] = [
  // Bot default project stale-folder option
  {
    regex: /^Invalid folder \((.+)\)$/,
    replace: (_, path) => `已失效目录（${path}）`
  },
  // Computer Use consent card dynamic title and summary
  {
    regex: /^Allow Computer Use in (.+)\?$/,
    replace: (_, app) => `允许在 ${app} 中使用电脑操作？`
  },
  {
    regex: /^(.+) wants to inspect and operate (.+) on this machine\.$/,
    replace: (_, who, app) => `${who} 想要在本机查看并操作 ${app}。`
  },
  {
    regex: /^Sign out of (.+)\?$/,
    replace: (_, name) => `退出 ${name} 登录？`
  },
  // Auto-save delay options
  {
    regex: /^After 0\.5 seconds$/,
    replace: () => '0.5 秒后'
  },
  {
    regex: /^After 1 second$/,
    replace: () => '1 秒后'
  },
  {
    regex: /^After (\d+(?:\.\d+)?) seconds$/,
    replace: (_, n) => `${n} 秒后`
  },
  // Preferences interpolated descriptions
  {
    regex: /^Make everything larger or smaller, from 50% to 300%\. (.+) also work\.$/,
    replace: (_, keys) => `将界面整体放大或缩小（50% 至 300%）。也可以使用 ${keys}。`
  },
  {
    regex:
      /^For links in chats, terminals, Markdown and files\. In a terminal, (.+)-click a link\.$/,
    replace: (_, mod) =>
      `适用于对话、终端、Markdown 和文件中的链接。在终端中按住 ${mod} 并点击链接。`
  },
  // Chat launcher & workspace greeting
  {
    regex: /^What should we do in (.+)\?$/,
    replace: (_, project) =>
      project === 'this folder' ? '在此文件夹中要做些什么？' : `在 ${project} 中要做些什么？`
  },
  // Composer foot, mode menu & work status lines
  {
    regex: /^Let (.+) act$/,
    replace: (_, agent) => `让 ${agent} 行动`
  },
  {
    regex: /^Current checkout · (.+)$/,
    replace: (_, branch) => `当前检出 · ${branch}`
  },
  {
    regex: /^Worked for (.+)$/,
    replace: (_, duration) => `处理耗时 ${duration}`
  },
  {
    regex: /^Calling (.+)…$/,
    replace: (_, tool) => `正在调用 ${tool}…`
  },
  // Tool-activity rollups ("Thought 2 times, ran 1 command, and 3 more")
  {
    regex: ACTIVITY_LABEL_RE,
    replace: (match) => translateActivityLabel(match) ?? match
  },
  // Tab / dialog close & counts
  {
    regex: /^Close (.+)$/,
    replace: (_, target) => {
      if (target === 'all tabs' || target === 'All Tabs') return '关闭全部标签页'
      if (target === 'other tabs' || target === 'Other Tabs') return '关闭其他标签页'
      return `关闭 ${target}`
    }
  },
  {
    regex: /^(\d+) files? changed$/,
    replace: (_, n) => `已更改 ${n} 个文件`
  },
  {
    regex: /^(\d+) comments?$/,
    replace: (_, n) => `${n} 条评论`
  },
  {
    regex: /^(\d+) threads?$/,
    replace: (_, n) => `${n} 条评审串`
  },
  {
    regex: /^Hand off (\d+) threads?$/,
    replace: (_, n) => `交由智能体处理 ${n} 条评审串`
  },
  {
    regex: /^Replace (\d+) files?\?$/,
    replace: (_, n) => `替换 ${n} 个文件？`
  },
  {
    regex: /^(\d+) staged$/,
    replace: (_, n) => `已暂存 ${n} 项`
  },
  {
    regex: /^(\d+) changes?$/,
    replace: (_, n) => `${n} 项更改`
  },
  {
    regex: /^(\d+) matches?$/,
    replace: (_, n) => `${n} 个匹配项`
  },
  {
    regex: /^(\d+) of (\d+)$/,
    replace: (_, current, total) => `${current} / ${total}`
  },
  {
    regex: /^Step (\d+) of (\d+)$/,
    replace: (_, current, total) => `第 ${current} 步，共 ${total} 步`
  },
  // File explorer multi-selection actions
  {
    regex: /^Copy \((\d+)\)$/,
    replace: (_, n) => `复制 (${n})`
  },
  {
    regex: /^Cut \((\d+)\)$/,
    replace: (_, n) => `剪切 (${n})`
  },
  {
    regex: /^Duplicate \((\d+)\)$/,
    replace: (_, n) => `创建副本 (${n})`
  },
  {
    regex: /^Delete \((\d+)\)\.{0,3}…?$/,
    replace: (_, n) => `删除 (${n})…`
  },
  {
    regex: /^Rename \(1 item\)$/,
    replace: () => '重命名 (1 项)'
  },
  // Git / version / status strings
  {
    regex: /^Copied ([0-9a-f]{6,40})$/i,
    replace: (_, hash) => `已复制 ${hash}`
  },
  {
    regex: /^Version (.+) is available\.$/,
    replace: (_, v) => `版本 ${v} 可用。`
  },
  {
    regex: /^Version (.+) is downloaded\.$/,
    replace: (_, v) => `版本 ${v} 已下载。`
  },
  {
    regex: /^Version (.+) · (\d+)% complete$/,
    replace: (_, v, percent) => `版本 ${v} · 已完成 ${percent}%`
  },
  {
    regex: /^last checked (.+)$/,
    replace: (_, time) => `上次检查于 ${time}`
  },
  {
    regex: /^Version (.+)$/,
    replace: (_, v) => `版本 ${v}`
  },
  {
    regex: /^Updated to version (.+)$/,
    replace: (_, v) => `已更新至版本 ${v}`
  },
  {
    regex: /^You skipped version (.+)$/,
    replace: (_, v) => `你已跳过版本 ${v}`
  },
  {
    regex: /^Closed · (.+)$/,
    replace: (_, time) => `已关闭 · ${time}`
  },
  {
    regex: /^Waiting for approval until (.+)$/,
    replace: (_, time) => `等待审批，截止至 ${time}`
  },
  {
    regex: /^Waiting until (.+)$/,
    replace: (_, time) => `等待至 ${time}`
  },
  {
    regex: /^Show (\d+) more$/,
    replace: (_, n) => `再显示 ${n} 项`
  },
  {
    regex: /^(\d+) more$/,
    replace: (_, n) => `还有 ${n} 项`
  },
  {
    regex: /^(\d+) selected$/,
    replace: (_, n) => `已选 ${n} 项`
  },
  {
    regex: /^(\d+) running$/,
    replace: (_, n) => `${n} 个运行中`
  },
  {
    regex: /^(\d+) queued$/,
    replace: (_, n) => `${n} 条排队中`
  },
  {
    regex: /^Show to (H[1-6])$/,
    replace: (_, h) => `显示至 ${h}`
  },
  // Quota popover dynamic strings
  {
    regex: /^Saved (.+) accounts$/,
    replace: (_, provider) => `已保存的 ${provider} 账户`
  },
  {
    regex: /^Refresh (.+) usage$/,
    replace: (_, provider) => `刷新 ${provider} 使用量`
  },
  {
    regex: /^Updated (\d+)m ago$/,
    replace: (_, n) => `更新于 ${n} 分钟前`
  },
  {
    regex: /^Updated (\d+)h ago$/,
    replace: (_, n) => `更新于 ${n} 小时前`
  },
  {
    regex: /^Updated (\d+)d ago$/,
    replace: (_, n) => `更新于 ${n} 天前`
  },
  {
    regex: /^(.+) · 5h$/,
    replace: (_, name) => `${name} · 5 小时`
  },
  {
    regex: /^(.+) Wk$/,
    replace: (_, name) => `${name} · 每周`
  },
  {
    regex: /^(?![Rr]esets in\s)(.+) 5h$/,
    replace: (_, name) => `${name} · 5 小时`
  },
  {
    regex: /^Resets in (\d+)d (\d+)h$/,
    replace: (_, d, h) => `${d} 天 ${h} 小时后重置`
  },
  {
    regex: /^Resets in (\d+)d$/,
    replace: (_, d) => `${d} 天后重置`
  },
  {
    regex: /^Resets in (\d+)h (\d+)m$/,
    replace: (_, h, m) => `${h} 小时 ${m} 分钟后重置`
  },
  {
    regex: /^Resets in (\d+)h$/,
    replace: (_, h) => `${h} 小时后重置`
  },
  {
    regex: /^Resets in (\d+)m$/,
    replace: (_, m) => `${m} 分钟后重置`
  },
  {
    regex: /^Resets in <1m$/,
    replace: () => '即将重置'
  },
  // Relative timestamps shown in UI badges / history rows
  {
    regex: /^Just now$/i,
    replace: () => '刚刚'
  },
  {
    regex: /^Yesterday$/,
    replace: () => '昨天'
  },
  {
    regex: /^Today$/,
    replace: () => '今天'
  },
  {
    regex: /^(\d+)s ago$/,
    replace: (_, n) => `${n} 秒前`
  },
  {
    regex: /^(\d+)m ago$/,
    replace: (_, n) => `${n} 分钟前`
  },
  {
    regex: /^(\d+)h ago$/,
    replace: (_, n) => `${n} 小时前`
  },
  {
    regex: /^(\d+)d ago$/,
    replace: (_, n) => `${n} 天前`
  },
  {
    regex: /^(\d+)w ago$/,
    replace: (_, n) => `${n} 周前`
  },
  {
    regex: /^(\d+)mo ago$/,
    replace: (_, n) => `${n} 个月前`
  },
  {
    regex: /^(\d+)y ago$/,
    replace: (_, n) => `${n} 年前`
  },
  // A server an already-initialized agent cannot use (MCP settings).
  {
    regex:
      /^(.+) cannot use an (HTTP|SSE) server, so a new chat on (it|them) starts without this server\.$/,
    replace: (_, who, transport, pronoun) =>
      `${who} 无法使用 ${transport} 服务器，因此在${pronoun === 'it' ? '它' : '它们'}上新建的会话不会包含此服务器。`
  },
  {
    regex: /^(\d+) bots$/,
    replace: (_, n) => `${n} 个 bot`
  },
  {
    regex: /^(\d+) providers$/,
    replace: (_, n) => `${n} 个提供商`
  },
  {
    regex: /^(\d+) models?$/,
    replace: (_, n) => `${n} 个模型`
  },
  {
    regex: /^Agent: (.+)$/,
    replace: (_, agent) => `智能体：${agent === 'per account' ? '按账号' : agent}`
  },
  {
    regex: /^Could not change the agent for (.+)$/,
    replace: (_, name) => `无法更改 ${name} 的智能体`
  },
  {
    regex: /^(.+) now runs on (.+)$/,
    replace: (_, name, agent) => `${name} 现在使用 ${agent} 运行`
  },
  // Antigravity usage meter labels, e.g. "Claude / GPT · Weekly".
  {
    regex: /^(.+) · Weekly$/,
    replace: (_, name) => `${name} · 每周`
  },
  {
    regex: /^(.+) · 5-hour$/,
    replace: (_, name) => `${name} · 5 小时`
  },
  {
    regex: /^Found (\d+) models$/,
    replace: (_, n) => `找到 ${n} 个模型`
  },
  {
    regex: /^Start a chat as (.+)$/,
    replace: (_, name) => `以 ${name} 身份开始对话`
  },
  {
    regex: /^Open (.+) folder$/,
    replace: (_, name) => `打开 ${name} 的文件夹`
  },
  {
    regex: /^(.+) settings$/,
    replace: (_, name) => `${name} 设置`
  },
  {
    regex: /^(\d+) bots$/,
    replace: (_, n) => `${n} 个 bot`
  },
  // A bot's one-line summary: engine, memory lines, skills.
  {
    regex:
      /^(ACP agent|OpenCode API) · (\d+) (?:memory lines?|memory line) · (\d+) (?:skills?|skill)$/,
    replace: (_, engine, lines, skills) =>
      `${engine === 'OpenCode API' ? 'OpenCode API' : 'ACP 智能体'} · ${lines} 条记忆 · ${skills} 项技能`
  },
  // The Experimental panel's delete confirm and failure toast
  {
    regex: /^Delete (.+)\? Its SOUL\.md, memory and skills are removed with it\.$/,
    replace: (_, name) => `删除 ${name}？它的 SOUL.md、记忆和技能会一并删除。`
  },
  {
    regex: /^Could not delete (.+)$/,
    replace: (_, name) => `无法删除 ${name}`
  },
  {
    regex: /^Delete (.+)\?$/,
    replace: (_, name) => `删除 ${name}？`
  },
  {
    regex: /^Deleted (.+) and its key$/,
    replace: (_, name) => `已删除 ${name} 及其密钥`
  },
  // A bot's create, save and delete toasts
  {
    regex: /^Created (.+)$/,
    replace: (_, name) => `已创建 ${name}`
  },
  {
    regex: /^Saved (.+)$/,
    replace: (_, name) => `已保存 ${name}`
  },
  {
    regex: /^Deleted (.+)$/,
    replace: (_, name) => `已删除 ${name}`
  },
  // A bot's chats, files and their sizes
  {
    regex: /^(\d+) chats$/,
    replace: (_, n) => `${n} 个聊天`
  },
  {
    regex: /^(\d+) files$/,
    replace: (_, n) => `${n} 个文件`
  },
  {
    regex: /^(\d+) lines$/,
    replace: (_, n) => `${n} 行`
  },
  {
    regex: /^(\d+) MCP servers$/,
    replace: (_, n) => `${n} 个 MCP 服务器`
  },
  // A bot's effective MCP summary (global + private, same-name private wins)
  {
    regex:
      /^Effective MCP: inherits global (\d+) \+ private (\d+)(?: \((\d+) same-name private overrides global\))?$/,
    replace: (_, global, priv, overridden) =>
      `生效 MCP：继承全局 ${global} 个 + 私有 ${priv} 个` +
      (overridden ? `（${overridden} 个同名私有覆盖全局）` : '')
  },
  {
    regex:
      /^Effective MCP: picked global (\d+) \+ private (\d+)(?: \((\d+) same-name private overrides global\))?$/,
    replace: (_, global, priv, overridden) =>
      `生效 MCP：仅勾选全局 ${global} 个 + 私有 ${priv} 个` +
      (overridden ? `（${overridden} 个同名私有覆盖全局）` : '')
  },
  {
    regex: /^(\d+) B$/,
    replace: (_, n) => `${n} 字节`
  },
  {
    regex: /^(\d+) (?:needs|need) you$/,
    replace: (_, n) => `${n} 个需要你`
  },
  // Agent setup status: a detected vendor CLI whose ACP adapter still needs installing.
  {
    regex:
      /^(.+) CLI installed · ACP adapter not installed yet\. Trellis will install the pinned (.+) package in its host cache\.$/,
    replace: (_, agent, pkg) =>
      `已检测到 ${agent} CLI，需要安装 ACP 适配器。Trellis 将在主机缓存中安装固定版本的 ${pkg} 包。`
  },
  {
    regex:
      /^(.+) CLI installed · ACP adapter not installed yet\. Trellis downloads and installs (.+)\.$/,
    replace: (_, agent, adapter) =>
      `已检测到 ${agent} CLI，需要安装 ACP 适配器。Trellis 将下载并安装 ${adapter}。`
  },
  {
    regex:
      /^(.+) CLI installed · ACP adapter not installed yet\. Install the ACP adapter to continue\.$/,
    replace: (_, agent) => `已检测到 ${agent} CLI，需要安装 ACP 适配器后才能继续。`
  },
  {
    regex: /^(.+) CLI installed; the ACP adapter is not ready\.$/,
    replace: (_, agent) => `已检测到 ${agent} CLI，但 ACP 适配器尚未就绪。`
  },
  // Agent settings: updates, profiles, path editor, and removal
  {
    regex: /^Update to (.+)$/,
    replace: (_, version) => `更新至 ${version}`
  },
  {
    regex: /^(.+) path updated$/,
    replace: (_, name) => `已更新 ${name} 路径`
  },
  {
    regex: /^(.+) custom path cleared$/,
    replace: (_, name) => `已清除 ${name} 的自定义路径`
  },
  {
    regex: /^Copied (.+) config JSON$/,
    replace: (_, name) => `已复制 ${name} 的配置 JSON`
  },
  {
    regex: /^(.+) removed$/,
    replace: (_, name) => `已移除 ${name}`
  },
  {
    regex: /^Edit (.+)$/,
    replace: (_, name) => `编辑 ${name}`
  },
  {
    regex:
      /^Remove "(.+)" from Agent chats\? Its saved configuration will be deleted\. This action cannot be undone\.$/,
    replace: (_, name) =>
      `确定从智能体对话中移除“${name}”？其已保存的配置将被删除，此操作无法撤销。`
  },
  {
    regex: /^(\d+) profiles?$/,
    replace: (_, n) => `${n} 个配置文件`
  },
  // Agent settings: in-place install feedback and manual-install guidance.
  {
    regex: /^Trellis will install the pinned (.+) package in its host cache\.$/,
    replace: (_, pkg) => `Trellis 将在主机缓存中安装固定版本的 ${pkg} 包。`
  },
  {
    regex: /^Trellis downloads and installs (.+)\.$/,
    replace: (_, name) => `Trellis 将下载并安装 ${name}。`
  },
  {
    regex: /^Install (.+) from the vendor, then ensure `(.+)` is on your PATH\.$/,
    replace: (_, name, cmd) => `请从官方渠道安装 ${name}，然后确保 \`${cmd}\` 已在 PATH 中。`
  },
  {
    regex: /^(.+) installed$/,
    replace: (_, name) => `${name} 已安装`
  },
  {
    regex: /^Failed to install (.+): (.+)$/,
    replace: (_, name, detail) => `安装 ${name} 失败：${detail}`
  },
  {
    regex: /^Failed to install (.+)$/,
    replace: (_, name) => `安装 ${name} 失败`
  },
  // Provider account rows, usage meters and model setup screens.
  {
    regex: /^(\d+) accounts?$/,
    replace: (_, n) => `${n} 个账号`
  },
  {
    regex: /^(\d+) projects?$/,
    replace: (_, n) => `${n} 个项目`
  },
  {
    regex: /^Checked (\d{1,2}:\d{2}(?:\s?(?:AM|PM))?)$/,
    replace: (_, time) => `已于 ${time} 检查`
  },
  {
    regex: /^Checked ([A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}(?:\s?(?:AM|PM))?)$/,
    replace: (_, time) => `已于 ${time} 检查`
  },
  {
    regex: /^resets now$/,
    replace: () => '即将重置'
  },
  {
    regex: /^resets in (\d+)d (\d+)h$/,
    replace: (_, d, h) => `${d} 天 ${h} 小时后重置`
  },
  {
    regex: /^resets in (\d+)d$/,
    replace: (_, d) => `${d} 天后重置`
  },
  {
    regex: /^resets in (\d+)h (\d+)m$/,
    replace: (_, h, m) => `${h} 小时 ${m} 分钟后重置`
  },
  {
    regex: /^resets in (\d+)h$/,
    replace: (_, h) => `${h} 小时后重置`
  },
  {
    regex: /^resets in (\d+)m$/,
    replace: (_, m) => `${m} 分钟后重置`
  },
  {
    regex: /^Used by: (.+)$/,
    replace: (_, projects) => `使用项目：${projects}`
  },
  {
    regex: /^(.+) · signed out$/,
    replace: (_, plan) => `${plan} · 已退出登录`
  },
  {
    regex: /^(.+) · waiting for browser$/,
    replace: (_, plan) => `${plan} · 正在等待浏览器确认`
  },
  {
    regex: /^(.+) · near the (.+) limit$/,
    replace: (_, plan, window) => `${plan} · 接近 ${window} 限额`
  },
  {
    regex: /^(.+) · limit reached$/,
    replace: (_, plan) => `${plan} · 已达到限额`
  },
  {
    regex: /^(.+) · (\d+) projects?$/,
    replace: (_, plan, count) => `${plan} · ${count} 个项目`
  },
  {
    regex: /^Set up (.+)$/,
    replace: (_, name) => `配置 ${name}`
  },
  {
    regex: /^Starting (.+)$/,
    replace: (_, name) => `正在启动 ${name}`
  },
  {
    regex: /^Sign in to (.+)$/,
    replace: (_, name) => `登录 ${name}`
  },
  {
    regex: /^Finish signing in to (.+) in your browser\.{0,3}…?$/,
    replace: (_, name) => `正在浏览器中完成 ${name} 的登录…`
  },
  {
    regex: /^Runs with (.+) on this server\.$/,
    replace: (_, command) => `在服务器上使用 ${command} 运行。`
  },
  {
    regex: /^Runs with (.+)\.$/,
    replace: (_, command) => `使用 ${command} 运行。`
  },
  {
    regex: /^Chats in projects that use (.+) cannot start until then\.$/,
    replace: (_, account) => `使用 ${account} 的项目中的对话在此之前无法开始。`
  },
  {
    regex: /^(.+) is now the default account$/,
    replace: (_, name) => `${name} 现在是默认账号`
  },
  {
    regex: /^(.+) was removed$/,
    replace: (_, name) => `已移除 ${name}`
  },
  {
    regex: /^(.+) is signed in$/,
    replace: (_, name) => `${name} 已登录`
  },
  {
    regex: /^(.+) is signed out$/,
    replace: (_, name) => `${name} 已退出登录`
  },

  // Wave 2-B: onboarding, settings, dialogs, prompt queue, automation empty state
  {
    regex: /^(\d+) results?$/,
    replace: (_, n) => `${n} 个结果`
  },
  {
    regex: /^No settings match "(.+)"\.$/,
    replace: (_, query) => `没有与“${query}”匹配的设置。`
  },
  {
    regex: /^Continue with (.+)$/,
    replace: (_, name) => `使用 ${name} 继续`
  },
  {
    regex: /^Found (\d+) ready on this computer$/,
    replace: (_, n) => `在这台电脑上找到 ${n} 个就绪的智能体`
  },
  {
    regex: /^Show all (\d+) agents$/,
    replace: (_, n) => `显示全部 ${n} 个智能体`
  },
  {
    regex: /^Profiles · (\d+) · (\d+) on$/,
    replace: (_, total, on) => `配置文件 · ${total} · ${on} 个开启`
  },
  {
    regex: /^Updated (.+)$/,
    replace: (_, name) => `已更新 ${name}`
  },
  {
    regex: /^No agents match "(.+)"\.$/,
    replace: (_, query) => `没有与“${query}”匹配的智能体。`
  },
  {
    regex: /^No skills match "(.+)"\.$/,
    replace: (_, query) => `没有与“${query}”匹配的技能。`
  },
  {
    regex: /^Could not open (.+)$/,
    replace: (_, name) => `无法打开 ${name}`
  },
  {
    regex: /^Could not show (.+)$/,
    replace: (_, name) => `无法显示 ${name}`
  },
  {
    regex:
      /^Automations are built in chat\. Ask an agent, for example: "(.*)"\. It shows up here for you to review and approve\.$/,
    replace: (_, example) =>
      `自动化在对话中创建。向智能体提出需求，例如：“${example}”。创建后会显示在这里供你审核和批准。`
  },
  {
    regex: /^Steer: (.+)$/,
    replace: (_, summary) => `立即插队发送：${summary}`
  },
  {
    regex: /^Remove from queue: (.+)$/,
    replace: (_, summary) => `从队列移除：${summary}`
  },
  {
    regex: /^Reorder: (.+)$/,
    replace: (_, summary) => `调整顺序：${summary}`
  },
  {
    regex: /^Moved to place (\d+) of (\d+)$/,
    replace: (_, to, count) => `已移至第 ${to} 位，共 ${count} 项`
  },
  {
    regex: /^Copy (.+) to clipboard$/,
    replace: (_, name) => `复制 ${name} 到剪贴板`
  },
  {
    regex: /^(.+) Paste the copied report into the issue in your browser\.$/,
    replace: (_, cause) => `${cause} 请将复制的报告粘贴到浏览器中的议题里。`
  },
  {
    regex: /^(.+) The browser could not be opened — paste the report into a new GitHub issue\.$/,
    replace: (_, cause) => `${cause} 无法打开浏览器——请将报告粘贴到新的 GitHub 议题中。`
  },
  {
    regex: /^(.+) Select and copy the preview text, then paste it into a new GitHub issue\.$/,
    replace: (_, cause) => `${cause} 请选择并复制预览文本，然后粘贴到新的 GitHub 议题中。`
  },

  // Wave 2-B: Git action toasts
  {
    regex: /^Failed to stage: (.+)$/,
    replace: (_, detail) => `暂存失败：${detail}`
  },
  {
    regex: /^Failed to unstage: (.+)$/,
    replace: (_, detail) => `取消暂存失败：${detail}`
  },
  {
    regex: /^Failed to stage hunk: (.+)$/,
    replace: (_, detail) => `暂存代码块失败：${detail}`
  },
  {
    regex: /^Failed to unstage hunk: (.+)$/,
    replace: (_, detail) => `取消暂存代码块失败：${detail}`
  },
  {
    regex: /^Failed to discard changes: (.+)$/,
    replace: (_, detail) => `放弃更改失败：${detail}`
  },
  {
    regex: /^Failed to commit: (.+)$/,
    replace: (_, detail) => `提交失败：${detail}`
  },
  {
    regex: /^Failed to push: (.+)$/,
    replace: (_, detail) => `推送失败：${detail}`
  },
  {
    regex: /^Failed to switch branch: (.+)$/,
    replace: (_, detail) => `切换分支失败：${detail}`
  },
  {
    regex: /^Failed to create branch: (.+)$/,
    replace: (_, detail) => `创建分支失败：${detail}`
  },
  {
    regex: /^Failed to stash changes: (.+)$/,
    replace: (_, detail) => `贮藏更改失败：${detail}`
  },
  {
    regex: /^Failed to apply stash: (.+)$/,
    replace: (_, detail) => `应用贮藏失败：${detail}`
  },
  {
    regex: /^Failed to pop stash: (.+)$/,
    replace: (_, detail) => `弹出贮藏失败：${detail}`
  },
  {
    regex: /^Failed to drop stash: (.+)$/,
    replace: (_, detail) => `删除贮藏失败：${detail}`
  },
  {
    regex: /^Switched to branch (.+), but changes were left in stash@\{0\} due to conflicts$/,
    replace: (_, name) => `已切换到分支 ${name}，但因冲突更改仍保留在 stash@{0} 中`
  },
  {
    regex: /^Switched to branch (.+) and reapplied changes$/,
    replace: (_, name) => `已切换到分支 ${name} 并重新应用更改`
  },
  {
    regex: /^Switched to branch (.+) \(changes carried over\)$/,
    replace: (_, name) => `已切换到分支 ${name}（更改已带入）`
  },
  {
    regex: /^Switched to branch (.+)$/,
    replace: (_, name) => `已切换到分支 ${name}`
  },
  {
    regex: /^Created and switched to branch (.+)$/,
    replace: (_, name) => `已创建并切换到分支 ${name}`
  },
  {
    regex: /^Stash@\{(\d+)\} applied$/,
    replace: (_, index) => `已应用 Stash@{${index}}`
  },
  {
    regex: /^Stash@\{(\d+)\} popped$/,
    replace: (_, index) => `已弹出 Stash@{${index}}`
  },
  {
    regex: /^Stash@\{(\d+)\} dropped$/,
    replace: (_, index) => `已删除 Stash@{${index}}`
  },
  {
    regex:
      /^The staged diff is too large to generate safely \((\d[\d,]*) characters; limit (\d[\d,]*)\)$/,
    replace: (_, size, limit) => `暂存的差异过大，无法安全生成（${size} 个字符；上限 ${limit}）`
  },
  // Context usage popover & telemetry metrics
  {
    regex: /^(\d+(?:\.\d+)?)% used$/,
    replace: (_, percent) => `已用 ${percent}%`
  },
  {
    regex: /^Nearing the limit · (\d+(?:[.,]\d+)?\s*(?:[KMBTkmbt]|万|亿)?) left$/,
    replace: (_, count) => `接近上限 · 剩余 ${count}`
  },
  {
    regex: /^(\d+(?:[.,]\d+)?\s*(?:[KMBTkmbt]|万|亿)?) left$/,
    replace: (_, count) => `剩余 ${count}`
  },
  {
    regex: /^Context (\d+)%, (.+) of (.+) tokens(, nearing the limit)?$/,
    replace: (_, percent, used, size, warning) =>
      `上下文 ${percent}%，已用 ${used} / ${size} Token${warning ? '，接近上限' : ''}`
  },
  {
    regex: /^Token distribution, (.+) total$/,
    replace: (_, total) => `Token 分布，共 ${total}`
  },
  {
    regex: /^(\d+(?:\.\d+)?) tok\/s$/,
    replace: (_, rate) => `${rate} Token/秒`
  },
  {
    regex: /^(\d+)m (\d+(?:\.\d+)?)s$/,
    replace: (_, m, s) => `${m}分${s}秒`
  },
  {
    regex: /^(\d+(?:\.\d+)?)s$/,
    replace: (_, s) => `${s}秒`
  },
  {
    regex: /^(.+) cached$/,
    replace: (_, count) => `已缓存 ${count}`
  },
  // Bot avatar picker & connectors dynamic labels
  {
    regex: /^Choose character (.+)$/,
    replace: (_, name) => `选择造型 ${name}`
  },
  {
    regex: /^Connectors, (\d+) on$/,
    replace: (_, n) => `连接器，已开启 ${n} 个`
  },
  {
    regex: /^(\d+) on$/,
    replace: (_, n) => `已开启 ${n} 个`
  }
]
