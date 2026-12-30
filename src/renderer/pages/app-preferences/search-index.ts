import { BROWSER_ANCHORS } from '@/components/settings/browser-policy-copy'
import { COMU_ANCHORS } from '@/components/settings/ComuPolicySettings'
import { rowId } from '@/components/settings/row-id'
import { TROUPE_MCP_ANCHORS } from '@/components/settings/troupe-mcp/troupe-mcp-copy'
import { isTranslucentRailSupported } from '@/hooks/use-translucent-rail'
import { translateText } from '@/lib/i18n'
import type { SettingsSearchEntry } from '@/lib/settings-search'
import { isTauriContext } from '@/lib/tauri-runtime'
import type { AppLanguage } from '@/types/settings'

// Rows that exist on one runtime only: the updater is desktop-only (issue
// #843), the Trellis browser (Open links in) is desktop-only, and the server
// form is web-only (gh-1105).
const DESKTOP_ONLY_ANCHORS = new Set([
  rowId('link-open-mode'),
  rowId('check-updates'),
  rowId('auto-update'),
  rowId('release-channel')
])
const WEB_ONLY_ANCHORS = new Set([
  rowId('server-qr'),
  rowId('tunnel-address'),
  rowId('server-config'),
  rowId('server-version')
])

const APP_PREF_SEARCH_INDEX: SettingsSearchEntry[] = [
  // External MCP access (Trellis MCP)
  {
    categoryId: 'troupe-mcp',
    label: 'Let other AI apps use Trellis',
    description: 'Turn Trellis MCP on so Claude Code, Cursor or ChatGPT can start and watch chats.',
    keywords: [
      'troupe mcp',
      'trellis mcp',
      'external mcp',
      'external mcp access',
      '对外 mcp 接入',
      'mcp',
      'connector',
      'claude code',
      'cursor',
      'chatgpt',
      'codex',
      'external ai',
      'remote control'
    ],
    anchorId: rowId(TROUPE_MCP_ANCHORS.enabled)
  },
  {
    categoryId: 'troupe-mcp',
    label: 'Let connected AI answer permission requests',
    description: 'A connected AI can approve edits and commands for you.',
    keywords: ['troupe mcp', 'approval', 'permission', 'approve', 'external ai'],
    anchorId: rowId(TROUPE_MCP_ANCHORS.approvals)
  },
  {
    categoryId: 'troupe-mcp',
    label: 'Connected AI',
    description: 'Which AI apps used Trellis MCP, and what they did.',
    keywords: ['troupe mcp', 'connected', 'clients', 'activity', 'who is connected'],
    anchorId: TROUPE_MCP_ANCHORS.clients
  },
  {
    categoryId: 'troupe-mcp',
    label: 'Connect your AI',
    description: 'One prompt that connects any AI app to Trellis.',
    keywords: ['troupe mcp', 'connect', 'prompt', 'setup', 'helper', 'url'],
    anchorId: TROUPE_MCP_ANCHORS.connect
  },
  // Preferences
  {
    categoryId: 'preferences',
    label: 'Language',
    description: 'Choose the display language for the Trellis interface.',
    keywords: [
      'language',
      'locale',
      'english',
      'chinese',
      'i18n',
      '语言',
      '中文',
      '简体中文',
      '英文',
      '英语'
    ],
    anchorId: rowId('app-language')
  },
  {
    categoryId: 'preferences',
    label: 'Theme',
    description: 'Pick the colors for the whole app.',
    keywords: ['theme', 'color theme', 'dark', 'light', 'appearance', 'colors'],
    anchorId: rowId('color-theme')
  },
  {
    categoryId: 'preferences',
    label: 'Interface zoom',
    description: 'Make everything larger or smaller (50–300%).',
    keywords: ['ui zoom', 'zoom', 'interface scale', 'window zoom', 'magnify'],
    anchorId: rowId('ui-zoom')
  },
  {
    categoryId: 'preferences',
    label: 'Translucent sidebar',
    description: 'Show the desktop through the project sidebar (macOS).',
    keywords: ['translucent', 'transparent', 'vibrancy', 'glass', 'blur', 'sidebar', 'appearance'],
    anchorId: rowId('translucent-rail')
  },
  {
    categoryId: 'preferences',
    label: 'Notify when a terminal agent finishes',
    description: 'Notify when a long-running terminal tab goes quiet.',
    keywords: ['notification', 'terminal', 'idle', 'agent'],
    anchorId: rowId('notify-terminal-idle')
  },
  {
    categoryId: 'preferences',
    label: 'Notify when an agent chat turn finishes',
    description: 'Notify when an agent chat turn ends and nothing is queued.',
    keywords: ['notification', 'chat', 'finished', 'agent'],
    anchorId: rowId('notify-turn-finished')
  },
  {
    categoryId: 'preferences',
    label: 'Notify when an agent chat needs you',
    description: 'Notify when an agent waits for your approval or an answer.',
    keywords: ['notification', 'approval', 'permission', 'question'],
    anchorId: rowId('notify-needs-you')
  },
  {
    categoryId: 'preferences',
    label: 'Open links in',
    description: 'Where links in chats, terminals, Markdown and files open.',
    keywords: ['url', 'links', 'browser', 'open', 'default browser'],
    anchorId: rowId('link-open-mode')
  },
  {
    categoryId: 'preferences',
    label: 'Auto save',
    description: 'Save editor files after you stop typing, and how soon.',
    keywords: ['editor', 'autosave', 'auto save', 'save', 'delay', 'timeout'],
    anchorId: rowId('editor-auto-save')
  },
  {
    categoryId: 'preferences',
    label: 'Default project color',
    description: 'New projects start with this color.',
    keywords: ['theme', 'appearance', 'color', 'new project'],
    anchorId: rowId('default-project-color')
  },
  {
    categoryId: 'preferences',
    label: 'Text sizes',
    description: 'Per-area text size for chat, explorer, editor and sidebar.',
    keywords: ['font', 'font size', 'zoom', 'ctrl wheel', 'chat', 'explorer', 'editor', 'sidebar'],
    anchorId: rowId('chat-font-size')
  },
  // Terminal
  {
    categoryId: 'terminal',
    label: 'Font size',
    description: 'Terminal text size.',
    keywords: ['text size', 'zoom'],
    anchorId: rowId('terminal-font-size')
  },
  {
    categoryId: 'terminal',
    label: 'Default shell',
    description: 'Set the default shell for new terminals.',
    keywords: ['bash', 'zsh', 'powershell', 'fish'],
    anchorId: rowId('default-shell')
  },
  {
    categoryId: 'terminal',
    label: 'Screen reader mode',
    description: 'Make terminal output readable by screen readers.',
    keywords: ['accessibility', 'a11y', 'talkback', 'voiceover', 'nvda'],
    anchorId: rowId('terminal-screen-reader-mode')
  },
  {
    categoryId: 'terminal',
    label: 'Renderer',
    description: 'GPU-accelerated rendering for terminal output.',
    keywords: ['webgl', 'dom', 'gpu'],
    anchorId: rowId('terminal-renderer')
  },
  {
    categoryId: 'terminal',
    label: 'Scrollback',
    description: 'Number of lines to keep in terminal history.',
    keywords: ['history', 'lines', 'memory', 'buffer'],
    anchorId: rowId('terminal-scrollback')
  },
  {
    categoryId: 'terminal',
    label: 'Automatic completion refresh',
    description: 'Updates command suggestions while you type.',
    keywords: ['completion', 'suggestions', 'tab', 'autocomplete'],
    anchorId: rowId('terminal-automatic-completion-refresh')
  },
  {
    categoryId: 'terminal',
    label: 'Terminal profiles',
    description: 'Save a shell with arguments, start folder and environment variables.',
    keywords: [
      'profile',
      'profiles',
      '配置文件',
      '终端配置文件',
      'preset',
      'shell',
      'env',
      'environment',
      'cwd',
      'folder',
      'arguments'
    ],
    anchorId: rowId('terminal-profiles')
  },
  // Agents
  {
    categoryId: 'provider',
    label: 'Accounts',
    description: 'Add accounts, sign in, and choose the default account for each agent.',
    keywords: [
      'provider',
      'account',
      'claude',
      'codex',
      'antigravity',
      'login',
      'sign in',
      'subscription',
      'switch'
    ]
  },
  {
    categoryId: 'provider',
    label: 'Usage and limits',
    description: 'See how much of each limit every account has used.',
    keywords: ['usage', 'limit', 'rate limit', 'quota', 'reset']
  },
  {
    categoryId: 'model-pools',
    label: '路由池',
    description: 'Create custom routing pools, order priority slots and manage shared cooldowns.',
    keywords: [
      'model pool',
      'routing pool',
      '路由池',
      '自动路由',
      'cooldown',
      '冷却',
      'failover',
      'priority',
      'require confirm'
    ]
  },
  {
    categoryId: 'ai-agents',
    label: 'Available agents',
    description: 'View ACP agent availability and warm/auth status.',
    keywords: ['acp', 'agent', 'coding assistant'],
    anchorId: 'settings-available-agents'
  },
  {
    categoryId: 'ai-agents',
    label: 'Close idle chats after',
    description: 'How long a chat stays open after you leave it.',
    keywords: ['timeout', 'session closed', 'idle', 'keep idle chats', 'leave chat'],
    anchorId: rowId('agent-idle-window')
  },
  {
    categoryId: 'ai-agents',
    label: 'Suggest automations from repeated chats',
    description: 'Offer to schedule something you ask on several days.',
    keywords: ['automation', 'schedule', 'repeat', 'suggestion', 'recurring'],
    anchorId: rowId('suggest-automations')
  },
  {
    categoryId: 'ai-agents',
    label: 'If an answer goes quiet',
    description: 'Cancel an answer that stops sending updates.',
    keywords: ['timeout', 'idle', 'silent', 'turn'],
    anchorId: rowId('acp-turn-idle-timeout')
  },
  {
    categoryId: 'ai-agents',
    label: 'Longest one answer',
    description: 'Stop an answer that is still writing.',
    keywords: ['timeout', 'turn', 'long answer'],
    anchorId: rowId('acp-turn-timeout')
  },
  {
    categoryId: 'ai-agents',
    label: 'Start a new chat',
    description: 'How long to wait for an agent to start.',
    keywords: ['timeout', 'new chat', 'start'],
    anchorId: rowId('acp-session-new-timeout')
  },
  {
    categoryId: 'ai-agents',
    label: 'Open a saved chat',
    description: 'How long to wait to open a saved chat.',
    keywords: ['timeout', 'resume', 'reopen', 'history'],
    anchorId: rowId('acp-session-reopen-timeout')
  },
  {
    categoryId: 'subagents',
    label: 'Let agents start other agents',
    description: 'An agent chat can hand parts of a task to your other installed agents.',
    keywords: [
      'subagent',
      'sub-agent',
      'delegate',
      'orchestrator',
      'codex',
      'gemini',
      'child agent'
    ],
    anchorId: rowId('subagent-enabled')
  },
  {
    categoryId: 'subagents',
    label: 'Max running sub-agents',
    description: 'Per chat. Extra starts are refused until one finishes.',
    keywords: ['subagent', 'sub-agent', 'limit', 'parallel', 'capacity'],
    anchorId: rowId('subagent-max-running')
  },
  {
    categoryId: 'subagents',
    label: 'Max depth',
    description: 'How many levels of sub-agents can start their own sub-agents.',
    keywords: ['subagent', 'sub-agent', 'depth', 'nesting', 'levels'],
    anchorId: rowId('subagent-max-depth')
  },
  {
    categoryId: 'subagents',
    label: 'Sub-agent profiles',
    description: 'Each profile runs one agent with its own model, thinking level, mode and note.',
    keywords: ['subagent', 'sub-agent', 'profile', 'model', 'thinking', 'effort', 'mode', 'note'],
    anchorId: rowId('subagent-profiles')
  },
  {
    categoryId: 'subagents',
    label: 'Sub-agent approvals',
    description: 'Answer permission prompts in the chat, or let Trellis allow them.',
    keywords: ['subagent', 'sub-agent', 'approvals', 'allow', 'bypass', 'permissions', 'auto'],
    anchorId: rowId('subagent-profiles')
  },
  {
    categoryId: 'skills',
    label: 'Skills',
    description: 'See skills installed for every project and for the open project.',
    keywords: ['skill', 'agents', 'SKILL.md', 'slash']
  },
  {
    categoryId: 'mcp-servers',
    label: 'MCP tools',
    description: 'Manage global stdio, HTTP, and SSE servers, or browse the MCP catalog.',
    keywords: [
      'mcp',
      'mcp servers',
      'mcp tools',
      'MCP 工具',
      'MCP 服务器',
      'model context protocol',
      'stdio',
      'http',
      'sse',
      'catalog',
      'registry',
      'browse',
      'discover',
      'marketplace',
      'connector'
    ]
  },
  {
    categoryId: 'controls',
    label: 'Shared agent profile',
    description: 'Keep agent logins between chats, in every project.',
    keywords: [
      'controls',
      'permissions',
      '操控与权限',
      '浏览器',
      'browser',
      'profile',
      'cookies',
      'login',
      'sign in',
      'incognito',
      'logged out'
    ],
    anchorId: BROWSER_ANCHORS.appProfile
  },
  {
    categoryId: 'controls',
    label: 'Ask before opening new sites',
    description: 'Off: agents open public sites and devices on your local network without asking.',
    keywords: [
      'controls',
      'permissions',
      '操控与权限',
      '浏览器',
      'browser',
      'site',
      'website',
      'open',
      'navigate',
      'prompt',
      'ask',
      'allow',
      'local network',
      'lan',
      'device',
      'automation'
    ],
    anchorId: BROWSER_ANCHORS.appSitePrompt
  },
  {
    categoryId: 'controls',
    label: 'Ask before an agent submits a password',
    description: 'Have agents ask you before they sign in to a site.',
    keywords: ['browser', '浏览器', 'password', 'sign in', 'login', 'prompt', 'ask', 'automation'],
    anchorId: BROWSER_ANCHORS.appPasswordPrompt
  },
  {
    categoryId: 'controls',
    label: 'Clear agent profile',
    description: 'Delete the shared agent profile logins and site data.',
    keywords: ['browser', '浏览器', 'cookies', 'sign out', 'logins', 'wipe', 'reset'],
    anchorId: BROWSER_ANCHORS.appClear
  },
  {
    categoryId: 'controls',
    label: 'Pre-approved actions in every project',
    description: 'Actions agents may take on the shared agent profile without asking.',
    keywords: ['browser', '浏览器', 'upload', 'download', 'approve', 'automation'],
    anchorId: BROWSER_ANCHORS.appPreapprovals
  },
  {
    categoryId: 'controls',
    label: 'Enable Computer Use (Trellis Comu)',
    description: 'Let agents inspect and operate native desktop apps on this machine.',
    keywords: [
      'controls',
      'permissions',
      '操控与权限',
      '计算机操控',
      'comu',
      'computer use',
      'desktop',
      'native apps',
      'automation',
      'os permissions',
      'screen recording'
    ],
    anchorId: COMU_ANCHORS.appEnabled
  },
  {
    categoryId: 'controls',
    label: 'Show virtual agent cursor',
    description: 'Draw a click-through agent cursor badge while an agent drives desktop apps.',
    keywords: ['comu', 'computer use', '计算机操控', 'cursor', 'overlay', 'badge', 'pointer'],
    anchorId: COMU_ANCHORS.appCursor
  },
  {
    categoryId: 'controls',
    label: 'Show screen-edge indicator',
    description: 'Glow around the screen edges while an agent uses this computer.',
    keywords: [
      'comu',
      'computer use',
      '计算机操控',
      'screen',
      'edge',
      'glow',
      'border',
      'remote',
      'indicator'
    ],
    anchorId: COMU_ANCHORS.appScreenIndicator
  },
  {
    categoryId: 'controls',
    label: 'Allowed apps in every project',
    description: 'Desktop apps agents may operate across all projects without asking.',
    keywords: ['comu', 'computer use', '计算机操控', 'allowed apps', 'allowlist', 'bundle id'],
    anchorId: COMU_ANCHORS.appAllowedApps
  },
  {
    categoryId: 'usage',
    label: 'Usage analytics',
    description:
      'Historical token consumption, cache hit rate, daily intensity, and estimated cost across accounts.',
    keywords: [
      'usage',
      'usage analytics',
      'token',
      'tokens',
      'cost',
      'spend',
      'cache',
      'heatmap',
      'analytics',
      'billing',
      '用量',
      '用量监控',
      '消耗',
      '费用',
      '成本',
      '缓存',
      '热力图'
    ],
    anchorId: rowId('usage-analytics')
  },
  // App
  {
    categoryId: 'shortcuts',
    label: 'Keyboard shortcuts',
    description: 'Customize keyboard shortcuts to match your workflow.',
    keywords: ['hotkeys', 'bindings', 'keybindings']
  },
  {
    categoryId: 'experimental',
    label: 'Turbo Computer Use',
    description:
      'Speed up desktop control with action auto-receipts, compact UIA trees, and robust batched waits.',
    keywords: [
      'turbo',
      'turbo comu',
      'turbo mode',
      'computer use',
      'comu',
      'uia',
      'batch',
      'experimental',
      'desktop',
      '极速桌面操控',
      '计算机操控',
      '实验'
    ],
    anchorId: rowId('turbo-comu')
  },
  // The page, not its rows: whether a row shows depends on what this server offers.
  {
    categoryId: 'experimental',
    label: 'Experimental',
    description: 'Early clients and features to try on this device, such as the Rune client.',
    keywords: ['rune', 'experimental', 'beta', 'preview', 'new client', 'classic']
  },
  {
    categoryId: 'about',
    label: 'Check for updates',
    description: 'Your Trellis version, and a check for a newer one.',
    keywords: ['version', 'upgrade', 'update', 'about'],
    anchorId: rowId('check-updates')
  },
  {
    categoryId: 'about',
    label: 'Release channel',
    description: 'Choose the Stable or Nightly update track.',
    keywords: ['nightly', 'stable', 'prerelease', 'beta', 'channel'],
    anchorId: rowId('release-channel')
  },
  {
    categoryId: 'about',
    label: 'Check for updates automatically',
    description: 'Automatically check for updates.',
    keywords: ['automatic', 'version', 'auto-update'],
    anchorId: rowId('auto-update')
  },
  {
    categoryId: 'about',
    label: 'Connect another device',
    description: 'Scan a QR code to open this Trellis server on a phone or tablet.',
    keywords: ['qr', 'qrcode', 'barcode', 'phone', 'mobile', 'tablet', 'scan', 'connect', 'link'],
    anchorId: rowId('server-qr')
  },
  {
    categoryId: 'about',
    label: 'Tunnel address',
    description: 'Choose a quick tunnel, named Cloudflare tunnel or your own HTTPS URL.',
    keywords: ['remote', 'stable', 'hostname', 'cloudflare', 'tunnel', 'url'],
    anchorId: rowId('tunnel-address')
  },
  {
    categoryId: 'about',
    label: 'Server',
    description: 'Address, port and update channel for this Trellis server.',
    keywords: ['server', 'address', 'port', 'host', 'bind', 'remote', 'restart'],
    anchorId: rowId('server-config')
  },
  {
    categoryId: 'about',
    label: 'Server version',
    description: 'The web client updates together with the termul-server.',
    keywords: ['version', 'upgrade', 'server'],
    anchorId: rowId('server-version')
  },
  {
    categoryId: 'about',
    label: 'Report a bug',
    description: 'File an issue with a redacted diagnostics bundle.',
    keywords: ['bug', 'issue', 'report', 'feedback'],
    anchorId: rowId('report-bug')
  },
  {
    categoryId: 'about',
    label: 'Logs',
    description: 'Export or copy application logs to troubleshoot issues.',
    keywords: ['logs', 'export', 'troubleshoot', 'debug', 'diagnostics'],
    anchorId: rowId('application-log')
  },
  {
    categoryId: 'about',
    label: 'Reset all settings',
    description: 'Restore all settings to their default values.',
    keywords: ['restore', 'defaults', 'clear'],
    anchorId: rowId('reset-settings')
  }
]

/** Search entries for the current runtime and display language. */
export function appPrefSearchIndex(
  language: AppLanguage = 'en',
  options?: { showExperimental?: boolean }
): SettingsSearchEntry[] {
  const isDesktop = isTauriContext()
  const hidden = isDesktop ? WEB_ONLY_ANCHORS : DESKTOP_ONLY_ANCHORS
  const showExperimental = options?.showExperimental ?? true
  // The translucent sidebar row renders on macOS desktop only.
  const translucentHidden = !isTranslucentRailSupported()
  const visible = APP_PREF_SEARCH_INDEX.filter((entry) => {
    if (!showExperimental && entry.categoryId === 'experimental') return false
    if (entry.anchorId && hidden.has(entry.anchorId)) return false
    if (translucentHidden && entry.anchorId === rowId('translucent-rail')) return false
    return true
  })

  if (language === 'en') return visible

  return visible.map((entry) => ({
    ...entry,
    label: translateText(entry.label, language),
    description: entry.description ? translateText(entry.description, language) : undefined,
    // Keep original English terms in keywords so bilingual search works seamlessly.
    keywords: [
      ...(entry.keywords ?? []),
      entry.label,
      ...(entry.description ? [entry.description] : [])
    ]
  }))
}
