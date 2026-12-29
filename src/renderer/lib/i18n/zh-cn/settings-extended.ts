/**
 * Simplified Chinese translations for Sub-agents, Skills, MCP Servers,
 * Browser/Comu policies, Keyboard Shortcuts, Experimental, Server, About,
 * and Project Settings.
 */
export const ZH_CN_SETTINGS_EXTENDED: Record<string, string> = {
  // Sub-agents
  'Let agents start other agents': '允许智能体启动其他智能体',
  'An agent chat can hand parts of a task to your other installed agents.':
    '智能体对话可以将部分任务委派给其他已安装的智能体。',
  'An agent chat can hand parts of a task to the profiles below. Their approvals come to that chat.':
    '智能体对话可将部分任务交给下方的配置文件执行，其权限审批请求会发送到原对话中。',
  'Concurrency and nesting limits for sub-agents.': '子智能体的并发数与嵌套深度限制。',
  'Max running sub-agents': '最大并行子智能体数',
  'Per chat. Extra starts are refused until one finishes.':
    '按单个对话计算。超出上限的新启动请求会被拒绝，直到有任务完成。',
  'Fewer running sub-agents': '减少并行子智能体数',
  'More running sub-agents': '增加并行子智能体数',
  'Max depth': '最大嵌套深度',
  'How many levels of sub-agents can start their own sub-agents.':
    '子智能体最多可递归启动几层子智能体。',
  'How many levels of sub-agents can start their own sub-agents. 1 means sub-agents cannot start more.':
    '子智能体最多可递归启动几层子智能体。设为 1 表示子智能体不能再启动新的子智能体。',
  'Less depth': '减少嵌套深度',
  'More depth': '增加嵌套深度',
  'Sub-agent profiles': '子智能体配置文件',
  'Each profile runs one agent with its own model, thinking level, mode and note.':
    '每个配置文件使用独立的模型、思考强度、模式和备注来运行一个智能体。',
  'Agent presets available to calling chats.': '可供对话调用的智能体预设。',
  'Sub-agent approvals': '子智能体权限审批',
  'Answer permission prompts in the chat, or let Trellis allow them.':
    '在对话中手动确认权限请求，或让 Trellis 自动放行。',
  Approvals: '权限审批',
  'Ask in chat': '在对话中询问',
  'Allow everything': '全部允许',
  'Bypass permissions': '跳过权限确认',
  'Runs without asking for approval.': '无需询问审批即可直接运行。',
  'Loading sub-agent settings…': '正在加载子智能体设置…',
  'Could not save the sub-agent setting.': '无法保存子智能体设置。',
  'Could not read the sub-agent settings. Agent chats keep working.':
    '无法读取子智能体设置，智能体对话仍可继续正常工作。',
  'Install an agent and its default profile appears here.':
    '安装任意智能体后，其默认配置文件将显示在此处。',
  "This agent's only profile. Switch it off instead.":
    '这是该智能体唯一的配置文件，请改为将其关闭。',
  'The calling agent passes this name to start the profile.': '主智能体通过此名称调用该配置文件。',
  'Tells the calling agent what this profile is good at.':
    '告知主智能体此配置文件擅长处理什么任务。',
  'When to use': '适用场景',
  'Open a project to load models': '请先打开一个项目以加载模型列表',
  'Loading modes…': '正在加载模式…',
  'This agent has no modes.': '此智能体没有可选模式。',

  // Skills
  'See skills installed for every project and for the open project.':
    '查看全局安装及当前打开项目中安装的技能。',
  'Filter skills': '筛选技能',
  'Loading skills…': '正在加载技能…',
  'No skills in this folder.': '此文件夹中没有技能。',
  'Open a project to see its skills.': '请打开一个项目以查看其技能。',
  'Open SKILL.md': '打开 SKILL.md',
  'Which skills': '技能列表',
  Global: '全局',

  // MCP Servers & Trellis MCP
  'Manage global stdio, HTTP, and SSE servers, or browse the MCP catalog.':
    '管理全局 stdio、HTTP 和 SSE 服务器，或浏览 MCP 目录。',
  'No MCP servers yet': '暂无 MCP 工具',
  'Add a stdio, HTTP, or SSE server, or install one from the catalog below. New agent chats can then use its tools.':
    '添加 stdio、HTTP 或 SSE 服务，或从下方目录搜索安装。启用后，新建智能体对话即可直接调用其工具。',
  'Import from another app': '从其他应用导入',
  'Add MCP server': '添加 MCP 服务器',
  'Add MCP servers': '添加 MCP 服务器',
  'Edit MCP server': '编辑 MCP 服务器',
  'Add server': '添加服务器',
  'Remove server': '移除服务器',
  'Search the MCP catalog': '搜索官方 MCP 目录（如 github、playwright、postgres）',
  'From the catalog': 'MCP 工具目录',
  'Search the official MCP Registry by tool name or workflow, or pick a common developer integration below.':
    '按工具名称或开发场景检索官方 MCP 注册表，或直接从下方常用集成开始探索。',
  'Installable only': '仅显示可直接安装',
  'Popular topics': '常用开发方向',
  'Back to curated': '返回精选推荐',
  'Browse full catalog': '浏览完整目录',
  'Search above or pick a starter integration to query the official registry.':
    '在上方输入关键词，或点击精选集成直接检索官方注册表。',
  'No installable servers in the current results.': '当前结果中没有可直接安装的服务器。',
  'Show all results': '显示全部结果',
  'official MCP Registry': '官方 MCP 注册表',
  "Couldn't open the MCP Registry link.": '无法打开 MCP 注册表链接。',
  Installable: '可直接安装',
  'Needs a runtime': '缺少运行环境',
  Unsupported: '暂不支持',
  'Source only': '仅源码',
  Deprecated: '已弃用',
  Searching: '正在搜索',
  'Try again': '重试',
  "This connection can't make changes on the host, so it can't install servers.":
    '当前连接无法修改主机配置，因此无法安装服务器。',
  'Open a project to install servers. This server saves MCP servers per project.':
    '请先打开一个项目再安装服务器。此服务器按项目保存 MCP 配置。',
  'Install is available once your MCP servers have loaded.': '等待 MCP 列表加载完成后即可安装。',
  'Code & PRs': '代码与 PR',
  'Repositories, pull requests, issues, and code search.':
    '仓库管理、Pull Request、议题与代码检索。',
  'Browser automation, DOM inspection, and end-to-end testing.':
    '浏览器自动化操控、页面检查与端到端测试。',
  'Local files': '本地文件',
  'Structured file reads, edits, and directory search.': '结构化文件读写、编辑与目录搜索。',
  Database: '数据库',
  'Inspect database schemas and run read-only SQL queries.':
    '查看数据库表结构并执行只读 SQL 查询。',
  Docs: '开发文档',
  'Up-to-date library documentation and API references.': '实时检索最新开源库文档与 API 参考。',
  Issues: '议题协作',
  'Track issues, projects, and sprint updates from chat.': '在对话中跟踪议题、项目进度与迭代状态。',
  'Catalog snapshot': '目录快照',
  'Keep the catalog up to date': '保持目录最新',
  'The host downloads the official MCP Registry and checks it for changes.':
    '主机将下载官方 MCP 注册表并检查更新。',
  'Catalog sync is off, so this listing may be out of date.': '目录同步已关闭，此列表可能已过时。',
  'Turn on sync': '开启同步',
  'Loading the catalog…': '正在加载目录…',
  'Loading more': '正在加载更多',
  'Load more': '加载更多',
  "Couldn't load more servers.": '无法加载更多服务器。',
  "Trellis couldn't load the MCP catalog.": 'Trellis 无法加载 MCP 目录。',
  "Trellis couldn't check where the catalog comes from.": 'Trellis 无法验证目录来源。',
  'No catalog is loaded yet, so there is nothing to browse.': '尚未加载目录，暂无可浏览内容。',
  'Filter tools': '筛选工具',
  'Loading tools…': '正在加载工具…',
  'Tools show once Trellis can reach the server.': 'Trellis 连接到服务器后将显示其工具列表。',
  'Turn the server on to see its tools.': '启用服务器后即可查看其工具列表。',
  'The server answered but offers no tools.': '服务器已响应，但未提供任何工具。',
  'No tool calls yet.': '暂无工具调用记录。',
  'Checking that it responds…': '正在检查服务器响应…',
  "Stop offering this server's tools to new chats.": '停止向新对话提供此服务器的工具。',
  'MCP server updated': 'MCP 服务器已更新',
  'MCP server restored by undo': '已撤销删除并恢复 MCP 服务器',
  'Could not save the MCP server. Your previous settings were restored.':
    '无法保存 MCP 服务器，已恢复之前的设置。',
  'Could not save the MCP servers. Your previous settings were restored.':
    '无法保存 MCP 服务器列表，已恢复之前的设置。',
  'Could not delete the MCP server. Your previous settings were restored.':
    '无法删除 MCP 服务器，已恢复之前的设置。',
  'Could not update the MCP server. Your previous setting was restored.':
    '无法更新 MCP 服务器，已恢复之前的设置。',
  'Could not restore the MCP server. Add it again from JSON.':
    '无法恢复 MCP 服务器，请通过 JSON 重新添加。',
  'Could not disconnect OAuth. Try again.': '无法断开 OAuth 连接，请重试。',
  'Could not load MCP servers. Try reopening Settings.':
    '无法加载 MCP 服务器，请尝试重新打开设置。',
  'No MCP servers found in the JSON.': 'JSON 中未找到 MCP 服务器配置。',
  'Edit expects a single server object — remove the "mcpServers" wrapper.':
    '编辑仅支持单个服务器对象，请移除外层的 "mcpServers" 包装。',
  'Edit as JSON': '以 JSON 编辑',
  'Edit this server as JSON. Unknown fields are dropped on save.':
    '以 JSON 格式编辑此服务器。保存时会丢弃未知字段。',
  'Import JSON instead': '改为导入 JSON',
  'Use the form': '使用表单编辑',
  'Copy JSON': '复制 JSON',
  'Failed to copy JSON to clipboard.': '复制 JSON 到剪贴板失败。',
  'No saved config to copy.': '没有可复制的已保存配置。',
  'Connection type': '连接类型',
  Connection: '连接',
  Transport: '传输方式',
  Endpoint: '端点',
  'Server URL': '服务器地址',
  'Custom headers': '自定义请求头',
  Headers: '请求头',
  'Header name': '请求头名称',
  Command: '命令',
  'On this computer': '在本机运行',
  'On the internet': '远程在线服务',
  'Trellis starts the server with a command, like npx or uvx.':
    'Trellis 通过命令行（如 npx 或 uvx）启动此服务器。',
  'The server is hosted for you. You paste a link and sign in.':
    '由外部托管的服务器，粘贴链接并登录即可使用。',
  'Streamable HTTP (recommended)': 'Streamable HTTP（推荐）',
  'SSE (older servers)': 'SSE（旧版服务器）',
  'Browser sign-in, if the server asks': '如果服务器需要，使用浏览器登录',
  'API key or token': 'API 密钥或令牌',
  'Where the server runs': '服务器运行位置',
  'Where does this server run? The setup page or README usually tells you.':
    '此服务器在哪里运行？通常可以在其配置页面或 README 中查看。',
  "It's in your MCP servers list, turned on.": '已添加到你的 MCP 服务器列表并启用。',
  'Let other AI apps use Trellis': '允许其他 AI 应用使用 Trellis',
  'Turn Trellis MCP on so Claude Code, Cursor or ChatGPT can start and watch chats.':
    '开启 Trellis MCP 后，Claude Code、Cursor 或 ChatGPT 等应用即可启动和查看对话。',
  "Claude Code, Cursor, Codex, ChatGPT and other AI apps can start and watch chats here. Not the same as MCP servers, which are tools Trellis's own agents use.":
    'Claude Code、Cursor、Codex、ChatGPT 等 AI 应用可以在这里发起和查看对话。这与 MCP 服务器不同，后者是供 Trellis 自身智能体调用的工具。',
  'Let connected AI answer permission requests': '允许已连接的 AI 响应权限请求',
  'A connected AI can approve edits and commands for you.':
    '已连接的 AI 可以代替你批准文件编辑和命令执行。',
  'When an agent asks to edit files or run a command, a connected AI can answer. Off: you answer every request in Trellis.':
    '当智能体请求编辑文件或运行命令时，已连接的 AI 可代为审批。关闭时，所有请求都需要你在 Trellis 中确认。',
  'Connected AI': '已连接的 AI',
  'Which AI apps used Trellis MCP, and what they did.':
    '查看哪些 AI 应用通过 Trellis MCP 连接及其执行的操作。',
  'Connect your AI': '连接你的 AI',
  'One prompt that connects any AI app to Trellis.': '一段提示词即可将任意 AI 应用连接到 Trellis。',
  'Works with': '兼容应用',
  'and any MCP app': '以及任何支持 MCP 的应用',
  Clients: '客户端',
  'Recent activity': '近期活动',
  'Loading Trellis MCP…': '正在加载 Trellis MCP…',
  'Turn on Trellis MCP to get the prompt for your AI.':
    '开启 Trellis MCP 以获取用于连接 AI 的提示词。',
  'Turn on Trellis MCP, then connect an AI. Every app that connects shows up here.':
    '开启 Trellis MCP 并连接任意 AI 应用后，已连接的应用将显示在这里。',
  'No AI has connected yet. Paste the prompt below into one and it shows up here.':
    '尚无 AI 应用连接。将下方提示词粘贴到任意 AI 应用中即可显示在此处。',
  'Paste it into any AI. No token inside: the helper finds it on this computer.':
    '粘贴到任意 AI 应用中。其中不包含令牌，本地助手会自动从本机获取。',
  'The token stays out of the prompt. Ask the host owner for it.':
    '提示词中不包含访问令牌，请向主机所有者获取。',

  // Browser & Computer Use (Comu) policies
  'Shared agent profile': '共享智能体浏览器配置',
  'Keep agent logins between chats, in every project.':
    '在所有项目的对话之间保留智能体的网站登录状态。',
  'On: one agent profile for every project keeps logins between chats. Off: agents always browse logged out.':
    '开启：所有项目共用一个智能体配置并在对话间保留登录态。关闭：智能体每次都以未登录状态浏览。',
  'Ask before opening new sites': '打开新网站前询问',
  'Off: agents open public sites and devices on your local network without asking.':
    '关闭：智能体无需询问即可访问公开网站和局域网设备。',
  'On: an agent asks you before it opens a site for the first time. Off: agents open public sites and devices on your local network without asking. Sign-ins, payments, uploads and downloads follow their own rules.':
    '开启：智能体首次访问网站前会询问你。关闭：智能体可直接访问公开网站和局域网设备。登录、支付、上传和下载遵循各自的独立规则。',
  'Ask before an agent submits a password': '智能体提交密码前询问',
  'Have agents ask you before they sign in to a site.': '智能体在网站执行登录前需征得你的同意。',
  'On: an agent asks you before it signs in to a site.': '开启：智能体在登录网站前会向你请求确认。',
  'Clear agent profile': '清除智能体配置',
  'Clear profile': '清除配置',
  'Delete the shared agent profile logins and site data.':
    '删除共享智能体配置中的所有登录信息和网站数据。',
  'Closes agent browser tabs that use the shared profile and deletes its logins and site data.':
    '关闭所有使用共享配置的智能体浏览器标签页，并删除其中的登录态和站点数据。',
  'Pre-approved actions': '预批准操作',
  'Pre-approved actions in every project': '全局预批准操作',
  'Actions agents may take on the shared agent profile without asking.':
    '智能体在共享配置下无需询问即可执行的操作。',
  'Actions agents may take on a site in this project without asking.':
    '智能体在此项目网站上无需询问即可执行的操作。',
  'Action to pre-approve': '要预批准的操作',
  'Agents skip the question for these on the shared agent profile. Payment forms always ask.':
    '智能体在共享配置下对这些操作跳过询问。支付表单始终会询问确认。',
  'Agents skip the question for these when they browse logged out in this project. The shared agent profile uses the list in Preferences.':
    '当智能体在此项目中以未登录状态浏览时，将跳过这些操作的询问。共享配置使用偏好设置中的列表。',
  'Browse logged out in this project': '在此项目中以未登录状态浏览',
  'Agents start logged out and keep nothing after the chat ends.':
    '智能体以未登录状态启动，对话结束后不保留任何数据。',
  'Agent tabs start logged out and everything they save is deleted when the chat ends. Off: agents use the shared agent profile.':
    '智能体标签页以未登录状态启动，对话结束后清空所有数据。关闭：使用共享智能体配置。',
  'Allowed sites': '允许访问的网站',
  'Sites agents open in this project without asking.': '智能体在此项目中无需询问即可打开的网站。',
  'Agents open these without asking. Use https://*.example.com for every subdomain.':
    '智能体可无需询问直接访问这些网站。使用 https://*.example.com 可匹配所有子域名。',
  'Which sites agents may browse in this project without asking.':
    '设置智能体在此项目中无需询问即可浏览的网站。',
  'Open a project to set its browser rules.': '请先打开一个项目以配置其浏览器规则。',
  'Loading browser rules…': '正在加载浏览器规则…',
  Logins: '登录状态',
  'Logins and site data': '登录状态与网站数据',
  'Enable Computer Use (Trellis Comu)': '启用计算机操控（Trellis Comu）',
  'Let agents inspect and operate native desktop apps on this machine.':
    '允许智能体查看并操控本机上的原生桌面应用。',
  'Let agents inspect and operate native desktop apps on this machine using the comu_* tools. Trellis itself is always off-limits.':
    '允许智能体通过 comu_* 工具查看并操控本机桌面应用。Trellis 自身始终处于保护限制中。',
  'Show virtual agent cursor': '显示智能体虚拟光标',
  'Draw a click-through agent cursor badge while an agent drives desktop apps.':
    '智能体操控桌面应用时，显示可穿透点击的虚拟光标标记。',
  'Draw a click-through agent cursor badge over target windows while an agent clicks, drags, or types.':
    '当智能体执行点击、拖拽或输入时，在目标窗口上绘制可穿透点击的虚拟光标标记。',
  'Show screen-edge indicator': '显示屏幕边缘指示灯',
  'Glow around the screen edges while an agent uses this computer.':
    '智能体操控此电脑时，在屏幕四周边缘显示光晕提示。',
  'Glow around every screen edge, with a label naming the agent, while an agent uses this computer.':
    '智能体操控此电脑时，在屏幕四周显示光晕并标注智能体名称。',
  'Allowed apps in every project': '全局允许操控的应用',
  'Allowed apps in this project': '此项目允许操控的应用',
  'Desktop apps agents may operate across all projects without asking.':
    '智能体在所有项目中无需询问即可操控的桌面应用。',
  'Desktop apps agents operate in this project without asking.':
    '智能体在此项目中无需询问即可操控的桌面应用。',
  'Which desktop apps agents may operate in this project without asking.':
    '设置智能体在此项目中无需询问即可操控的桌面应用。',
  'Agents operate these apps without asking across all projects. Trellis itself can never be added.':
    '智能体在所有项目中均可无需询问操控这些应用。Trellis 自身不可被添加。',
  'Agents operate these apps in this project without asking each chat. Enter a bundle identifier (macOS), AUMID (Windows), or app name.':
    '智能体在此项目中无需每次对话询问即可操控这些应用。请输入 Bundle ID（macOS）、AUMID（Windows）或应用名称。',
  'Ask before operating an app': '操控应用前询问',
  "On: an agent asks in chat before driving an app that isn't on an allow-list.":
    '开启：操控不在允许列表中的应用前，智能体会在对话中请求确认。',
  'Ask before foreground or full-desktop actions': '前台或全桌面操作前询问',
  'On: an agent asks before raising windows to the front, capturing the whole desktop, or moving the real OS cursor.':
    '开启：将窗口置顶、截取全屏或移动真实系统光标前，智能体会先询问确认。',
  'Ask before reading clipboard text': '读取剪贴板文本前询问',
  'On: an agent asks each time it requests plain text from your system clipboard.':
    '开启：每次请求读取系统剪贴板文本时，智能体都会先询问。',
  'System permissions': '系统权限',
  Permissions: '权限',
  'Operating native apps requires OS-level accessibility and screen capture access on this host.':
    '操控原生应用需要本机的操作系统级辅助功能与屏幕录制权限。',
  'Open a project to set its Computer Use rules.': '请先打开一个项目以配置其计算机操控规则。',
  'Loading Computer Use rules…': '正在加载计算机操控规则…',
  'Checking system permissions…': '正在检查系统权限…',
  'Grant Accessibility': '授予辅助功能权限',
  'Grant Screen Recording': '授予屏幕录制权限',
  'System access ready': '系统权限已就绪',
  'System access needed': '需要系统权限',
  'System access status unavailable': '无法获取系统权限状态',

  // Shortcuts
  'Customize keyboard shortcuts to match your workflow.': '根据你的工作流自定义快捷键。',
  'Filter shortcuts': '筛选快捷键',
  'No shortcuts available.': '暂无可用快捷键。',
  'Press keys…': '请按下按键…',
  'Command palette': '命令面板',
  'Open the command palette for quick actions': '打开命令面板以执行快捷操作',
  'Command palette (VS Code keys)': '命令面板（VS Code 快捷键）',
  'Open command palette (VS Code style)': '打开命令面板（VS Code 风格）',
  'Search in terminal': '在终端中搜索',
  'Search within terminal output': '在终端输出中搜索内容',
  'Command history': '命令历史',
  'Search command history': '搜索历史命令',
  'New project': '新建项目',
  'Create a new project': '创建新项目',
  'Agent launcher': '智能体启动器',
  'Show the agent launcher prompt in the active pane': '在当前活动窗格中显示智能体启动器',
  'New browser tab': '新建浏览器标签页',
  'Create a new browser tab': '创建一个新的浏览器标签页',
  'Next tab': '下一个标签页',
  'Previous tab': '上一个标签页',
  'Switch to next tab (terminal or editor) using the Tauri-safe fallback':
    '切换到下一个标签页（终端或编辑器）',
  'Switch to previous tab (terminal or editor) using the Tauri-safe fallback':
    '切换到上一个标签页（终端或编辑器）',
  'Zoom in': '放大',
  'Zoom in the entire UI': '放大整个界面',
  'Zoom out': '缩小',
  'Zoom out the entire UI': '缩小整个界面',
  'Reset zoom': '重置缩放',
  'Reset the whole-UI zoom to 100%': '将整个界面缩放重置为 100%',
  'Show or hide projects': '显示或隐藏项目栏',
  'Expand or collapse the projects sidebar': '展开或收起项目侧边栏',
  'Close tab': '关闭标签页',
  'Close the active tab (terminal, editor, or browser)':
    '关闭当前活动标签页（终端、编辑器或浏览器）',
  'Save file': '保存文件',
  'Save the current editor file': '保存当前编辑器中的文件',
  'Show or hide side panel': '显示或隐藏右侧面板',
  'Show or hide the side panel at the right edge': '显示或隐藏右侧边栏面板',
  'Rename file': '重命名文件',
  'Rename selected file': '重命名选中的文件',
  'Delete files': '删除文件',
  'Delete selected files': '删除选中的文件',
  'Create worktree': '创建工作树',
  'Open the new worktree creation modal': '打开新建工作树弹窗',
  'Next worktree': '下一个工作树',
  'Previous worktree': '上一个工作树',
  'Cycle to the next worktree in the sidebar': '在侧边栏中切换到下一个工作树',
  'Cycle to the previous worktree in the sidebar': '在侧边栏中切换到上一个工作树',
  'Open terminal in worktree': '在工作树中打开终端',
  'Spawn a new terminal in the active worktree': '在当前工作树中打开一个新终端',
  'Switch to project root': '切换到项目根目录',
  'Switch active context to the project root directory': '将当前活动上下文切换到项目根目录',
  'Change color theme': '切换配色主题',
  'Open the color theme picker with live preview': '打开支持实时预览的配色主题选择器',
  'Open app settings': '打开应用设置',
  'Tabs and panels': '标签页与面板',
  'Files and search': '文件与搜索',

  // Experimental, Server & About
  'Early previews. They may change or go away in a later build.':
    '早期预览功能，可能会在后续版本中调整或移除。',
  'Experiments show up here when this Trellis build offers them.':
    '当此 Trellis 版本提供实验性功能时，将显示在此处。',
  'Nothing to try yet': '暂无可体验的实验功能',
  'Try the Rune client': '体验 Rune 客户端',
  'Turbo Computer Use': '极速桌面操控（Turbo Comu）',
  'Turbo Computer Use (Turbo Comu)': '极速桌面操控（Turbo Comu）',
  'Attaches a compact UIA tree as an auto-receipt after each desktop action, keeps screenshots for visual clarity, and batches steps with robust wait handling for faster desktop control. Turn off to restore the default mode.':
    '每次桌面动作后自动附带精简 UIA 控件树回执（动作自回执），保留视觉截图不蒙眼，并通过稳健等待批处理加快桌面操控；关闭则恢复原有默认模式。',
  'Speed up desktop control with action auto-receipts, compact UIA trees, and robust batched waits.':
    '通过动作自回执、精简 UIA 控件树与稳健等待批处理加快桌面操控。',
  'Use Rune on this computer': '在此电脑上使用 Rune',
  'Use Rune': '使用 Rune',
  'Switch to Rune': '切换到 Rune',
  'Could not switch to Rune': '无法切换到 Rune',
  'Installing Rune…': '正在安装 Rune…',
  'Open the new Rune client on this device. Settings, About has the way back.':
    '在此设备上打开全新 Rune 客户端。可随时在“设置 → 关于”中切换回来。',
  'Applies to this device only. Other devices keep their own choice.':
    '仅应用于当前设备，其他设备保留各自的选择。',
  Updates: '更新',
  'Current build and update status.': '当前版本与更新状态。',
  'Current server build.': '当前服务器版本。',
  'Your Trellis version, and a check for a newer one.': '查看当前 Trellis 版本并检查是否有新版本。',
  Version: '版本',
  'Server version': '服务器版本',
  'Release channel': '发布通道',
  'Release channel and automatic update checks.': '选择更新通道和自动更新检查。',
  'Choose the Stable or Nightly update track.':
    '选择稳定版（Stable）或抢先体验版（Early Access）通道。',
  Stable: '稳定版',
  Nightly: '抢先体验版',
  'Early Access': '抢先体验版',
  'Early Access builds are coming soon. Please stay on Stable for now.':
    '抢先体验版流水线即将上线，当前建议保持使用稳定版。',
  'Production releases. Most reliable.': '正式发布版本，最稳定可靠。',
  'Automated main-branch builds.': '抢先体验版：主分支自动构建。',
  'Recommended — finished, tested releases.': '推荐——经过完整测试的正式版本。',
  'The very latest changes every day — expect breakage.': '每日最新改动——可能存在不稳定情况。',
  'Check for updates automatically': '自动检查更新',
  'Automatically check for updates.': '自动检查是否有可用更新。',
  'Trellis checks for a new version from time to time.': 'Trellis 会定期检查新版本。',
  'Preparing the update': '正在准备更新',
  'Download progress': '下载进度',
  'Update download failed': '更新下载失败',
  'Update install failed': '更新安装失败',
  'Update ready to install': '更新已就绪，可以安装',
  'Update available': '发现新版本',
  'Nightly update available': '发现抢先体验版更新',
  'Install and restart': '安装并重启',
  'Install update': '安装更新',
  'Skip this version': '跳过此版本',
  Download: '下载',
  'Download portable zip': '下载便携版压缩包',
  'Preparing…': '准备中…',
  'Downloading…': '下载中…',
  "What's new": '查看更新内容',
  'Go to manual download': '前往手动下载',
  "You're using the portable version. Download the new zip and extract it over the current folder to update.":
    '当前为便携绿色版，请下载新版压缩包覆盖运行',
  'Trellis restarts to install it, and running terminal sessions close.':
    'Trellis 将重启以安装更新，正在运行的终端会话会关闭。',
  'Automatic update is not available. Download and install it from the release page.':
    '无法自动更新，请前往发布页下载并安装。',
  'Update through the AUR with:': '请通过 AUR 更新：',
  'You skipped version': '你已跳过版本',
  'Trellis offers updates again when a newer version is out.':
    '有新版本发布时，Trellis 会再次提示更新。',
  'Remind me tomorrow': '明天提醒我',
  'We will remind you about the update tomorrow.': '我们将在明天再次提醒你更新。',
  'You will not be notified about this version again.': '将不再提醒此版本的更新。',
  'The web client updates together with the termul-server.': '网页端随 termul-server 一同更新。',
  'The web client is served by the termul-server and updates together with it. Reload the page after the server updates.':
    '网页客户端由 termul-server 提供并同步更新。服务器更新后刷新页面即可。',
  'Connect another device': '连接其他设备',
  'Scan a QR code to open this Trellis server on a phone or tablet.':
    '扫描二维码在手机或平板上打开此 Trellis 服务器。',
  'Tunnel address': '隧道地址',
  'Choose a quick tunnel, named Cloudflare tunnel or your own HTTPS URL.':
    '选择快速隧道、命名 Cloudflare 隧道或自定义 HTTPS 地址。',
  'Loading tunnel address': '正在加载隧道地址',
  'Quick tunnel': '快速隧道',
  'Named Cloudflare tunnel': '命名 Cloudflare 隧道',
  'Use my own URL': '使用自定义 URL',
  'Tunnel ID': '隧道 ID',
  'Credentials file path': '凭据文件路径',
  'HTTPS URL': 'HTTPS 地址',
  Hostname: '主机名',
  Server: '服务器',
  'Address, port and update channel for this Trellis server.':
    '此 Trellis 服务器的地址、端口与更新通道。',
  'Loading server settings': '正在加载服务器设置',
  'Localhost only (127.0.0.1)': '仅本机（127.0.0.1）',
  'Only this machine can connect directly. Safest default.':
    '仅允许本机直接连接，最安全的默认选项。',
  'All interfaces (0.0.0.0)': '所有网络接口（0.0.0.0）',
  'Listen on every network interface. Other devices on your LAN can reach the port.':
    '监听所有网卡接口，局域网内的其他设备也可访问此端口。',
  Logs: '日志',
  'Logs and bug reports': '日志与问题反馈',
  'Application log': '应用日志',
  'Diagnostics for troubleshooting issues.': '用于排查问题的诊断工具。',
  'Export or copy application logs to troubleshoot issues.': '导出或复制应用日志以协助排查问题。',
  'Copy log contents': '复制日志内容',
  'Export log': '导出日志',
  'Show log folder': '打开日志目录',
  'Report a bug': '反馈问题',
  'File an issue with a redacted diagnostics bundle.': '附带脱敏诊断包提交问题报告。',
  'Copy the log, save a copy, or open the folder that holds it.':
    '复制日志、另存副本或打开日志所在文件夹。',
  'Copy the log. It lives on the server host.': '复制日志（日志位于服务器主机上）。',
  'Logs live on the server host. Export and the log folder are available in the desktop app.':
    '日志存储在服务器主机上，导出和打开日志目录仅在桌面端可用。',

  // Project Settings
  'Basic project identification and location.': '项目基本信息与磁盘位置。',
  'Basic project identification.': '项目基本信息。',
  'Name, folder on disk, and sidebar color.': '名称、磁盘文件夹与侧边栏颜色。',
  'Project name': '项目名称',
  'Project Name': '项目名称',
  'Root directory': '根目录',
  'Root Directory': '根目录',
  'Project location on disk.': '项目在磁盘上的路径。',
  'Project color': '项目颜色',
  'Project color and appearance.': '项目颜色与外观。',
  'Marks this project in the sidebar.': '用于在侧边栏标识此项目。',
  Color: '颜色',
  'Secrets and config injected into your shell session.': '注入到 Shell 会话中的密钥与配置变量。',
  'Secrets and config injected into your shell session. Secret values are cleared on app restart until secure storage is added.':
    '注入到 Shell 会话中的密钥与配置。在安全存储上线前，敏感值会在应用重启时清除。',
  'Add variables by hand, or import them from the .env file in the project root.':
    '手动添加变量，或从项目根目录的 .env 文件导入。',
  'No environment variables': '暂无环境变量',
  'Add variable': '添加变量',
  'Import from .env': '从 .env 导入',
  'Directories to symlink from the project root into worktrees.':
    '从项目根目录符号链接到工作树的目录列表。',
  'Directories to symlink from the project root into worktrees, so shared dependencies such as node_modules work without reinstalling.':
    '从项目根目录符号链接到各工作树的目录，让 node_modules 等共享依赖无需重复安装。',
  'New worktrees link these from the project root instead of reinstalling them. Sync finds ignored folders such as node_modules.':
    '新建工作树会直接从项目根目录链接这些文件夹，避免重复安装。同步可自动发现 node_modules 等忽略目录。',
  'No linked directories': '暂无链接目录',
  'Add directory': '添加目录',
  Common: '常用',
  'Common:': '常用：',
  '(optional)': '（可选）',
  '(empty)': '（空）',
  'None yet.': '暂无。',
  'None yet': '暂无',
  'Not now': '暂不',
  Undo: '撤销',
  Added: '已添加',
  Default: '默认',
  Other: '其他',
  Name: '名称',
  Mode: '模式',
  Plan: '方案',
  Source: '来源',
  Publisher: '发布者',
  Repository: '代码仓库',
  Tools: '工具',
  Steps: '步骤',
  'More info': '更多信息',
  'Read more': '了解更多',
  Edit: '编辑',
  Delete: '删除',
  Remove: '移除',
  Rename: '重命名',
  Connected: '已连接',
  'Session ready': '会话就绪',
  'Turn on anyway': '仍然开启',
  'Nothing was saved.': '未保存任何更改。',
  'Filter by name or description': '按名称或描述筛选',
  'Folders from this computer': '本机目录',
  'Ask first': '先询问',
  'Browser prompts': '浏览器询问规则',
  'Desktop control': '桌面操控开关',
  'Desktop prompts': '桌面操控询问',

  // Wave 2-B: permission tiers and mode labels
  'Permission mode': '权限模式',
  'Plan mode': '方案模式',
  'Ask for approval': '请求批准',
  'Accept edits': '接受编辑',
  'Full access': '完全访问',
  'This engine does not support this permission tier': '当前引擎不支持此权限档位',
  'Ask before editing files or running commands.': '修改文件或运行命令前先询问。',
  'Auto-accept file edits; running commands and risky actions still ask.':
    '自动接受文件编辑；运行命令和危险操作仍会询问。',
  'Run without asking (use with care).': '无需询问即可运行（请谨慎使用）。',

  // Usage analytics (#171)
  Overview: '概览',
  'Overview · All enabled': '概览 · 全部已启用',
  'All enabled accounts': '全部已启用账号',
  'Account drill-down': '单账号下钻',
  'Select usage scope': '选择统计范围',
  Excluded: '未计入',
  'Include in overview': '计入总览',
  'Time range': '时间范围',
  '7d': '7 天',
  '30d': '30 天',
  '90d': '90 天',
  Updated: '更新于',
  'Updating…': '更新中…',
  'Refresh usage analytics': '刷新用量数据',
  Refresh: '刷新',
  'Key usage metrics': '核心用量指标',
  'Total tokens': 'Token 总量',
  'Estimated cost': '预计成本',
  'Cache hit rate': '缓存命中率',
  'Active days': '活跃天数',
  'Sessions & turns': '会话与轮次',
  'No accounts included in overview': '未选中统计账号',
  'No input tokens yet': '暂无输入 Token',
  'Partial model pricing': '部分模型暂无定价',
  'Pricing estimate details': '费用估算说明',
  'Some models have no published unit price. Estimated cost reflects priced models only.':
    '所选范围包含未公开单价的模型，预计成本仅基于已知单价模型估算。',
  'Estimated from published model token rates.': '基于公开模型 Token 单价估算。',
  'Usage activity and token breakdown': '消耗趋势与 Token 结构',
  'Daily intensity': '每日强度',
  Less: '少',
  More: '多',
  'Token breakdown': 'Token 结构',
  'Token composition bar': 'Token 结构比例条',
  'Cached read': '缓存读取',
  'Fresh input': '新输入',
  Output: '输出',
  Reasoning: '推理',
  Tokens: 'Token 消耗',
  Cost: '预计成本',
  Sessions: '会话数',
  'Accounts & providers': '账号与供应商',
  'Sort accounts': '账号排序方式',
  'By tokens': '按 Token',
  'By cost': '按费用',
  'No recorded activity': '尚无活跃记录',
  'Pricing data unavailable for this model': '该模型暂无定价数据',
  'Model breakdown': '模型消耗分布',
  'No model activity recorded in this time range.': '该账号在所选时间范围内暂无模型消耗记录。',
  'No cache data': '暂无缓存数据',
  'Active projects': '活跃项目归因',
  'No project sessions recorded in this time range.': '所选时间范围内暂无关联项目会话记录。',
  'No usage recorded yet': '暂无用量记录',
  'Start an agent chat or run a supported CLI and historical token consumption and cost analytics will appear here.':
    '开始智能体对话或运行受支持的 CLI 后，这里将自动汇总历史 Token 消耗与成本分析。',
  'No accounts are currently included in the overview.':
    '当前未将任何账号计入总览统计，上方指标暂为空。',
  'Restore all': '恢复全部启用',
  'Could not load usage analytics.': '无法加载用量分析数据。',
  'Could not save overview preference.': '无法保存总览统计偏好。',
  'Could not restore some accounts.': '部分账号未能恢复计入总览。'
}
