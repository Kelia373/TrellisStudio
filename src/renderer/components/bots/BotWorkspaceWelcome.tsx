/**
 * Dedicated welcome canvas rendered inside a Bot's isolated workspace pane
 * when it has no open tabs yet.
 *
 * Shows the bot's DiceBear Thumbs avatar, name, configured model/assets
 * summary, SOUL.md excerpt (when authored), and clean one-click entry points
 * into its main chat, a new chat, or full-screen Bot settings.
 */

import { useEffect, useState } from 'react'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { Home, MessageSquarePlus, Settings } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { formatBotModelSummary } from '@/lib/bot-model-binding'
import { BOT_FILE_TARGETS, readBotFile } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'

export interface BotWorkspaceWelcomeProps {
  botSlug: string
}

const DEFAULT_SOUL_PLACEHOLDERS = new Set([
  'What this bot is for, in a sentence or two.',
  'How it should approach a task: what it reads first, when it asks, what it says when done.',
  'What it should never do.'
])

/** Strip HTML comments and pull the first readable non-heading sentence from `SOUL.md`. */
export function soulExcerpt(content: string): string | null {
  let cleaned = content
  let prev: string
  do {
    prev = cleaned
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, '')
  } while (cleaned !== prev)

  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim()
    if (
      !line ||
      line.startsWith('#') ||
      line.startsWith('---') ||
      line.startsWith('<!--') ||
      DEFAULT_SOUL_PLACEHOLDERS.has(line)
    ) {
      continue
    }
    return line.length > 140 ? `${line.slice(0, 140)}…` : line
  }
  return null
}

export function BotWorkspaceWelcome({ botSlug }: BotWorkspaceWelcomeProps): React.JSX.Element {
  const bot = useBotWorkspaceStore((state) => state.bots.find((item) => item.slug === botSlug))
  const busySlug = useBotWorkspaceStore((state) => state.busySlug)
  const startBotChat = useBotWorkspaceStore((state) => state.startBotChat)
  const openBotSettings = useSettingsModalStore((state) => state.openBot)
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const [excerpt, setExcerpt] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setExcerpt(null)
    if (!botSlug) return
    void readBotFile(botSlug, BOT_FILE_TARGETS.soul).then((outcome) => {
      if (!alive || !outcome.ok || !outcome.data?.content) return
      setExcerpt(soulExcerpt(outcome.data.content))
    })
    return () => {
      alive = false
    }
  }, [botSlug])

  if (!bot) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-background px-6 text-center">
        <p className="text-sm text-muted-foreground">No bots yet.</p>
      </div>
    )
  }

  const busy = busySlug === bot.slug
  const modelSummary = formatBotModelSummary(bot.engineBinding, agentConfigs)

  return (
    <div
      data-testid={`bot-welcome-${bot.slug}`}
      className="pointer-events-auto flex h-full flex-col items-center justify-center bg-background px-6"
    >
      <div className="flex w-full max-w-md flex-col items-center text-center">
        <BotAvatar avatar={bot.avatar} seed={bot.slug} size="xl" className="mb-4 shadow-sm" />
        <h1 className="text-hero font-semibold tracking-tight text-foreground">{bot.name}</h1>
        <p className="mt-1.5 text-xs text-muted-foreground">{modelSummary}</p>
        <p className="mt-3 max-w-sm text-sm leading-relaxed text-muted-foreground">
          {excerpt ?? 'A bot keeps its own instructions, memory and skills.'}
        </p>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={() => void startBotChat(bot, true)}
          >
            <Home size={14} />
            Main chat
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void startBotChat(bot, false)}
          >
            <MessageSquarePlus size={14} />
            New chat
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => openBotSettings(bot.slug)}>
            <Settings size={14} />
            Bot settings
          </Button>
        </div>
      </div>
    </div>
  )
}
