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
  }
]
