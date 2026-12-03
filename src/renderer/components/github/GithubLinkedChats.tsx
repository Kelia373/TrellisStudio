import { useEffect, useMemo } from 'react'
import { useShallow } from 'zustand/shallow'
import { Bot, ChevronRight } from '@/components/icons'
import { openAgentChatInOwnProject } from '@/lib/open-agent-chat'
import { useAcpStore } from '@/stores/acp-store'
import {
  type GithubChatLink,
  type GithubHandoffAction,
  hydrateGithubChatLinks,
  useGithubChatLinksStore
} from '@/stores/github-chat-links-store'

const ACTION_LABEL: Record<GithubHandoffAction, string> = {
  start: 'Start working',
  ask: 'Ask',
  review: 'Review',
  fix_ci: 'Fix CI',
  resolve_comments: 'Resolve comments'
}

const NO_LINKS: GithubChatLink[] = []

export interface LinkedChat {
  link: GithubChatLink
  /** The chat's title; empty when it has none yet. */
  title: string
}

/** Chats started from this item (newest first). Chats that were deleted drop out. */
export function useGithubLinkedChats(projectId: string | null, itemId: string): LinkedChat[] {
  useEffect(() => {
    if (projectId) void hydrateGithubChatLinks(projectId)
  }, [projectId])
  const links = useGithubChatLinksStore((s) => (projectId && s.byProject[projectId]) || NO_LINKS)
  const itemLinks = useMemo(
    () => links.filter((l) => l.itemId === itemId).reverse(),
    [links, itemId]
  )
  // Title per linked chat; undefined once the chat is gone (deleted, or a
  // rolled-back launch). Narrow so streaming in other chats does not re-render.
  const titles = useAcpStore(
    useShallow((s) =>
      itemLinks.map((l) => {
        if (s.sessions[l.sessionId]) return s.sessions[l.sessionId].title ?? ''
        return s.sessionIndex.find((e) => e.id === l.sessionId)?.title
      })
    )
  )
  return itemLinks.flatMap((link, i) => {
    const title = titles[i]
    return title === undefined ? [] : [{ link, title }]
  })
}

/** The linked chats as rows; each opens its chat. Renders `empty` (or nothing) without any. */
export function GithubLinkedChats({
  chats,
  empty = null
}: {
  chats: LinkedChat[]
  empty?: React.ReactNode
}): React.JSX.Element | null {
  if (chats.length === 0) return <>{empty}</>
  return (
    <section aria-labelledby="github-linked-chats" className="flex flex-col gap-1.5">
      <h2 id="github-linked-chats" className="text-sm font-medium text-foreground">
        Linked chats
      </h2>
      <ul className="flex flex-col divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
        {chats.map(({ link, title }) => (
          <li key={link.sessionId}>
            <button
              type="button"
              onClick={() => openAgentChatInOwnProject(link.sessionId, 'github.linkedChats')}
              className="group flex min-h-10 w-full min-w-0 items-center gap-2 px-4 py-2 text-left text-sm transition-colors duration-150 ease-out hover:bg-foreground/[0.03] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring pointer-coarse:min-h-11"
            >
              <Bot size={16} aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-medium text-foreground">
                {ACTION_LABEL[link.action]}
              </span>
              {link.headSha && (
                <code
                  title={`Reviewed commit ${link.headSha}`}
                  className="shrink-0 rounded bg-muted px-1 font-mono text-2xs text-muted-foreground"
                >
                  {link.headSha.slice(0, 7)}
                </code>
              )}
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {title || 'Agent chat'}
              </span>
              <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground transition-colors duration-150 ease-out group-hover:text-foreground">
                Open
                <ChevronRight size={14} aria-hidden="true" />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
