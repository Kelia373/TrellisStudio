/**
 * Simplified Chinese for the surfaces added in Phase 1.5, Phase 2A and the
 * provider graduation: MCP encryption and import, the bot panel, the
 * provider sheet and the launcher's bot picker.
 *
 * Keys are the exact English strings the components render, because the
 * translator matches whole strings against this dictionary.
 */
export const ZH_CN_FEATURES: Record<string, string> = {
  // Experimental page
  Features: '功能预览',
  'Off by default. Turning one on adds its entry points; turning it off hides them and leaves the rest of the app as it was.':
    '默认关闭。打开后会出现对应入口；关闭后入口消失，应用其余部分保持原样。',
  Bot: 'bot',
  'The bot surface, in preview. Nothing else in the app changes while it is off.':
    'bot 功能预览。关闭时应用其它部分不受影响。',
  'Applies to this device only. Other devices keep their own choice.':
    '仅对本设备生效，其它设备保留各自的选择。',
  'Try the Rune client': '试用 Rune 客户端',
  'Open the new Rune client on this device. Settings, About has the way back.':
    '在本设备打开新的 Rune 客户端。Settings → About 可以切回。',

  // MCP server form and dialog
  'Add MCP server': '添加 MCP 服务器',
  'Edit MCP server': '编辑 MCP 服务器',
  'Add MCP servers': '添加 MCP 服务器',
  'Add server': '添加服务器',
  'Use the form': '使用表单',
  'Edit as JSON': '以 JSON 编辑',
  'Import JSON instead': '改为导入 JSON',
  'Change how Trellis reaches this server.': '修改 Trellis 连接该服务器的方式。',
  'Where does this server run? The setup page or README usually tells you.':
    '这个服务器运行在哪里？安装页或 README 通常会说明。',
  'Edit this server as JSON. Unknown fields are dropped on save.':
    '以 JSON 编辑该服务器。保存时会丢弃无法识别的字段。',
  'Paste a Claude Desktop "mcpServers" config or a single server object.':
    '粘贴 Claude Desktop 的 "mcpServers" 配置，或单个服务器对象。',
  'The form holds one valid server. Fix the JSON, or save it from here.':
    '表单里只有一个有效服务器。请修正 JSON，或直接从表单保存。',
  'No MCP servers found in the JSON.': 'JSON 中没有找到 MCP 服务器。',
  'Edit expects a single server object — remove the "mcpServers" wrapper.':
    '编辑模式只接受单个服务器对象——请去掉 "mcpServers" 外层。',
  'Edit expects exactly one server object.': '编辑模式只接受一个服务器对象。',
  "Only add servers from developers you trust. A server's tools can read and change things on your":
    '只添加你信任的开发者提供的服务器。服务器的工具可以读取和修改你的',
  'Environment values and headers are saved in app data unless you select Encrypt, which keeps the':
    '环境变量和请求头默认保存在应用数据里；勾选“加密”后改为保存在',
  'Where the server runs': '服务器运行位置',
  'On the internet': '在互联网上',
  'On this computer': '在这台电脑上',
  'The server is hosted for you. You paste a link and sign in.':
    '服务器由服务方托管。粘贴链接并登录即可。',
  'Trellis starts the server with a command, like npx or uvx.':
    'Trellis 用命令启动服务器，例如 npx 或 uvx。',
  'Trellis runs it on this computer.': 'Trellis 在本机运行它。',
  'Trellis runs it on the computer that hosts this workspace.':
    'Trellis 在托管此工作区的电脑上运行它。',
  'Environment variable': '环境变量',
  'Header name': '请求头名称',
  'Needs a name.': '需要名称。',
  'Needs a value.': '需要值。',
  Encrypt: '加密',
  Encrypted: '已加密',
  'Save this value in the encrypted vault instead of app data.':
    '把这个值存入加密保险库，而不是应用数据。',
  'API keys and settings the server reads. Select Encrypt to keep a value in the encrypted':
    '服务器读取的 API key 和设置。勾选“加密”可把值保存在加密',
  'Most hosted servers (Linear, Notion, Asana) use browser sign-in. Pick API key only if the':
    '多数托管服务器（Linear、Notion、Asana）使用浏览器登录。只有文档要求时才选 API key，',
  'Picked from the URL. Change it only if the docs say SSE and the URL does not end in':
    '根据 URL 自动判断。仅当文档说明是 SSE 且 URL 不以该后缀结尾时才需要修改',
  'Shown in the server list and in chat tool calls.': '显示在服务器列表和聊天工具调用中。',
  'Could not save the MCP server. Your previous settings were restored.':
    '无法保存 MCP 服务器，已恢复之前的设置。',
  'Could not save the MCP servers. Your previous settings were restored.':
    '无法保存 MCP 服务器，已恢复之前的设置。',
  'MCP server updated — open chats keep their current tools':
    'MCP 服务器已更新——已打开的会话继续使用当前工具',
  'Show all': '显示全部',

  // MCP import
  'Import from another app': '从其它应用导入',
  'Nothing was imported. The servers may already be in Trellis.':
    '没有导入任何内容，这些服务器可能已在 Trellis 中。',
  'Tokens moved into the encrypted vault. Start a new chat to use these servers.':
    '令牌已移入加密保险库。新建会话后即可使用这些服务器。',
  'Checked Cursor, Claude, Command Code and Windsurf.':
    '已检查 Cursor、Claude、Command Code 和 Windsurf。',
  'Already in Trellis': '已在 Trellis 中',
  'From the apps on this computer. Tokens are moved into the encrypted vault; Trellis':
    '来自本机上的这些应用。令牌会移入加密保险库；Trellis',

  // Bot panel
  'No bots yet': '还没有 bot',
  'A bot keeps its own instructions, memory and skills, and runs on an agent you choose.':
    'bot 有自己的指令、记忆和技能，并运行在你选择的 Agent 上。',
  'A chat can run as a bot. Its SOUL.md is the only page that says how it works.':
    '会话可以以 bot 的身份运行。SOUL.md 是唯一说明它如何工作的页面。',
  '1 bot': '1 个 bot',
  'New bot': '新建 bot',
  'Create from template': '从模板创建',
  'Edit bot': '编辑 bot',
  'Name, engine, memory and permissions': '名称、引擎、记忆与权限',
  'Delete bot': '删除 bot',
  'Could not delete the bot': '无法删除 bot',
  'Could not delete the bots': '无法删除 bot 列表',
  'Mail threads': '协作线程',
  'Could not read the bots': '无法读取 bot 列表',
  'Could not save the bot': '无法保存 bot',
  'Could not save the bot files': '无法保存 bot 文件',
  'Could not save the profile': '无法保存共享画像',
  'Saved the shared profile': '已保存共享画像',
  'The preview could not be compiled': '无法生成预览',
  'A bot needs a name': 'bot 需要一个名称',
  'e.g. Release notes': '例如：发布说明',
  'The files are created with the bot; you write SOUL.md afterwards.':
    '创建 bot 时会生成这些文件；之后由你来写 SOUL.md。',
  'Runs on': '运行于',
  'Agent id, when the chat should reuse one': 'Agent id（需要复用时的可选填写）',
  'Choose a provider': '选择提供商',
  'Model (optional)': '模型（可选）',
  'Choose the API provider this bot runs on': '选择该 bot 使用的 API 提供商',
  'Include the shared profile': '包含共享画像',
  'USER.md applies to every bot that asks for it.': 'USER.md 对所有勾选它的 bot 生效。',
  'MCP servers': 'MCP 服务器',
  'Everything a chat gets': '与普通会话相同',
  'Only the ones I pick': '仅使用我勾选的',
  'No MCP servers are configured on this host.': '本机还没有配置 MCP 服务器。',
  // Private MCP servers inside .trellis/bot-tools.json
  'Private MCP servers': '私有 MCP 服务器',
  'Servers that belong to this bot only, stored in .trellis/bot-tools.json. They never change the global MCP list.':
    '仅属于该 bot 的服务器，保存在 .trellis/bot-tools.json，不会改动全局 MCP 列表。',
  'Loading private MCP servers...': '正在加载私有 MCP 服务器...',
  'No private MCP servers yet.': '还没有私有 MCP 服务器。',
  'Add private MCP': '添加私有 MCP',
  Type: '类型',
  'Save private MCP': '保存私有 MCP',
  "Saved to this bot's .trellis/bot-tools.json only. The global MCP list is never modified.":
    '仅保存到该 bot 的 .trellis/bot-tools.json，不会改动全局 MCP 列表。',
  'Saved private MCP servers to .trellis/bot-tools.json.':
    '已将私有 MCP 服务器保存到 .trellis/bot-tools.json。',
  'Could not load the private MCP servers.': '无法加载私有 MCP 服务器。',
  'Could not save the private MCP servers.': '无法保存私有 MCP 服务器。',
  'A private MCP server needs a name.': '私有 MCP 服务器需要名称。',
  'A private MCP server with this name already exists.': '已存在同名的私有 MCP 服务器。',
  'A stdio private MCP server needs a command.': 'stdio 私有 MCP 服务器需要命令。',
  'An http or sse private MCP server needs a URL.': 'http 或 sse 私有 MCP 服务器需要 URL。',
  Skills: '技能',
  'This bot has no skills yet. Add them under its skills folder.':
    '该 bot 还没有技能。可在它的 skills 目录下添加。',
  'What it may do': '权限倾向',
  'Read only': '只读',
  'Write in the project': '项目内可写',
  'Write in a worktree': '在 Worktree 中写入',
  Memory: '记忆',
  'Trellis memory': 'Trellis 统一记忆',
  'The engine’s own memory': '沿用引擎自身记忆',
  'No memory': '不使用记忆',
  'Edit the shared profile': '编辑共享画像',
  'Shared profile': '共享画像',
  'USER.md is included by every bot that asks for it: who you are and what you expect.':
    'USER.md 会被所有勾选它的 bot 包含：你是谁、你有什么期望。',
  'SOUL.md is the only page that says how the bot works. MEMORY.md is one dated fact per':
    'SOUL.md 是唯一说明 bot 如何工作的页面。MEMORY.md 一行一条带日期的事实',
  'SOUL.md, the shared profile when included, the memory notes inside their fence, and the':
    'SOUL.md、按需包含的共享画像、围栏中的记忆笔记，以及',
  'what a chat carries': '会话实际携带的内容',
  'No token estimate is made.': '不做 Token 估算。',

  // Provider sheet
  'API accounts': 'API 账号',
  'No API accounts': '还没有 API 账号',
  'Add API account': '添加 API 账号',
  'New API account': '新建 API 账号',
  'Edit API account': '编辑 API 账号',
  'Add an OpenAI-compatible or Anthropic API account. Its models appear in the chat model picker.':
    '添加 OpenAI 兼容或 Anthropic API 账号，其模型会出现在聊天的模型选择器中。',
  "Keys go to this host's vault. A reply only ever says whether one is stored.":
    '密钥保存在本机保险库，接口回复只会说明是否已保存。',
  'Key saved': '密钥已保存',
  'No key': '未保存密钥',
  'Key saved · OpenAI-compatible': '密钥已保存 · OpenAI 兼容',
  'Key saved · Anthropic': '密钥已保存 · Anthropic',
  'No key · OpenAI-compatible': '未保存密钥 · OpenAI 兼容',
  'No key · Anthropic': '未保存密钥 · Anthropic',
  Test: '测试',
  'Testing…': '正在测试…',
  'Discovering…': '正在探测…',
  'Default model': '默认模型',
  'First listed model': '列表中的第一个模型',
  Unchanged: '保持不变',
  'Save an API endpoint, its models, and the coding agent that runs it.':
    '保存 API 端点、模型列表及运行它的编程智能体。',
  'Save an API endpoint, verify connectivity, and pair it with an installed coding agent.':
    '保存 API 端点、验证连通性，并搭配本机已安装的编程智能体。',
  'Only locally installed agents compatible with this API protocol are listed.':
    '仅列出本机已安装且支持当前 API 协议的智能体。',
  'Checking installed agents…': '正在检查已安装智能体…',
  'No compatible agent': '暂无兼容智能体',
  'Go to Agents': '前往「智能体」页安装',
  'Choose agent': '选择智能体',
  'Verify the endpoint and API key before saving.': '保存前可先测试端点与密钥是否连通。',
  'Test connection': 'API 存活测试',
  'Enter an API key first to test the connection.': '请先填写 API 密钥再测试连接。',
  'Could not reach the API endpoint.': '无法连接到该 API 端点。',
  Balance: '余额',
  Refresh: '刷新',
  'Refresh usage': '刷新额度',
  'Quota is not available right now.': '暂时无法读取额度信息。',
  'Refresh API accounts usage': '刷新 API 账号额度',
  'API accounts are not available right now': '当前无法读取 API 账号',
  'Could not load saved API accounts. Existing chats keep running.':
    '无法加载已保存的 API 账号，现有对话不受影响。',
  'Delete API account?': '删除 API 账号？',
  'Trellis removes this API account and its saved key from this host. Its chat history stays.':
    'Trellis 会从此主机移除该 API 账号及其已保存的密钥，对话记录会保留。',
  'Coding agent': '搭配智能体（Agent）',
  'Agent:': '智能体：',
  'OpenCode (default)': 'OpenCode（默认）',
  'Choose which coding agent runs this API (OpenCode by default; can also pair with Codex or Claude Code based on the protocol).':
    '选择用哪个编程智能体来运行这套 API（默认 OpenCode，也可按协议配给 Codex / Claude Code 等）',
  'OpenAI-compatible': 'OpenAI 兼容',
  'A provider needs a name.': '提供商需要一个名称。',
  'The base URL must start with http:// or https://.': 'Base URL 必须以 http:// 或 https:// 开头。',
  'List the models this endpoint serves, one per line.': '每行一个该端点提供的模型。',
  'The default model must be one of the listed models.': '默认模型必须是已列出的模型之一。',
  'Could not read the API accounts': '无法读取 API 账号列表',
  'Could not save the API account': '无法保存 API 账号',
  'e.g. Work relay': '例如：办公中转',
  'Base URL': 'Base URL',
  Models: '模型',
  'Discover models': '探测模型',
  'One model id per line. Discover fills this from the provider.':
    '每行一个模型 id。“探测模型”会从提供商读取并填入。',
  'Add the base URL first': '请先填写 Base URL',
  'Add the API key first': '请先填写 API Key',
  'Could not read the models': '无法读取模型列表',
  'The provider returned no models': '提供商没有返回任何模型',
  'Found 1 model': '找到 1 个模型',
  '(saved; leave empty to keep it)': '（已保存；留空则保持不变）',
  '(optional here)': '（此处可选）',
  'Remove saved key': '移除已保存的密钥',
  'Key will be removed': '保存后将移除密钥',
  'Stored in this host’s vault, never shown again. Leaving the field empty keeps a saved key.':
    '保存在本机保险库，之后不再显示。留空表示保留已保存的密钥。',
  "Stored in this host's vault, never shown again. Leaving the field empty keeps a saved key.":
    '保存在本机保险库，之后不再显示。留空表示保留已保存的密钥。',
  'Trellis stores the endpoint and the models; OpenCode 2.x runs the model channel with':
    'Trellis 保存端点与模型；OpenCode 2.x 使用',
  'Ready: OpenCode 2.x is installed and this provider has a key.':
    '就绪：已安装 OpenCode 2.x，且该提供商已保存密钥。',
  'OpenCode 2.0 or newer is not installed on this host.': '本机未安装 OpenCode 2.0 或更新版本。',
  'This provider has no key yet. Add one, then test again.':
    '该提供商还没有密钥。填写后再测试一次。',
  'Not ready.': '尚未就绪。',

  // Launcher
  'Run as bot': '以 bot 身份运行',
  'No bot': '不使用 bot',

  // Rail: the Bots section (keep "Bots" in English on purpose)
  'Same as chat': '与聊天相同',
  'Ask for approval': '请求批准',
  'Full access': '完全访问',
  "Choose whether a bot chat keeps the chat's own mode, asks for approval, or gets full access.":
    '选择 Bot 对话保持聊天自身模式、请求批准，还是完全访问。',
  'The mode a new chat with this bot starts in.': '此 Bot 的新对话起始模式。',
  'Pause bot': '暂停 bot',
  'Resume bot': '恢复 bot',
  'The file was updated on disk. Refresh it before saving again.': '文件已被更新，请刷新后再保存',
  'Could not pause the bot': '无法暂停 bot',
  'Could not resume the bot': '无法恢复 bot',
  Bots: 'Bots',
  'No bots yet.': '还没有 bot。',
  'Open folder': '打开文件夹',
  'Bot settings': 'bot 设置',
  'Bot settings sections': 'bot 设置分页',
  'Choose an agent for this bot first': '请先为该 bot 选择 Agent',
  'Could not start the chat': '无法开始对话',
  'Starting the chat timed out': '开始对话超时',
  'The agent did not answer in time. Check that it is installed and signed in, then try again.':
    'Agent 未能及时响应。请检查它是否已安装并完成登录，然后重试。',
  'Starting…': '正在开始…',
  'Starting engine…': '正在启动引擎…',
  'Applying model…': '正在应用模型…',
  'Thinking…': '思考中…',
  'Needs you': '需要你处理',
  'Nothing needs you right now.': '目前没有需要你处理的事项。',
  'Items waiting on your decision will show up here.': '等待你决定的事项会显示在这里。',
  'Nothing closed yet.': '暂无已关闭事项。',
  'Completed items will be listed here.': '已完成的事项会列在这里。',
  'No automations yet.': '暂无自动化。',
  'Scheduled and event-driven runs for this bot will appear here.':
    '此 Bot 的定时与事件触发运行会显示在这里。',
  'Items and automations for this bot will live here. Nothing is connected yet, so every section is empty.':
    '此 Bot 的事项与自动化将显示在这里。目前尚未接入任何来源，因此各区块均为空。',
  'Tools, MCP servers and connector settings for this bot live in Bot settings.':
    '此 Bot 的工具、MCP 服务器与连接器设置位于 Bot 设置中。',
  'Manage tools and MCP': '管理工具与 MCP',
  "Send a message in this Bot's workspace to start its first chat.":
    '在此 Bot 的工作区中发送一条消息即可开始它的第一个对话。',
  'Could not open the bot folder': '无法打开 bot 文件夹',

  // A bot's tree in the Rail, and its own pages
  'No chats': '暂无聊天',
  '1 chat': '1 个聊天',
  'Main chat': '主聊天',
  'Open chat': '打开会话',
  Restart: '重新开始',
  'Delete chat': '删除会话',
  'Restart main chat': '重新开始主聊天',
  'New main chat': '新建主聊天',
  'Not started': '尚未开始',
  'Search bots': '搜索 bot',
  'No bots match': '没有匹配的 bot',
  'New chat': '新建聊天',
  Home: '主页',
  'Not connected': '未连接',
  Soul: '灵魂',
  'Soul and memory': '灵魂与记忆',
  Access: '访问权限',
  Enabled: '已启用',
  Permission: '权限',
  Inherited: '继承自聊天',
  'No skills': '暂无技能',
  'No files': '暂无文件',
  Shared: '共享',
  'The bot folder': 'bot 文件夹',
  'An ACP agent': '一个 ACP 智能体',
  'Agent id': '智能体 ID',
  'Provider id': '提供方 ID',
  'Launch flags': '启动参数',
  'Default working directory': '默认工作目录',
  'Custom API provider': '自定义 API 提供商',
  'Choose an agent': '选择智能体',
  'API provider': 'API 提供商',
  'No agents are configured on this host. Add one in Settings, Agents.':
    '这台主机还没有配置智能体。请先在「设置 → 智能体」中添加。',
  'Add an API provider in Settings, then pick it here.':
    '先在「设置 → 提供商」中添加 API 提供商，再回到这里选择。',
  'Injection preview': '注入预览',
  'Compiling…': '正在编译…',
  'Topic files': '主题文件',
  'Topic name': '主题名称',
  'New topic': '新建主题',
  'Save topic': '保存主题',
  'Skill files': '技能文件',
  'Skill name': '技能名称',
  'New skill': '新建技能',
  'Save skill': '保存技能',
  'Use lowercase letters, digits, dashes and underscores': '只能使用小写字母、数字、短横线和下划线',
  'Could not save the skill': '无法保存该技能',
  'Delete bot…': '删除 bot…',
  'No chats yet.': '还没有聊天。',
  'No topic files yet.': '还没有主题文件。',
  'A bot keeps its own instructions, memory and skills.': 'bot 有自己的指令、记忆和技能。',
  'The folder is created with the bot.': '保存 bot 时会创建文件夹。',
  'Its SOUL.md is the only page that says how it works; its memory and skills are files in its own folder.':
    'SOUL.md 是唯一说明它如何工作的页面；记忆和技能都是它自己文件夹里的文件。',
  'A registry of connectors is coming. Until then nothing can be connected here, and a bot reaches other services only through the MCP servers under Tools.':
    '连接器注册表仍在开发中。在此之前这里无法连接任何服务，bot 只能通过“工具”里的 MCP 服务器访问其他服务。',
  "Every file lives in the bot's folder; a skill is a folder with its own SKILL.md.":
    '所有文件都在 bot 的文件夹里；技能是一个带 SKILL.md 的文件夹。',
  'One flag per line; the host passes each as its own argument.':
    '每行一个参数，主机把每个参数单独传入。',
  'The agent a new chat starts with': '新聊天默认使用的智能体',
  "The bot's own folder when empty": '留空时使用 bot 自己的文件夹',
  'The same limit every chat can ask for: reading only, writing in the workspace, or writing in a worktree.':
    '与其他聊天相同的权限上限：只读、在工作区内写入，或在 Worktree 中写入。',
  "Where a chat as this bot starts. The bot's folder holds its notes and skills.":
    '以该 bot 身份开始的聊天所在目录。bot 文件夹存放它的笔记和技能。',
  'The shared profile, included by every bot that asks for it.':
    '共享档案，所有勾选包含它的 bot 都会带上。',
  'This bot has no skills yet. A skill is a folder under skills/ with its own SKILL.md.':
    '这个 bot 还没有技能。技能是 skills/ 下带 SKILL.md 的文件夹。',
  'Delete this bot? Its SOUL.md, memory and skills are removed with it.':
    '删除这个 bot？它的 SOUL.md、记忆和技能会一并删除。',
  'Its folder, SOUL.md, memory and skills are removed with it.':
    '它的文件夹、SOUL.md、记忆和技能会一并删除。',
  'Offered in the Rail': '在侧边栏中显示',
  'A paused bot keeps its files and stays in this list.':
    '暂停的 bot 保留文件，并继续留在此列表中。',
  'Paused · not in the Rail': '已暂停 · 不在侧边栏',
  '1 file': '1 个文件',
  '1 line': '1 行',
  '0 lines': '0 行',
  '1 MCP server': '1 个 MCP 服务器',
  'Every bot is paused': '所有 bot 都已暂停',
  'Could not save the page': '无法保存该页面',
  'Create bot': '创建 bot',
  'Offered in the Rail. A paused bot keeps its files.': '在侧边栏中显示。暂停的 bot 仍保留其文件。',
  'Add a provider in Settings → Providers first.': '先在「设置 → 提供商」中添加一个，再回来选择。',

  // Bot avatar picker
  Avatar: '头像',
  'Pick a look and color': '选择造型与背景色',
  Shuffle: '随机换一个',
  Character: '造型',
  Background: '背景色',
  'Customize bot avatar': '自定义 bot 头像',

  // Bot workspace, context menu, new bot dialog & full-screen bot settings
  'Copy path': '复制路径',
  'Path copied': '路径已复制',
  'Who is it, and what does it do? (optional)': '它是谁，负责做什么（选填）',
  'Describe its role, tone and boundaries. Written to SOUL.md on create.':
    '描述它的角色、语气与边界。创建后会自动写入 SOUL.md。',
  'Could not save SOUL.md': '无法保存 SOUL.md',
  'From template': '从模板创建',
  'Blank bot': '空白 Bot',
  'Creation mode': '创建方式',
  'Loading templates…': '正在加载模板…',
  'Could not load templates. You can still create a blank bot.': '模板加载失败，仍可创建空白 Bot。',
  'Edit the template instructions before creating.': '创建前可按需修改模板指令。',
  'Starter prompt': '首发示范指令',
  'Use starter prompt': '使用首发示范指令',
  'Model and permissions': '模型与权限',
  'Tools and skills': '工具与技能',
  Persona: '人格与记忆',
  Identity: '身份信息',
  'Bot folder': 'bot 目录',
  'Danger zone': '危险操作',
  'Save files': '保存文件',
  'Default agent': '默认智能体',
  'Avatar, name, visibility and managed folder.': '头像、名称、侧边栏可见性与托管目录。',
  'The model this bot runs on and what it may change.': '该 bot 使用的模型及默认写入权限。',
  'SOUL.md instructions, shared profile and compiled preview.':
    'SOUL.md 指令、共享画像与编译注入预览。',
  'Memory strategy, MEMORY.md and topic notes.': '记忆策略、MEMORY.md 与主题笔记文件。',
  'MCP servers and skill folders this bot can reach.': '该 bot 可调用的 MCP 服务器与技能目录。',
  'External channels and integrations for this bot.': '该 bot 的外部渠道与连接器集成。',
  'How this bot appears in the sidebar and across its chats.':
    '该 bot 在侧边栏与聊天中的展示方式。',
  'Pick a Thumbs character and soft background color.': '选择一个 Thumbs 造型和柔和背景色。',
  'Display name shown in the Bots sidebar.': '显示在 Bots 侧边栏中的名称。',
  'Managed automatically by the host. Switching to this bot opens this folder in the file explorer.':
    '由宿主自动托管。切换到该 bot 时，右侧文件浏览器会自动打开此目录。',
  'Permanently remove this bot and all files inside its folder.':
    '永久删除该 bot 及其目录中的全部文件。',
  'Choose the agent and model new chats with this bot start on.':
    '选择以该 bot 发起新聊天时默认使用的智能体与模型。',
  'Uses the same model selector as the chat composer.': '复用聊天输入框同款模型选择器。',
  'Default write boundary when this bot runs tools.': '该 bot 运行工具时的默认写入权限边界。',
  'What a session bound to this bot carries as standing instructions.':
    '绑定到该 bot 的会话实际携带的常驻指令。',
  'Choose how this bot remembers facts across sessions.': '选择该 bot 跨会话记忆事实的方式。',
  'Trellis memory keeps MEMORY.md and topic files in the bot folder.':
    'Trellis 统一记忆会在 bot 目录中维护 MEMORY.md 与主题文件。',
  'Longer notes stored under memory/<topic>.md.': '较长笔记保存在 memory/<topic>.md 中。',
  'Choose whether this bot inherits every chat server or uses a picked subset.':
    '选择继承聊天全部 MCP 服务器，或仅启用勾选的子集。',
  'Skills live under skills/<name>/SKILL.md in the bot folder.':
    '技能存放在 bot 目录的 skills/<name>/SKILL.md 中。',
  'External chat and issue-tracker bridges for this bot.': '该 bot 的外部聊天与工单桥接。',
  'Customize bot avatar and background color.': '自定义 bot 头像与背景色。',
  'Copy path or open the bot folder in your file manager.': '复制路径或在文件管理器中打开目录。',
  'Remove this bot and all its files.': '删除该 bot 及其所有文件。',
  'Choose the agent and model this bot runs on.': '选择该 bot 使用的智能体与模型。',
  'Read only, write in project, or write in a worktree.': '只读、项目内可写或在 Worktree 中写入。',
  'Standing instructions that define how the bot works.': '定义 bot 工作方式的常驻指令。',
  'MEMORY.md and topic files under memory/.': 'MEMORY.md 与 memory/ 下的主题文件。',
  'MCP servers and skills under skills/.': 'MCP 服务器与 skills/ 下的技能文件。',
  'External connectors registry status.': '外部连接器注册表状态。',

  // PR #22 follow-ups: lazy-history notice, wake action and graduated bot settings
  'History loaded from disk. Send a message or wake the agent to continue.':
    '历史聊天已从磁盘加载。发送消息或唤醒智能体以继续。',
  'Wake agent': '唤醒智能体',
  'Trellis memory is always on: it keeps MEMORY.md and topic files in the bot folder.':
    'Trellis 统一记忆始终开启：它会在 bot 目录中维护 MEMORY.md 与主题文件。',
  'Shared skills': '共享技能',
  'Shared pool': '共享技能池',
  'Shared skills come from the host pool (the mounted project overrides global). Private skills live under skills/<name>/SKILL.md in the bot folder.':
    '共享技能来自宿主技能池（挂载项目会覆盖全局）。私有技能位于 bot 目录的 skills/<name>/SKILL.md。',

  // Bot Home items and automations
  'In progress': '进行中',
  Planned: '已计划',
  'Nothing in progress.': '目前没有进行中的事项。',
  'Planned and waiting items will show up here.': '已计划和等待中的事项会显示在这里。',
  Reply: '回复',
  Comment: '评论',
  Done: '完成',
  Cancel: '取消',
  'Add a comment…': '添加评论…',
  'Reply…': '回复…',
  Manual: '手动',
  Pause: '暂停',
  Resume: '恢复',
  Run: '运行',
  'New automation': '新建自动化',
  'New automation name': '新自动化名称',
  'Could not create the automation': '无法创建自动化',
  'Could not run the automation': '无法运行自动化',
  'Could not update the automation': '无法更新自动化',
  'Could not update the item': '无法更新事项',
  'Automation runs health': '自动化运行状态',
  'No automation runs yet.': '暂无自动化运行。',
  'Failures and runs that need you are highlighted here; routine successes stay collapsed.':
    '失败和需要你处理的运行会高亮显示；例行成功的运行默认折叠。',
  '1 routine run': '1 次例行运行',
  'Approval needed': '需要批准',
  Allow: '允许',
  Deny: '拒绝',

  // PR-9B group chat workspaces
  'Bot Groups': 'Bot 小组',
  'New bot group': '新建 Bot 小组',
  'Group settings': '小组设置',
  'No groups yet.': '还没有小组。',
  'Message the group… mention @BotName or @slug to wake a member':
    '给小组发消息…提及 @BotName 或 @slug 以唤醒成员',
  'Only mentioned bots are woken; they read messages since their last reply.':
    '仅被提及的 Bot 会被唤醒；它们会读取上次回复之后的消息。',
  'No messages yet.': '还没有消息。',
  'Mention a bot with @BotName or @slug to start a group turn.':
    '提及 @BotName 或 @slug 来发起小组对话。',

  // Wave 2-B: bot group form dialog and automations empty state
  'A group needs a name': '小组需要一个名称',
  'Could not update the group': '无法更新小组',
  'Could not create the group': '无法创建小组',
  'Members collaborate in one durable chat; only mentioned bots are woken.':
    '成员在同一个持久对话中协作；只有被提及的 bot 会被唤醒。',
  'e.g. Review crew': '例如：评审小组',
  'Description (optional)': '描述（选填）',
  'What this group works on together.': '描述这个小组一起处理的工作。',
  'Member bots': '成员 bot',
  'Mounted project repos': '挂载的项目仓库',
  'No projects yet.': '还没有项目。',
  'Create group': '创建小组',
  'Create in chat': '去聊天创建自动化',
  'No automations yet': '暂无自动化',
  'every weekday at 9, summarize open PRs': '每个工作日 9 点，总结未关闭的 PR',
  'Automations are built in chat. Ask an agent, for example:':
    '自动化在对话中创建。向智能体提出需求，例如：',

  // Bot default project, launcher project picker and removed-worktree notice
  'Default project': '默认项目',
  'New chats start in this project by default. When unset, the Bot uses its last project or the Bot root folder.':
    '新对话默认在这个项目中开始；未设置时沿用上次项目或 Bot 根目录。',
  'Works for ordinary folders and Git projects alike. If the project is unavailable, the chat falls back to the last project or the Bot root folder.':
    '普通文件夹与 Git 项目同样适用；项目失效时自动降级到上次项目或 Bot 根目录。',
  'Not set (last project or Bot root)': '未设置（上次项目或 Bot 根目录）',
  'Clear default project': '清除默认项目',
  'Clear default': '清除',
  'Bot root': 'Bot 根目录',
  '(default)': '（默认）',
  'Worktree removed · showing main project': '原工作区已清理 · 已切回主项目',
  'The previous session folder is unavailable · using the default placement':
    '原会话目录不可用 · 已改用默认位置',
  'That project folder is unavailable · choose another location':
    '该项目目录不可用 · 请选择其他位置'
}
