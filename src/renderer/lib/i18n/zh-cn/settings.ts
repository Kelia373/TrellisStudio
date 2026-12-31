/**
 * Simplified Chinese translations for App Preferences, Appearance/Language,
 * Notifications, Links, Editor, Terminal, Profiles, Agents, and Accounts.
 */
export const ZH_CN_SETTINGS: Record<string, string> = {
  // Top-level & navigation
  Preferences: '偏好设置',
  Settings: '设置',
  'App Preferences': '应用偏好设置',
  'Project settings': '项目设置',
  'Project Settings': '项目设置',
  'Settings pages': '设置页面',
  'Back to app': '返回应用',
  'Search settings': '搜索设置',
  'Search settings…': '搜索设置…',
  'Clear search': '清除搜索',
  'Clear text': '清除文本',
  Close: '关闭',
  Cancel: '取消',
  Save: '保存',
  'Save changes': '保存更改',
  'Discard changes': '放弃更改',
  Discard: '放弃',
  Leave: '离开',
  Reset: '重置',
  'Reset all': '全部重置',
  'Reset all settings': '重置所有设置',
  'Reset all settings?': '重置所有设置？',
  'Reset settings': '重置设置',
  'Reset all shortcuts': '重置所有快捷键',
  'Reset all shortcuts?': '重置所有快捷键？',
  'Reset shortcuts': '重置快捷键',
  'Reset to default': '恢复默认',
  'Reset to 100%': '重置为 100%',
  'Unsaved changes': '未保存的更改',
  'Unsaved Changes': '未保存的更改',
  'No unsaved changes': '没有未保存的更改',
  'Save or discard your changes first.': '请先保存或放弃更改。',
  'Project was removed, settings closed.': '项目已被移除，设置已关闭。',
  'Every setting goes back to its default, including keyboard shortcuts. Terminal profiles stay. You cannot undo this.':
    '所有设置将恢复为默认值（包括快捷键）。终端配置文件将被保留。此操作无法撤销。',
  'Every keyboard shortcut goes back to its default keys. You cannot undo this.':
    '所有快捷键都将恢复为默认按键绑定。此操作无法撤销。',
  'Restore all preferences and shortcuts to defaults.': '将所有偏好设置和快捷键恢复为默认值。',
  'Restore all settings to their default values.': '将所有设置恢复为默认值。',

  // Category groups & labels
  Terminal: '终端',
  Profiles: '配置文件',
  Agents: '智能体',
  Accounts: '账号',
  'Sub-agents': '子智能体',
  Skills: '技能',
  'MCP servers': 'MCP 服务器',
  'MCP tools': 'MCP 工具',
  Browser: '浏览器',
  'Computer Use': '计算机操控',
  'Controls & permissions': '操控与权限',
  Usage: '用量监控',
  'Usage analytics': '用量监控',
  App: '应用',
  'Trellis MCP': 'Trellis MCP',
  'External MCP access': '对外 MCP 接入',
  'Keyboard shortcuts': '快捷键',
  Experimental: '实验性功能',
  About: '关于',
  General: '常规',
  Project: '项目',
  Shell: 'Shell',
  'Environment variables': '环境变量',
  'Worktree symlinks': '工作树符号链接',
  Worktrees: '工作树',

  // Category descriptions
  'How Trellis looks, when it notifies you, where links open and how files save.':
    '设置 Trellis 的外观、语言、通知时机、链接打开方式以及文件保存方式。',
  'How terminals draw text, and what new terminals start with.':
    '配置终端渲染文本的方式以及新建终端时的默认设置。',
  'How terminals draw text, default shell, saved profiles, and advanced options.':
    '配置终端字号与预览、默认 Shell、已保存配置文件及高级选项。',
  'Saved terminals with their own shell, arguments, folder and variables. Open one from the command palette.':
    '保存带有自定义 Shell、参数、起始目录和环境变量的终端配置，可从命令面板快速打开。',
  'The accounts that agent chats use, and how much of each limit is used.':
    '管理智能体对话使用的账号以及各配额的使用情况。',
  'The agents Trellis can start, and how long their chats may run.':
    '管理 Trellis 可启动的智能体及其对话运行时间限制。',
  'Agents your chats can hand work to, and what each one runs with.':
    '配置对话可委派任务的子智能体及其运行参数。',
  'Skills in your home folder and in the open project. The slash menu uses this list.':
    '查看主目录和当前打开项目中的技能列表，斜杠命令菜单将使用此列表。',
  'Servers that new agent chats can use. Each enabled server is offered when a chat starts.':
    '管理可供新智能体对话使用的 MCP 服务器。已启用的服务器会在对话开始时提供。',
  'External MCP servers and tools that new agent chats can call.':
    '管理可供智能体对话调用的外部 MCP 工具与服务器，启用后将在新对话中自动挂载。',
  'Which sites agents may browse without asking, and whether they keep logins between chats.':
    '设置智能体无需询问即可访问的网站，以及是否在对话间保留登录状态。',
  'Which desktop apps agents may operate on this machine, virtual cursor settings, and OS permissions.':
    '管理智能体可在本机操控的桌面应用、虚拟光标设置及系统权限。',
  'Browser and desktop control rules, allowed sites and apps, and approval prompts.':
    '统一管理智能体操控浏览器与桌面应用的白名单、登录态及审批规则。',
  'Historical token consumption, cache efficiency, and estimated cost across accounts.':
    '跨账号与供应商的历史 Token 消耗、缓存效率与成本估算分析。',
  'Historical token consumption, cache hit rate, daily intensity, and estimated cost across accounts.':
    '查看跨账号与供应商的历史 Token 消耗、缓存命中率、每日强度与成本估算。',
  'Let other AI apps, such as Claude Code, Cursor or ChatGPT, start and watch chats in Trellis. See which AI is connected and what it did.':
    '允许其他 AI 应用（如 Claude Code、Cursor 或 ChatGPT）在 Trellis 中发起并查看对话，并追踪已连接的 AI 及其操作。',
  'Expose Trellis as an MCP server so external AI apps like Claude Code, Cursor, or ChatGPT can connect and drive chats.':
    '将 Trellis 对外暴露为 MCP 服务，让 Claude Code、Cursor 或 ChatGPT 等外部 AI 客户端连入并操控对话。',
  'Select a shortcut, then press the new keys. Esc cancels.':
    '选择一个快捷键，然后按下新的组合键。按 Esc 取消。',
  'Early clients and features to try on this device.': '可在此设备上抢先体验的早期客户端与功能。',
  'Early clients and features to try on this device, such as the Rune client.':
    '可在此设备上抢先体验的早期客户端与功能（例如 Rune 客户端）。',
  'Your version, how Trellis updates, logs for bug reports, and a full reset.':
    '查看当前版本、更新方式、问题诊断日志以及重置所有设置。',
  'This Trellis server, logs for bug reports, and a full reset.':
    '管理此 Trellis 服务器、问题诊断日志以及重置所有设置。',

  // Preferences -> Appearance & Language
  Appearance: '外观',
  'Theme, interface zoom, and window chrome.': '主题、界面语言、缩放比例与窗口外观。',
  Language: '语言',
  'Display language': '界面语言',
  'Choose the display language for the Trellis interface.': '选择 Trellis 界面的显示语言。',
  Theme: '主题',
  'Change theme': '更改主题',
  Done: '完成',
  All: '全部',
  'Theme appearance': '主题明暗模式',
  'Pick the colors for the whole app.': '为整个应用选择配色主题。',
  'Interface zoom': '界面缩放',
  'Make everything larger or smaller (50–300%).': '放大或缩小整个界面（50%–300%）。',
  'Decrease interface zoom': '缩小界面',
  'Increase interface zoom': '放大界面',
  'Translucent sidebar': '半透明侧边栏',
  'Show the desktop through the project sidebar (macOS).': '在项目侧边栏中透出桌面背景（macOS）。',
  'Show the desktop through the project sidebar, like Finder. Chats, terminals and editors stay solid.':
    '像访达一样让项目侧边栏呈现半透明毛玻璃效果。对话、终端与编辑器保持不透明。',

  // Preferences -> Notifications
  Notifications: '通知',
  'Choose when Trellis alerts you in the background.': '选择 Trellis 在后台向你发送提醒的时机。',
  'Notify when an agent chat needs you': '智能体对话需要你响应时通知',
  'An agent waits for your approval or an answer.': '当智能体等待你的批准或回答时提醒。',
  'Notify when an agent waits for your approval or an answer.':
    '当智能体等待你的批准或回答时发送通知。',
  'Notify when an agent chat turn finishes': '智能体对话轮次完成时通知',
  'A chat turn ends and nothing is queued.': '当对话轮次结束且没有排队消息时提醒。',
  'Notify when an agent chat turn ends and nothing is queued.':
    '当智能体对话轮次结束且无排队消息时发送通知。',
  'Notify when a terminal agent finishes': '终端智能体完成任务时通知',
  'A long-running terminal tab goes quiet.': '当长时间运行的终端标签页恢复安静时提醒。',
  'Notify when a long-running terminal tab goes quiet.':
    '当长时间运行的终端标签页停止输出时发送通知。',

  // Preferences -> Links
  Links: '链接',
  'Control where links from chats and terminals open.': '控制对话和终端中链接的打开方式。',
  'Open links in': '链接打开方式',
  'Where links in chats, terminals, Markdown and files open.':
    '设置对话、终端、Markdown 和文件中链接的打开位置。',
  'Default browser': '默认浏览器',
  'Trellis browser': 'Trellis 内置浏览器',

  // Preferences -> Editor
  Editor: '编辑器',
  'How edited files are written to disk.': '设置已编辑文件的磁盘保存方式。',
  'Auto save': '自动保存',
  'Save editor files after you stop typing, and how soon.':
    '设置停止输入后多久自动保存编辑器文件。',
  'Save files after you stop typing. Files with changes save as soon as you turn it on.':
    '停止输入后自动保存文件。开启后会立即保存当前有未保存更改的文件。',
  Off: '关闭',
  On: '开启',

  // Preferences -> New projects
  'New projects': '新建项目',
  'Defaults applied when you add a project.': '添加新项目时应用的默认设置。',
  'Default color': '默认颜色',
  'Default project color': '默认项目颜色',
  'New projects start with this color.': '新建项目默认使用此颜色。',
  'New projects start with this color. You can change it per project.':
    '新建项目默认使用此颜色，你也可以针对单个项目单独修改。',

  // Time / size options
  '0.5 seconds': '0.5 秒',
  '1 second': '1 秒',
  '2 seconds': '2 秒',
  '5 seconds': '5 秒',
  '30 seconds': '30 秒',
  '1 minute': '1 分钟',
  '2 minutes': '2 分钟',
  '5 minutes': '5 分钟',
  '10 minutes': '10 分钟',
  '15 minutes': '15 分钟',
  '30 minutes': '30 分钟',
  '1 hour': '1 小时',
  '2 hours': '2 小时',
  '6 hours': '6 小时',
  '24 hours': '24 小时',
  '1 year': '1 年',
  'No limit': '无限制',
  '1,000 lines': '1,000 行',
  '5,000 lines': '5,000 行',
  '10,000 lines': '10,000 行',
  '25,000 lines': '25,000 行',
  '50,000 lines': '50,000 行',
  Auto: '自动',

  // Terminal & Profiles settings
  Text: '文本',
  'Font size': '字号',
  'Terminal text size.': '终端文字大小。',
  'Font size and live preview for terminal tabs.': '设置终端标签页字号并实时预览。',
  'Decrease font size': '减小字号',
  'Increase font size': '增大字号',
  Preview: '预览',
  'New terminals': '新建终端',
  'Default shell': '默认 Shell',
  'System default': '系统默认',
  'Set the default shell for new terminals.': '设置新建终端使用的默认 Shell。',
  'Default shell and accessibility behavior.': '默认 Shell 与辅助功能设置。',
  'A project can choose its own shell in Project settings.':
    '单个项目可在项目设置中选择自己的 Shell。',
  'Override the app shell for this project.': '为此项目覆盖应用默认 Shell。',
  'The shell new terminals in this project open with.': '此项目中新建终端时使用的 Shell。',
  'App default uses the shell set in Preferences.': '应用默认选项会使用偏好设置中配置的 Shell。',
  'Other path or name': '其他路径或名称',
  'Shell path or name': 'Shell 路径或名称',
  'Screen reader mode': '屏幕阅读器模式',
  'Make terminal output readable by screen readers.': '使终端输出可被屏幕阅读器朗读。',
  'Makes terminal output readable by screen readers. Can repeat typed characters in some setups. Changes apply to new terminals.':
    '使终端输出可被屏幕阅读器朗读。某些环境下可能会重复朗读输入字符。更改将应用于新建终端。',
  Advanced: '高级',
  Renderer: '渲染器',
  'Renderer, scrollback history, and command completions.': '渲染器、回滚历史行数与命令补全。',
  'GPU-accelerated rendering for terminal output.': '终端输出的 GPU 加速渲染。',
  'WebGL is fastest. Auto falls back to DOM when WebGL is not available. Applies to new terminals.':
    'WebGL 性能最快。自动模式会在 WebGL 不可用时回退到 DOM。更改将应用于新建终端。',
  Scrollback: '回滚缓冲区',
  'Number of lines to keep in terminal history.': '终端历史记录中保留的行数。',
  'Lines kept in terminal history. More lines use more memory. Applies to new terminals.':
    '终端历史保留的行数。行数越多占用内存越高。更改将应用于新建终端。',
  'Automatic completion refresh': '自动刷新命令补全',
  'Updates command suggestions while you type.': '输入时自动更新命令建议。',
  'Updates command suggestions while you type. When off, press Tab to ask for suggestions. Applies immediately.':
    '输入时自动更新命令建议。关闭后需按 Tab 获取建议。更改立即生效。',
  'Changing it only affects new terminals.': '更改仅对新建终端生效。',
  'Terminal profiles': '终端配置文件',
  'No terminal profiles': '暂无终端配置文件',
  'Save a shell with arguments, start folder and environment variables.':
    '保存包含启动参数、起始目录和环境变量的 Shell 配置。',
  'A profile opens a terminal with your shell, folder and variables in one step.':
    '配置文件可一键使用指定的 Shell、目录和环境变量打开终端。',
  'New profile': '新建配置文件',
  'Add profile': '添加配置文件',
  'Edit profile': '编辑配置文件',
  'Save profile': '保存配置文件',
  'Terminal profile restored by undo': '已撤销删除并恢复终端配置文件',
  'Active project or worktree folder': '当前项目或工作树目录',
  'Start folder': '起始目录',
  'Empty fields use what New Terminal uses: the default shell and the active folder.':
    '留空字段将使用新建终端的默认值：默认 Shell 和当前目录。',
  'One argument per line. Each line reaches the shell as one argument.':
    '每行一个参数，每一行都会作为独立参数传给 Shell。',
  Arguments: '参数',
  Environment: '环境变量',

  // Agents
  'Available agents': '可用智能体',
  'Installed coding agents and registry updates.': '已安装的编程智能体与注册表更新。',
  'Built-in': '内置',
  Registry: '注册表',
  Custom: '自定义',
  'View ACP agent availability and warm/auth status.': '查看 ACP 智能体的可用性、预热及登录状态。',
  'All agents are up to date.': '所有智能体均为最新版本。',
  'All agents up to date': '所有智能体已是最新',
  'Check again': '重新检查',
  'Check for updates': '检查更新',
  'Check now': '立即检查',
  'Checking…': '正在检查…',
  'Could not check for agent updates.': '无法检查智能体更新。',
  "Couldn't reach the agent registry.": '无法连接到智能体注册表。',
  'Add custom agent': '添加自定义智能体',
  'Add Custom ACP Agent': '添加自定义 ACP 智能体',
  'Remove custom agent': '移除自定义智能体',
  'Save Agent': '保存智能体',
  'Filter agents': '筛选智能体',
  'No agents yet': '暂无智能体',
  'No agents match.': '没有匹配的智能体。',
  'No agents yet. Start one once in a chat and it shows here.':
    '暂无智能体。在对话中启动一次后就会显示在这里。',
  'No agents installed yet. Install one below or add a custom agent.':
    '本机暂未安装智能体。可在下方直接安装，或添加自定义智能体。',
  'Not installed locally. Runs via npx once configured.': '尚未在本机安装。配置后可通过 npx 运行。',
  'Not installed locally. Runs via uvx once configured.': '尚未在本机安装。配置后可通过 uvx 运行。',
  'Search ACP agents': '搜索 ACP 智能体',
  'Search agents…': '搜索智能体…',
  'Close idle chats after': '闲置对话自动关闭时间',
  'How long a chat stays open after you leave it.': '离开对话后保持其开启状态的时长。',
  'How long the focused chat stays open while the app is visible and you are active. Background or minimized chats close after 3 minutes; pre-warmed chats after 1 minute. Running answers and waiting questions keep a chat open.':
    '应用可见且你处于活跃状态时，当前聚焦对话保持开启的时长。后台或最小化的对话在 3 分钟后关闭；预热对话在 1 分钟后关闭。正在进行的回复或等待回答的问题会让对话保持开启。',
  'Effective idle policy': '当前生效的空闲回收策略',
  'Focused and active': '聚焦且活跃',
  'Background or minimized': '后台或最小化',
  'Pre-warmed': '预热中',
  'Max pre-warm': '预热上限',
  'Max idle': '空闲上限',
  'Server environment sets the idle window.': '服务器环境变量已设定空闲窗口。',
  'Server setup sets the idle window.': '服务器配置已设定空闲窗口。',
  Effective: '生效值',
  'This menu is saved but does not override it.': '此菜单仅保存选择，不会覆盖服务器设定。',
  'Could not read the current time. Your choice is still saved.':
    '无法读取当前生效值，你的选择仍会保存。',
  '3 minutes': '3 分钟',
  'Idle cleanup and automation suggestions.': '闲置清理与自动化建议。',
  'Suggest automations from repeated chats': '根据重复对话推荐自动化任务',
  'Offer to schedule something you ask on several days.':
    '当你连续多天提出相似需求时，建议将其设为定时自动化。',
  'Advanced: time limits': '高级：超时限制',
  'Response and startup timeouts for agent chats.': '智能体对话的响应与启动超时设置。',
  'While an answer is running': '回复生成期间',
  'If an answer goes quiet': '回复长时间无响应时',
  'Cancel an answer that stops sending updates.': '当回复停止发送更新超过此时间时自动取消。',
  'Longest one answer': '单次回复最长耗时',
  'Stop an answer that is still writing.': '当单次回复持续时间超过此限制时强制停止。',
  'Starting a chat': '启动对话时',
  'Start a new chat': '启动新对话超时',
  'How long to wait for an agent to start.': '等待智能体启动的最长时间。',
  'Open a saved chat': '打开已保存对话超时',
  'How long to wait to open a saved chat.': '等待加载已保存历史对话的最长时间。',
  Chats: '聊天',
  Warm: '已预热',
  'Warming…': '正在预热…',
  Available: '可用',
  Installed: '已安装',
  'Not installed': '未安装',
  'CLI not installed': '未找到 CLI',
  'ACP not ready': 'ACP 未就绪',
  'Needs install': '需要安装',
  'Needs sign-in': '需要登录',
  'Install required': '需要安装',
  'Runtime required': '需要运行环境',
  'Manual install': '手动安装',
  Unavailable: '不可用',
  Unreachable: '无法访问',
  'Not checked': '未检查',
  'Not checked yet': '尚未检查',
  Outdated: '有可用更新',
  'Up to date': '已是最新',
  'Updating…': '正在更新…',
  'Path to ACP binary': 'ACP 可执行文件路径',
  'Enter the path to the ACP binary.': '输入 ACP 可执行文件的路径。',
  'Enter the path to the installed ACP binary.': '输入已安装的 ACP 可执行文件路径。',
  'Select ACP agent executable': '选择 ACP 智能体可执行文件',
  'Browse for ACP agent executable': '浏览 ACP 智能体可执行文件',
  'ACP agent executable path': 'ACP 智能体可执行文件路径',
  'Clear saved path': '清除已保存的路径',
  'Save path': '保存路径',
  'Custom path': '自定义路径',
  Path: '路径',
  Browse: '浏览',
  Latest: '最新',
  'Install uv': '安装 uv',
  'Needs Node.js': '需要 Node.js',
  'Needs uv': '需要 uv',
  'Edit agent': '编辑智能体',
  'Clear filter': '清除筛选',
  'executable path': '可执行文件路径',
  'Group chat bot reply limit': '群聊 Bot 连续回复上限',
  'Pause a group and ask you after this many consecutive bot replies. Applies to group chats only; peer mail keeps its own thread limit.':
    '群聊中 Bot 连续回复达到此条数后暂停并询问你。仅适用于群聊；私信保持独立上限。',
  'Decrease group chat limit': '减少群聊回复上限',
  'Increase group chat limit': '增加群聊回复上限',
  'Open Agent Chat and save the path to your installed binary.':
    '打开智能体对话并保存已安装二进制的路径。',
  'Run this command in a terminal, then come back to this page.':
    '请在终端运行以下命令，然后返回此页面。',
  'Install it from the vendor, then come back to this page.': '请从官方渠道安装，然后返回此页面。',
  'Copy command': '复制命令',
  'Command copied': '已复制命令',
  "Couldn't copy command": '无法复制命令',
  'Install Node.js so npx is available on your PATH.': '请安装 Node.js，以便在 PATH 中使用 npx。',
  'Install uv so uvx is available on your PATH.': '请安装 uv，以便在 PATH 中使用 uvx。',
  'Claude Agent ACP requires Node.js 22 or newer. Install or upgrade Node.js, then restart Trellis.':
    'Claude 智能体 ACP 需要 Node.js 22 或更高版本。请安装或升级 Node.js，然后重启 Trellis。',
  'Claude Agent ACP requires npm. Install npm alongside Node.js 22 or newer, then restart Trellis.':
    'Claude 智能体 ACP 需要 npm。请安装 Node.js 22 或更高版本及其自带的 npm，然后重启 Trellis。',
  'Install Claude Code CLI from Anthropic, then run `claude auth login` in a terminal.':
    '请从 Anthropic 安装 Claude Code CLI，然后在终端运行 `claude auth login`。',
  'Codex ACP requires Node.js 22 or newer. Install or upgrade Node.js, then restart Trellis.':
    'Codex ACP 需要 Node.js 22 或更高版本。请安装或升级 Node.js，然后重启 Trellis。',
  'Codex ACP requires npm. Install npm alongside Node.js 22 or newer, then restart Trellis.':
    'Codex ACP 需要 npm。请安装 Node.js 22 或更高版本及其自带的 npm，然后重启 Trellis。',
  'Install the Codex CLI and a compatible codex-acp adapter, or prepare the pinned adapter from the catalog.':
    '请安装 Codex CLI 和兼容的 codex-acp 适配器，或从目录中准备固定版本的适配器。',
  Executable: '可执行文件',
  'Agent config JSON': '智能体配置 JSON',
  'Agent config must be a JSON object.': '智能体配置必须是一个 JSON 对象。',
  'Paste an agent config JSON first.': '请先粘贴智能体配置 JSON。',
  'Persisting this agent will let it execute the configured command. Review it before confirming.':
    '保存此智能体将允许其执行所配置的命令，请先仔细检查后再确认。',

  // Accounts / Provider
  'Add accounts, sign in, and choose the default account for each agent.':
    '添加账号、登录，并为每个智能体选择默认账号。',
  'Usage and limits': '用量与限额',
  'See how much of each limit every account has used.': '查看每个账号各项限额的使用进度。',
  'Add account': '添加账号',
  'For Claude, Codex and Antigravity: if you customized an install directory in an older version and your original account is not listed here, click "Add account" to rebind it. Old data is not read or migrated automatically.':
    '对于 Claude、Codex 和 Antigravity：如果你在旧版自定义过安装目录，且这里看不到原账号，请点击“添加账号”重新绑定。旧资料不会自动读取或迁移。',
  'Add a second account to keep work and personal apart.': '添加第二个账号以区分工作与个人用途。',
  'Make default': '设为默认',
  'Rename account': '重命名账号',
  Remove: '移除',
  Clear: '清空',
  'Remove account?': '移除此账号？',
  'Switch accounts automatically': '自动切换账号',
  'Sign-in': '登录',
  'Sign in': '登录',
  'Sign in again': '重新登录',
  'Sign in to it first': '请先登录此账号',
  'Sign in to see usage': '登录后查看用量',
  'Sign in to use this account and see its limits.': '登录以使用此账号并查看限额。',
  'Signed in': '已登录',
  'Signed in.': '已登录。',
  'Signed out': '已退出登录',
  'Signing in…': '正在登录…',
  'Cancel sign-in': '取消登录',
  'Complete sign-in': '完成登录',
  'Finish sign-in': '完成登录',
  'Waiting for the sign-in…': '正在等待登录完成…',
  'Waiting for the sign-in in your browser…': '正在等待浏览器中完成登录…',
  'Sign-in did not finish': '登录未完成',
  'Sign-in failed': '登录失败',
  'Sign-in link': '登录链接',
  'Sign-in link copied': '登录链接已复制',
  'Sign-in URL copied': '登录地址已复制',
  'Sign-in code': '登录验证码',
  'Open sign-in page': '打开登录页面',
  'Getting the sign-in link…': '正在获取登录链接…',
  'The sign-in page did not open. Use Copy instead.': '未能打开登录页面，请改用复制链接。',
  'The sign-in page did not open. Use Open or Copy below.':
    '未能打开登录页面，请使用下方的“打开”或“复制”。',
  'Could not copy the sign-in link.': '无法复制登录链接。',
  'Could not copy the sign-in URL.': '无法复制登录地址。',
  'Could not open the sign-in URL.': '无法打开登录地址。',
  'Could not open the sign-in page.': '无法打开登录页面。',
  'Could not check sign-in': '无法检查登录状态',
  'Open Accounts': '打开账号设置',
  'Check usage': '检查用量',
  'Reading usage…': '正在读取用量…',
  'No usage yet.': '暂无用量记录。',
  'No usage yet': '暂无用量',
  'Usage is not available right now.': '当前无法获取用量信息。',
  'Usage not available': '用量不可用',
  'This login has no plan limits to show.': '此登录账号没有可显示的套餐限额。',
  'Uses the default account': '使用默认账号',
  'Follow default': '跟随默认设置',
  'Follow project': '跟随项目设置',
  'Claude account': 'Claude 账号',
  'Claude account for this project': '此项目的 Claude 账号',
  'Codex account for this project': '此项目的 Codex 账号',
  'Antigravity account for this project': '此项目的 Antigravity 账号',
  'Choose the Claude account that chats in this project use.':
    '选择此项目中对话使用的 Claude 账号。',
  "Choose the account that this project's agent chats use.": '选择此项目中智能体对话使用的账号。',
  'Choose an account per project in Project settings → Accounts.':
    '可在“项目设置 → 账号”中为单个项目单独选择账号。',
  'Claude Agent chats here use this account. Open chats restart on it when you save.':
    '此项目中的 Claude Agent 对话将使用此账号。保存后，已打开的对话将切换到该账号重启。',
  'New Claude chats in this project cannot start until you sign in again.':
    '重新登录前，此项目无法启动新的 Claude 对话。',
  'Claude Code signs out of this account on this computer. Its chat history stays.':
    'Claude Code 将在此电脑退出该账号，历史对话记录会保留。',
  'Codex signs out of this account on this computer. Its chat history stays.':
    'Codex 将在此电脑退出该账号，历史对话记录会保留。',
  'Antigravity signs out of this Google account on this computer. Its chat history stays.':
    'Antigravity 将在此电脑退出该 Google 账号，历史对话记录会保留。',
  'Antigravity signs out of the Google account on this computer and resets the built-in account to Default. Its chat history stays.':
    'Antigravity 将在此电脑退出该 Google 账号，并将内置账号重置为 Default，历史对话记录会保留。',
  'Antigravity signs out of this account on this computer and resets it to an empty account. Its chat history stays.':
    'Antigravity 将在此电脑退出该账号并清空为初始状态，历史对话记录会保留。',
  'The built-in Antigravity account was reset': '内置 Antigravity 账号已重置',
  'Loading Antigravity accounts…': '正在加载 Antigravity 账号…',
  'Loading Codex accounts…': '正在加载 Codex 账号…',
  'Loading Command Code account…': '正在加载 Command Code 账号…',
  'The Command Code account is not available right now': 'Command Code 账号当前不可用',
  'Command Code signs in through its own CLI. Run cmdc login on the host to change this account.':
    'Command Code 通过其自身 CLI 登录。请在主机上运行 cmdc login 以更改此账号。',
  "Sign in opens the Command Code CLI's login window and your browser. Trellis updates the status when it finishes.":
    '登录会打开 Command Code CLI 的登录窗口和浏览器。完成后 Trellis 会自动更新状态。',
  'Waiting for the browser…': '正在等待浏览器确认…',
  'Sign out': '退出登录',
  Rename: '重命名',
  'Command Code signs out of this account on this computer. Its chat history stays.':
    'Command Code 将在此电脑退出该账号，历史对话记录会保留。',
  'Claude accounts are not available right now': 'Claude 账号当前不可用',
  'Codex accounts are not available right now': 'Codex 账号当前不可用',
  'Codex accounts are not available right now.': 'Codex 账号当前不可用。',
  'Antigravity accounts are not available right now': 'Antigravity 账号当前不可用',
  'Antigravity accounts are not available right now.': 'Antigravity 账号当前不可用。',
  'Other providers get their own group here when they support accounts.':
    '其他服务商支持账号管理后，将在此处显示独立分组。',
  'Give it a short name. Trellis shows this name, never the email.':
    '起一个简短的名称。Trellis 只会显示此名称，不会展示邮箱地址。',
  'Trellis shows this name instead of the email address.': 'Trellis 将显示此名称而非邮箱地址。',
  'Paste the code': '粘贴验证码',
  'Code from the Claude page': '来自 Claude 页面的验证码',
  'Paste the code from the Claude page.': '粘贴来自 Claude 页面的验证码。',
  'Open the sign-in page in any browser and sign in. Claude then shows a code: copy it and paste it here.':
    '在任意浏览器中打开登录页面并完成登录，然后将 Claude 显示的验证码复制粘贴到此处。',
  'Open the sign-in page on this or any other device and enter the code below.':
    '在此设备或其他设备上打开登录页面，并输入下方的验证码。',
  'Enter the code from the sign-in window on any device, then come back here.':
    '在任意设备的登录窗口输入验证码，然后返回此处。',
  'Sign in with ChatGPT': '使用 ChatGPT 登录',
  'Use a device code': '使用设备码登录',
  'Log in with Google': '使用 Google 登录',
  'Log in with Gemini Enterprise': '使用 Gemini Enterprise 登录',
  'Finish signing in in the browser window that opened.': '请在已打开的浏览器窗口中完成登录。',
  'Finish signing in on the page that opened. This closes on its own when sign-in is done.':
    '请在打开的页面中完成登录，登录完成后此窗口会自动关闭。',
  'Your browser opened ChatGPT. Sign in with the account you want to add, then come back here.':
    '浏览器已打开 ChatGPT，请使用要添加的账号登录后返回此处。',
  'The sign-in window opened Google. Sign in with the account you want to add, then come back here.':
    '登录窗口已打开 Google，请使用要添加的账号登录后返回此处。',
  'The sign-in window opened Google. Sign in with your Gemini Enterprise account, then come back here.':
    '登录窗口已打开 Google，请使用 Gemini Enterprise 账号登录后返回此处。',
  'The sign-in window closed or timed out.': '登录窗口已关闭或超时。',
  'Antigravity accounts use a Google login. Sign in with a Google account, or with Gemini Enterprise for a work account.':
    'Antigravity 账号使用 Google 登录。可使用个人 Google 账号或 Gemini Enterprise 工作账号登录。',
  'Codex accounts use a ChatGPT login. Sign in with the browser, or use a device code on another device.':
    'Codex 账号使用 ChatGPT 登录。可通过浏览器登录，或在其他设备上使用设备码登录。',
  'Installing the Codex ACP adapter…': '正在安装 Codex ACP 适配器…',
  'Codex CLI is ready. Installing the Codex ACP adapter, then the ChatGPT sign-in opens.':
    '已检测到 Codex CLI，正在安装 Codex ACP 适配器，随后将打开 ChatGPT 登录。',
  'Antigravity is starting. Your browser opens the Google sign-in page as soon as it is ready.':
    'Antigravity 正在启动，就绪后浏览器将自动打开 Google 登录页。',
  'Starting Antigravity… this can take up to a minute on Windows.':
    '正在启动 Antigravity… 在 Windows 上可能需要长达一分钟。',
  'Still checking the last code. Wait a moment, then finish sign-in again.':
    '仍在验证上一个验证码，请稍候片刻后再试。',
  'Paste the redirect address': '粘贴重定向地址',
  'Paste the failed localhost address your browser landed on (http://localhost or 127.0.0.1).':
    '粘贴浏览器跳转失败后的本地地址（http://localhost 或 127.0.0.1）。',
  'A browser on the same machine as Trellis finishes by itself, and this dialog closes.':
    '如果浏览器与 Trellis 在同一台电脑上，登录会自动完成并关闭此对话框。',
  'Redirect delivered — finishing sign-in.': '已收到重定向，正在完成登录。',
  'Delivering…': '正在提交…',
  'Completing…': '正在完成…',
  'Text sizes': '文字大小',
  'Per-area text size. Ctrl+wheel over an area changes it; Ctrl+0 resets it.':
    '按区域调整文字大小。在区域内使用 Ctrl+滚轮调整，Ctrl+0 重置。',
  'Chat text size': '对话文字大小',
  'Chat transcript and Markdown text.': '对话正文和 Markdown 文本。',
  'File explorer text size': '文件浏览器文字大小',
  'File tree rows and folders.': '文件树条目和文件夹。',
  'Editor text size': '编辑器文字大小',
  'Code editor font size.': '代码编辑器字号。',
  'Sidebar text size': '侧边栏文字大小',
  'Projects and chats in the sidebar.': '侧边栏中的项目和对话。',
  'Decrease text size': '减小文字',
  'Increase text size': '增大文字',
  'signed out': '已退出登录',
  'waiting for browser': '正在等待浏览器确认',
  'Chats keep using the account they started with.': '对话会继续使用开始时使用的账号。',
  'Add it to your agents, then pick a model.': '将其添加到你的智能体，然后选择模型。',
  "Add it to this server's agents, then pick a model.":
    '将其添加到此服务器的智能体，然后选择模型。',
  'Reading its models.': '正在读取模型。',
  'Back to agents': '返回智能体',
  Credits: '额度',
  'Sign in with API key': '使用 API Key 登录',
  'Add Command Code account': '添加 Command Code 账号',
  'Give it a short name. Sign in opens the CLI login window.':
    '起一个简短的名称。登录会打开 CLI 登录窗口。',
  'Loading Command Code accounts…': '正在加载 Command Code 账号…',
  'Command Code accounts are not available right now': 'Command Code 账号当前不可用',
  "Sign in opens the Command Code CLI's login window and your browser. The selected account is the one the Command Code CLI runs on.":
    '登录会打开 Command Code CLI 的登录窗口和浏览器。选中的账号就是 Command Code CLI 运行所使用的账号。',

  // Wave 2-B: settings search/disclosures, preferences, sub-agents, skills, policy
  'Show options': '显示选项',
  'Hide options': '隐藏选项',
  'Could not save group chat limit': '无法保存群聊回复上限',
  'Could not save the group chat limit.': '无法保存群聊回复上限。',
  'Could not reset settings': '无法重置设置',
  'Every profile is off, so the calling agent sees none.':
    '所有配置文件均已关闭，因此主智能体看不到任何配置文件。',
  "Computer Use rules aren't available on this host.": '此主机不支持计算机操控规则。',
  'Too many apps are already in this allow-list.': '此允许列表中的应用数量已达上限。',
  'These rules were saved by a newer version of Trellis and cannot be edited here.':
    '这些规则由较新版本的 Trellis 保存，无法在此编辑。',
  'Could not update Computer Use rules.': '无法更新计算机操控规则。',
  'These rules were saved by a newer version of Trellis, or their file is damaged. You can read them but not change them.':
    '这些规则由较新版本的 Trellis 保存，或其文件已损坏。你可以查看但无法修改。',
  'com.apple.Simulator or Calculator': '例如 com.apple.Simulator 或 Calculator'
}
