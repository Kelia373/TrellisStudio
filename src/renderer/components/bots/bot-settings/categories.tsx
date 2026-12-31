import { Bot as BotIcon, Brain, Layers, Plug, Settings, Sparkles, Wrench } from '@/components/icons'
import type { SettingsCategory } from '@/components/settings/SettingsLayout'
import type { SettingsSearchEntry } from '@/lib/settings-search'
import type { AppLanguage } from '@/types/settings'

export const BOT_SETTINGS_CATEGORIES: SettingsCategory[] = [
  {
    id: 'general',
    label: '常规',
    description: '头像、显示名称、启用状态与托管目录。',
    icon: <Settings size={16} />,
    group: '基础'
  },
  {
    id: 'model',
    label: '模型与权限',
    description: '默认运行的智能体模型与权限边界。',
    icon: <BotIcon size={16} />,
    group: '基础'
  },
  {
    id: 'soul',
    label: '灵魂',
    description: 'SOUL.md 角色指令与行为边界。',
    icon: <Sparkles size={16} />,
    group: '设定'
  },
  {
    id: 'memory',
    label: '记忆',
    description: '记忆管理卡片与历史变更记录。',
    icon: <Brain size={16} />,
    group: '设定'
  },
  {
    id: 'connectors',
    label: '连接器',
    description: 'GitHub、Google (Gmail) 等外部平台连接态与单 Bot 启用范围。',
    icon: <Plug size={16} />,
    group: '能力'
  },
  {
    id: 'tools',
    label: '工具',
    description: '选择继承全局 MCP 工具，或仅启用此 Bot 勾选的全局工具。',
    icon: <Wrench size={16} />,
    group: '能力'
  },
  {
    id: 'skills',
    label: '技能',
    description: '选择继承全局技能，或仅启用此 Bot 勾选的全局技能。',
    icon: <Layers size={16} />,
    group: '能力'
  }
]

export const BOT_SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  {
    categoryId: 'general',
    label: '头像',
    description: '自定义 Bot 头像样式与柔和背景色。',
    keywords: ['avatar', 'icon', 'color', 'thumbs', '头像', '背景色']
  },
  {
    categoryId: 'general',
    label: '启用状态',
    description: '控制是否在侧栏中显示；暂停后仍保留本地文件。',
    keywords: ['enabled', 'pause', 'rail', 'hide', '启用', '暂停']
  },
  {
    categoryId: 'general',
    label: '托管目录',
    description: '复制路径或在文件管理器中打开 Bot 目录。',
    keywords: ['folder', 'path', 'copy', 'workspace', '目录', '文件夹', '路径']
  },
  {
    categoryId: 'general',
    label: '删除 Bot',
    description: '永久删除此 Bot 及其本地目录内的全部文件。',
    keywords: ['delete', 'remove', 'danger', '删除']
  },
  {
    categoryId: 'model',
    label: '默认模型',
    description: '选择新对话启动时默认使用的智能体与模型。',
    keywords: ['model', 'agent', 'provider', '模型', '智能体']
  },
  {
    categoryId: 'model',
    label: '权限模式',
    description: '与聊天相同、请求批准、接受编辑或完全访问。',
    keywords: ['permission', 'read', 'write', 'worktree', '权限']
  },
  {
    categoryId: 'soul',
    label: 'SOUL.md',
    description: '定义 Bot 身份、风格与行为边界的常驻指令。',
    keywords: ['soul', 'prompt', 'instructions', 'user.md', '灵魂', '人设', '共享画像']
  },
  {
    categoryId: 'memory',
    label: '记忆管理',
    description: '管理 MEMORY.md 长期记忆卡片并查看历史记忆变更。',
    keywords: ['memory', 'changelog', 'history', '记忆', '历史记忆']
  },
  {
    categoryId: 'connectors',
    label: '连接器',
    description: 'GitHub、Google (Gmail) 等外部平台连接状态与单 Bot 启用范围。',
    keywords: ['connectors', 'github', 'google', 'gmail', 'slack', 'linear', '连接器']
  },
  {
    categoryId: 'tools',
    label: '工具',
    description: '继承全局或仅勾选此 Bot 启用的全局 MCP 工具。',
    keywords: ['mcp', 'tools', '工具', '服务器']
  },
  {
    categoryId: 'skills',
    label: '技能',
    description: '继承全局或仅勾选此 Bot 启用的全局技能。',
    keywords: ['skills', 'skill.md', '技能']
  }
]

export function botSettingsCategories(_language?: AppLanguage): SettingsCategory[] {
  return BOT_SETTINGS_CATEGORIES
}

export function botSettingsSearchIndex(_language?: AppLanguage): SettingsSearchEntry[] {
  return BOT_SETTINGS_SEARCH_INDEX
}
