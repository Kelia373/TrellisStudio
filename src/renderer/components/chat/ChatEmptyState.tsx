import { BotAvatar } from '@/components/bots/BotAvatar'
import { BotStarterPromptCard } from '@/components/bots/BotStarterPromptCard'
import { useBotTemplates } from '@/hooks/use-bot-templates'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import type { SessionId } from '@/lib/acp-api'
import { findBotTemplate } from '@/lib/bot-templates'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjectStore } from '@/stores/project-store'
import { CHAT_START_PHONE_HERO_CLASS, ChatStartHero } from './chat-start'
import { seedComposerDraft } from './use-composer-draft'

interface ChatEmptyStateProps {
  sessionId: SessionId
  /** Load a starter prompt into this chat's composer (AgentChatPanel seeds it). */
  onPickStarter?: (prompt: string) => void
}

/**
 * An empty chat (no messages yet): the same start screen as the agent
 * launcher. This part is the hero above the composer; AgentChatPanel puts it
 * in the top part of the start block (`ChatTimelineStage`), so the hero and
 * the composer sit where the launcher puts them.
 */
export function ChatEmptyState({
  sessionId,
  onPickStarter
}: ChatEmptyStateProps): React.JSX.Element {
  const isMobileShell = useMobileWebShell()
  const session = useAcpStore((s) => s.sessions?.[sessionId])
  const projectName = useProjectStore((s) =>
    session?.projectId ? s.projects.find((p) => p.id === session.projectId)?.name : undefined
  )
  const quick = session?.kind === 'quick'
  const botSlug = session?.botSlug
  const bot = useBotWorkspaceStore((s) =>
    botSlug ? s.bots.find((item) => item.slug === botSlug) : undefined
  )
  const templateId = bot?.templateId ?? null
  const { templates } = useBotTemplates(Boolean(templateId))
  const starterTemplate = findBotTemplate(templateId, templates)

  const handlePickStarter = (prompt: string): void => {
    if (onPickStarter) {
      onPickStarter(prompt)
      return
    }
    // Standalone empty state (no composer callback wired): seed the chat's
    // draft so the composer opens with the prompt once it mounts.
    seedComposerDraft(session?.projectId ?? '', sessionId, prompt)
  }

  return (
    <div
      className={
        isMobileShell
          ? CHAT_START_PHONE_HERO_CLASS
          : 'flex min-h-0 flex-1 flex-col items-center justify-end px-5'
      }
    >
      <ChatStartHero
        projectLabel={projectName ?? 'this folder'}
        headingLevel={2}
        isMobileShell={isMobileShell}
        quick={quick}
      >
        {bot ? (
          <div className="flex flex-col items-center gap-3 text-center">
            <BotAvatar avatar={bot.avatar} seed={bot.slug} size="xl" className="shadow-sm" />
            <h2 className="text-hero font-semibold tracking-tight text-foreground">{bot.name}</h2>
            <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
              A bot keeps its own instructions, memory and skills.
            </p>
            {starterTemplate ? (
              <BotStarterPromptCard template={starterTemplate} onPick={handlePickStarter} />
            ) : null}
          </div>
        ) : undefined}
      </ChatStartHero>
    </div>
  )
}
