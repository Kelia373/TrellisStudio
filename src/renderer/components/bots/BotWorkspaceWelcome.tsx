/**
 * Welcome canvas rendered inside a Bot's isolated workspace pane when it has
 * no open tabs yet.
 *
 * Reuses the ordinary home AgentLauncher composer (no separate launch path):
 * its hero is replaced by the bot's DiceBear Thumbs avatar, name and SOUL.md
 * excerpt (when authored), and the composer starts on the bot's bound
 * agent/model/thought level. Sending creates a chat as the bot in the bot's
 * own folder; the first send becomes the bot's home chat when none exists.
 */

import { useEffect, useState } from 'react'
import { AgentLauncher } from '@/components/agents/AgentLauncher'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotStarterPromptCard } from '@/components/bots/BotStarterPromptCard'
import { useBotTemplates } from '@/hooks/use-bot-templates'
import { chatsOfBot } from '@/lib/bot-chats'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import { findBotTemplate } from '@/lib/bot-templates'
import { BOT_FILE_TARGETS, readBotFile } from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

export interface BotWorkspaceWelcomeProps {
  botSlug: string
  paneId: string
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

export function BotWorkspaceWelcome({
  botSlug,
  paneId
}: BotWorkspaceWelcomeProps): React.JSX.Element {
  const bot = useBotWorkspaceStore((state) => state.bots.find((item) => item.slug === botSlug))
  const draftHome = useBotWorkspaceStore((state) => state.draftHomeByBot[botSlug] === true)
  const draftSeed = useBotWorkspaceStore((state) => state.draftSeedByBot[botSlug])
  const homeTxn = useBotHomeTxnStore((state) => state.draftTxnByBot[botSlug])
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const pendingReset = useBotHomeTxnStore((state) => state.pendingReset[botSlug]?.txnId)
  const [excerpt, setExcerpt] = useState<string | null>(null)
  const templateId = bot?.templateId ?? null
  const { templates } = useBotTemplates(Boolean(templateId))
  const starterTemplate = findBotTemplate(templateId, templates)
  const [seed, setSeed] = useState<{ text: string; nonce: number } | null>(null)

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

  // A home draft is consumed by its first send (which opens the chat and
  // unmounts this welcome) or abandoned when the welcome goes away. Either way
  // the pending marker must not leak onto a later blank chat for this bot.
  useEffect(() => {
    if (!draftHome) return
    return () => {
      if (useBotWorkspaceStore.getState().draftHomeByBot[botSlug] === true) {
        useBotWorkspaceStore.getState().clearBotDraftHome(botSlug)
      }
    }
  }, [draftHome, botSlug])

  // A draft opened from a real session keeps that working-copy seed until the
  // launcher is launched or abandoned; a later draft never inherits it.
  useEffect(() => {
    if (!draftSeed) return
    return () => {
      useBotWorkspaceStore.getState().clearBotDraftSeed(botSlug, draftSeed)
    }
  }, [draftSeed, botSlug])

  if (!bot) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-background px-6 text-center">
        <p className="text-sm text-muted-foreground">No bots yet.</p>
      </div>
    )
  }

  // Pending reset hides a stale host home pin without mutating the index.
  void pendingReset
  const homeExists = chatsOfBot(effectiveBotChatEntries(sessionIndex), bot.slug).home !== null
  const home = draftHome || !homeExists

  return (
    <div data-testid={`bot-welcome-${bot.slug}`} className="pointer-events-auto absolute inset-0">
      <AgentLauncher
        target={{
          kind: 'bot',
          paneId,
          slug: bot.slug,
          name: bot.name,
          folderPath: bot.folderPath,
          defaultWorkingDir: bot.defaultWorkingDir ?? null,
          ...(draftSeed ? { seedSession: { ...draftSeed, botSlug: bot.slug } } : {}),
          home,
          ...(home && homeTxn ? { homeTxn } : {}),
          binding: bot.engineBinding,
          permissionBias: bot.permissionBias
        }}
        hero={
          <div className="flex flex-col items-center gap-3 text-center">
            <BotAvatar avatar={bot.avatar} seed={bot.slug} size="xl" className="shadow-sm" />
            <h1 className="text-hero font-semibold tracking-tight text-foreground">{bot.name}</h1>
            <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
              {excerpt ?? 'A bot keeps its own instructions, memory and skills.'}
            </p>
            {starterTemplate ? (
              <BotStarterPromptCard
                template={starterTemplate}
                onPick={(prompt) => setSeed({ text: prompt, nonce: Date.now() })}
              />
            ) : null}
          </div>
        }
        seedText={seed?.text}
        seedNonce={seed?.nonce}
      />
    </div>
  )
}
