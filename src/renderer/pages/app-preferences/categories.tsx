import {
  BarChart3,
  Bot,
  GitBranch,
  Info,
  Keyboard,
  KeyRound,
  Layers,
  Network,
  Plug,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  Zap
} from '@/components/icons'
import type { SettingsCategory } from '@/components/settings/SettingsLayout'
import { translateText } from '@/lib/i18n'
import { isTauriContext } from '@/lib/tauri-runtime'
import type { AppLanguage } from '@/types/settings'

export { appPrefSearchIndex } from './search-index'

const RAIL_ICON_SIZE = 14

/**
 * The Settings pages, in rail order. Preferences and Terminal have no group,
 * keeping core workspace settings above the Agents and App groups without a
 * redundant single-item group heading.
 */
const APP_PREF_CATEGORIES: SettingsCategory[] = [
  {
    id: 'preferences',
    label: 'Preferences',
    description: 'How Trellis looks, when it notifies you, where links open and how files save.',
    icon: <Sliders size={RAIL_ICON_SIZE} />
  },
  {
    id: 'terminal',
    label: 'Terminal',
    description: 'How terminals draw text, default shell, saved profiles, and advanced options.',
    icon: <Terminal size={RAIL_ICON_SIZE} />
  },
  {
    id: 'provider',
    group: 'Agents',
    label: 'Accounts',
    description: 'The accounts that agent chats use, and how much of each limit is used.',
    icon: <KeyRound size={RAIL_ICON_SIZE} />
  },
  {
    id: 'model-pools',
    group: 'Agents',
    label: '路由池',
    description: '自定义模型路由池、优先级槽位、切前确认与全局共享冷却。',
    icon: <Layers size={RAIL_ICON_SIZE} />
  },
  {
    id: 'ai-agents',
    group: 'Agents',
    label: 'Agents',
    description: 'The agents Trellis can start, and how long their chats may run.',
    icon: <Bot size={RAIL_ICON_SIZE} />
  },
  {
    id: 'subagents',
    group: 'Agents',
    label: 'Sub-agents',
    description: 'Agents your chats can hand work to, and what each one runs with.',
    icon: <GitBranch size={RAIL_ICON_SIZE} />
  },
  {
    id: 'skills',
    group: 'Agents',
    label: 'Skills',
    description:
      'Skills in your home folder and in the open project. The slash menu uses this list.',
    icon: <Sparkles size={RAIL_ICON_SIZE} />
  },
  {
    id: 'mcp-servers',
    group: 'Agents',
    label: 'MCP tools',
    description: 'External MCP servers and tools that new agent chats can call.',
    icon: <Network size={RAIL_ICON_SIZE} />
  },
  {
    id: 'controls',
    group: 'Agents',
    label: 'Controls & permissions',
    description: 'Browser and desktop control rules, allowed sites and apps, and approval prompts.',
    icon: <ShieldCheck size={RAIL_ICON_SIZE} />
  },
  {
    id: 'usage',
    group: 'Agents',
    label: 'Usage',
    description:
      'Historical token consumption, cache efficiency, and estimated cost across accounts.',
    icon: <BarChart3 size={RAIL_ICON_SIZE} />
  },
  {
    id: 'troupe-mcp',
    group: 'App',
    label: 'External MCP access',
    description:
      'Expose Trellis as an MCP server so external AI apps like Claude Code, Cursor, or ChatGPT can connect and drive chats.',
    icon: <Plug size={RAIL_ICON_SIZE} />
  },
  {
    id: 'shortcuts',
    group: 'App',
    label: 'Keyboard shortcuts',
    description: 'Select a shortcut, then press the new keys. Esc cancels.',
    icon: <Keyboard size={RAIL_ICON_SIZE} />
  },
  {
    id: 'experimental',
    group: 'App',
    label: 'Experimental',
    description: 'Early clients and features to try on this device.',
    icon: <Zap size={RAIL_ICON_SIZE} />
  },
  {
    id: 'about',
    group: 'App',
    label: 'About',
    description: 'Your version, how Trellis updates, logs for bug reports, and a full reset.',
    icon: <Info size={RAIL_ICON_SIZE} />
  }
]

// The web client updates with its server (issue #843) and can reconfigure
// that server (gh-1105), so About describes a different set of parts there.
const WEB_ABOUT_DESCRIPTION = 'This Trellis server, logs for bug reports, and a full reset.'

export interface AppPrefCategoryOptions {
  /**
   * Whether the Experimental page currently has any visible control.
   * The desktop app always has the experimental Turbo Comu switch now, so
   * Experimental defaults to visible on every runtime; callers may still hide
   * it explicitly when a runtime has nothing to offer.
   */
  showExperimental?: boolean
}

/** Pages for the current runtime and display language. */
export function appPrefCategories(
  language: AppLanguage = 'en',
  options?: AppPrefCategoryOptions
): SettingsCategory[] {
  const isDesktop = isTauriContext()
  const showExperimental = options?.showExperimental ?? true
  const runtimeCategories = APP_PREF_CATEGORIES.filter(
    (category) => showExperimental || category.id !== 'experimental'
  ).map((category) =>
    !isDesktop && category.id === 'about'
      ? { ...category, description: WEB_ABOUT_DESCRIPTION }
      : category
  )

  if (language === 'en') return runtimeCategories

  return runtimeCategories.map((category) => ({
    ...category,
    label: translateText(category.label, language),
    description: category.description ? translateText(category.description, language) : undefined,
    group: category.group ? translateText(category.group, language) : undefined
  }))
}
