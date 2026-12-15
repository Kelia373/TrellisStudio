import { Bot as BotIcon, Brain, Plug, Settings, Sparkles, Wrench } from '@/components/icons'
import type { SettingsCategory } from '@/components/settings/SettingsLayout'
import { translateText } from '@/lib/i18n'
import type { SettingsSearchEntry } from '@/lib/settings-search'
import type { AppLanguage } from '@/types/settings'

export const BOT_SETTINGS_CATEGORIES: SettingsCategory[] = [
  {
    id: 'general',
    label: 'General',
    description: 'Avatar, name, visibility and managed folder.',
    icon: <Settings size={16} />,
    group: 'Bot'
  },
  {
    id: 'model',
    label: 'Model and permissions',
    description: 'The model this bot runs on and what it may change.',
    icon: <BotIcon size={16} />,
    group: 'Bot'
  },
  {
    id: 'soul',
    label: 'Soul',
    description: 'SOUL.md instructions, shared profile and compiled preview.',
    icon: <Sparkles size={16} />,
    group: 'Persona'
  },
  {
    id: 'memory',
    label: 'Memory',
    description: 'Memory strategy, MEMORY.md and topic notes.',
    icon: <Brain size={16} />,
    group: 'Persona'
  },
  {
    id: 'tools',
    label: 'Tools and skills',
    description: 'MCP servers and skill folders this bot can reach.',
    icon: <Wrench size={16} />,
    group: 'Access'
  },
  {
    id: 'connectors',
    label: 'Connectors',
    description: 'External channels and integrations for this bot.',
    icon: <Plug size={16} />,
    group: 'Access'
  }
]

export const BOT_SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
  {
    categoryId: 'general',
    label: 'Avatar',
    description: 'Customize bot avatar and background color.',
    keywords: ['avatar', 'icon', 'color', 'thumbs', '头像', '背景色']
  },
  {
    categoryId: 'general',
    label: 'Enabled',
    description: 'Offered in the Rail. A paused bot keeps its files.',
    keywords: ['enabled', 'pause', 'rail', 'hide', '启用', '暂停']
  },
  {
    categoryId: 'general',
    label: 'Bot folder',
    description: 'Copy path or open the bot folder in your file manager.',
    keywords: ['folder', 'path', 'copy', 'workspace', '目录', '文件夹', '路径']
  },
  {
    categoryId: 'general',
    label: 'Delete bot',
    description: 'Remove this bot and all its files.',
    keywords: ['delete', 'remove', 'danger', '删除']
  },
  {
    categoryId: 'model',
    label: 'Model',
    description: 'Choose the agent and model this bot runs on.',
    keywords: ['model', 'agent', 'provider', '模型', '智能体']
  },
  {
    categoryId: 'model',
    label: 'Permission',
    description: 'Read only, write in project, or write in a worktree.',
    keywords: ['permission', 'read', 'write', 'worktree', '权限']
  },
  {
    categoryId: 'soul',
    label: 'SOUL.md',
    description: 'Standing instructions that define how the bot works.',
    keywords: ['soul', 'prompt', 'instructions', 'user.md', 'preview', '灵魂', '预览']
  },
  {
    categoryId: 'memory',
    label: 'Memory',
    description: 'MEMORY.md and topic files under memory/.',
    keywords: ['memory', 'topic', 'notes', '记忆', '主题']
  },
  {
    categoryId: 'tools',
    label: 'Tools and skills',
    description: 'MCP servers and skills under skills/.',
    keywords: ['mcp', 'tools', 'skills', 'skill.md', '工具', '技能']
  },
  {
    categoryId: 'connectors',
    label: 'Connectors',
    description: 'External connectors registry status.',
    keywords: ['connectors', 'slack', 'github', 'linear', '连接器']
  }
]

export function botSettingsCategories(language: AppLanguage): SettingsCategory[] {
  return BOT_SETTINGS_CATEGORIES.map((category) => ({
    ...category,
    label: translateText(category.label, language),
    description: category.description ? translateText(category.description, language) : undefined,
    group: category.group ? translateText(category.group, language) : undefined
  }))
}

export function botSettingsSearchIndex(language: AppLanguage): SettingsSearchEntry[] {
  return BOT_SETTINGS_SEARCH_INDEX.map((entry) => ({
    ...entry,
    label: translateText(entry.label, language),
    description: entry.description ? translateText(entry.description, language) : undefined
  }))
}
