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
    replace: (_, project) => `在 ${project} 中要做些什么？`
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
    replace: (_, n) => `${n} 个机器人`
  },
  {
    regex: /^(\d+) providers$/,
    replace: (_, n) => `${n} 个提供商`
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
    replace: (_, n) => `${n} 个机器人`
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
  {
    regex: /^(\d+) B$/,
    replace: (_, n) => `${n} 字节`
  },
  {
    regex: /^(\d+) (?:needs|need) you$/,
    replace: (_, n) => `${n} 个需要你`
  }
]
