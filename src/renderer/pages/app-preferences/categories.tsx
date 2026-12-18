import {
  Bookmark,
  Bot,
  GitBranch,
  Globe,
  Info,
  Keyboard,
  KeyRound,
  Monitor,
  Network,
  Plug,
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
 * The Settings pages, in rail order. Preferences has no group, so the rail
 * shows it above the first group label.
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
    group: 'Terminal',
    label: 'Terminal',
    description: 'How terminals draw text, and what new terminals start with.',
    icon: <Terminal size={RAIL_ICON_SIZE} />
  },
  {
    id: 'terminal-profiles',
    group: 'Terminal',
    label: 'Profiles',
    description:
      'Saved terminals with their own shell, arguments, folder and variables. Open one from the command palette.',
    icon: <Bookmark size={RAIL_ICON_SIZE} />
  },
  {
    id: 'provider',
    group: 'Agents',
    label: 'Accounts',
    description: 'The accounts that agent chats use, and how much of each limit is used.',
    icon: <KeyRound size={RAIL_ICON_SIZE} />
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
    label: 'MCP servers',
    description:
      'Servers that new agent chats can use. Each enabled server is offered when a chat starts.',
    icon: <Network size={RAIL_ICON_SIZE} />
  },
  {
    id: 'browser',
    group: 'Agents',
    label: 'Browser',
    description:
      'Which sites agents may browse without asking, and whether they keep logins between chats.',
    icon: <Globe size={RAIL_ICON_SIZE} />
  },
  {
    id: 'comu',
    group: 'Agents',
    label: 'Computer Use',
    description:
      'Which desktop apps agents may operate on this machine, virtual cursor settings, and OS permissions.',
    icon: <Monitor size={RAIL_ICON_SIZE} />
  },
  {
    id: 'troupe-mcp',
    group: 'App',
    label: 'Trellis MCP',
    description:
      'Let other AI apps, such as Claude Code, Cursor or ChatGPT, start and watch chats in Trellis. See which AI is connected and what it did.',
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

/** Pages for the current runtime and display language. */
export function appPrefCategories(language: AppLanguage = 'en'): SettingsCategory[] {
  const runtimeCategories = isTauriContext()
    ? APP_PREF_CATEGORIES
    : APP_PREF_CATEGORIES.map((category) =>
        category.id === 'about' ? { ...category, description: WEB_ABOUT_DESCRIPTION } : category
      )

  if (language === 'en') return runtimeCategories

  return runtimeCategories.map((category) => ({
    ...category,
    label: translateText(category.label, language),
    description: category.description ? translateText(category.description, language) : undefined,
    group: category.group ? translateText(category.group, language) : undefined
  }))
}
