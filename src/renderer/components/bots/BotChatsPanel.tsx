/**
 * Bot workspace right-panel Chats view:
 * - Unified 4-tab shell with top-right instant "+ 新建聊天" action (0ms draft).
 * - Compact search bar filtering across main, task/collaboration and history chats.
 * - Pinned Main chat with live status dot and one-click "重新开始主聊天".
 * - Clean hairline-divided groups distinguishing collaboration/task sessions
 *   from ordinary conversation history.
 */

import { useMemo, useState } from 'react'
import { BotSidePanelShell } from '@/components/bots/BotSidePanelShell'
import { type BotChatLiveState, BotChatRow } from '@/components/bots/chats/BotChatRow'
import { RestartMainChatDialog } from '@/components/bots/RestartMainChatDialog'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { deleteConversation } from '@/components/chat/delete-conversation'
import { Chat, Home, MessageSquare, Plus, RotateCcw, Search, Trash2, X } from '@/components/icons'
import { useOpenChatSessionId } from '@/components/shell/use-project-chats'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  FOCUS_RING_CLASS,
  PANEL_FIELD_CLASS,
  PANEL_FIELD_ICON_CLASS,
  PANEL_ICON_BUTTON_CLASS,
  SIDEBAR_SCROLL_CLASS
} from '@/components/ui/panel-styles'
import { type BotChatEntry, chatLabel, chatsOfBot } from '@/lib/bot-chats'
import { effectiveBotChatEntries, useBotHomeTxnStore } from '@/lib/bot-home-txn'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { agentChatTabId, useWorkspaceStore } from '@/stores/workspace-store'

function displayChatTitle(entry: BotChatEntry): string {
  const raw = chatLabel(entry)
  return raw === 'Untitled chat' ? '未命名聊天' : raw
}

function isCollabKind(entry: BotChatEntry): boolean {
  return (
    entry.botSessionKind === 'task' ||
    entry.botSessionKind === 'group' ||
    entry.botSessionKind === 'automation'
  )
}

export function BotChatsPanel({ botSlug }: { botSlug: string }): React.JSX.Element {
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const sessions = useAcpStore((state) => state.sessions)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const openBotChat = useBotWorkspaceStore((state) => state.openBotChat)
  const openBotDraft = useBotWorkspaceStore((state) => state.openBotDraft)
  const openMainChat = useBotWorkspaceStore((state) => state.openMainChat)
  const restartMainChat = useBotWorkspaceStore((state) => state.restartMainChat)
  const openChatId = useOpenChatSessionId()
  const [query, setQuery] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string } | null>(null)
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false)

  const bot = bots.find((item) => item.slug === botSlug)
  const pendingHomeReset = useBotHomeTxnStore((state) => state.pendingReset)
  const { home, chats } = useMemo(() => {
    void pendingHomeReset
    return chatsOfBot(effectiveBotChatEntries(sessionIndex), botSlug)
  }, [sessionIndex, botSlug, pendingHomeReset])
  const trimmedQuery = query.trim().toLowerCase()

  const liveStateOf = (sessionId: string): BotChatLiveState => {
    const live = sessions?.[sessionId]
    const entry = sessionIndex.find((item) => item.id === sessionId)
    if (live?.status === 'error' || entry?.status === 'error') return 'error'
    if (entry?.turnActive) return 'running'
    return 'idle'
  }

  const homeMatches = useMemo(() => {
    if (!home) return false
    if (!trimmedQuery) return true
    return (
      displayChatTitle(home).toLowerCase().includes(trimmedQuery) || '主聊天'.includes(trimmedQuery)
    )
  }, [home, trimmedQuery])

  const filteredChats = useMemo(() => {
    if (!trimmedQuery) return chats
    return chats.filter((entry) => displayChatTitle(entry).toLowerCase().includes(trimmedQuery))
  }, [chats, trimmedQuery])
  const collabChats = useMemo(
    () => filteredChats.filter((entry) => isCollabKind(entry)),
    [filteredChats]
  )
  const regularChats = useMemo(
    () => filteredChats.filter((entry) => !isCollabKind(entry)),
    [filteredChats]
  )

  const totalCount = (home ? 1 : 0) + chats.length
  const hasMatches = homeMatches || filteredChats.length > 0

  const requestDelete = (entry: BotChatEntry): void => {
    setPendingDelete({ id: entry.id, title: displayChatTitle(entry) })
  }

  const confirmDelete = (): void => {
    if (!pendingDelete) return
    const id = pendingDelete.id
    setPendingDelete(null)
    // Close any open tab for the chat (and every session folded into it),
    // then persist the deletion and drop the entries from the index.
    const workspace = useWorkspaceStore.getState()
    workspace.removeTab(agentChatTabId(id))
    const deletedIds = deleteConversation(id, 'bot-chats-panel-delete-chat')
    for (const memberId of deletedIds) workspace.removeTab(agentChatTabId(memberId))
  }

  const requestRestartMainChat = (): void => {
    if (!bot) return
    setRestartConfirmOpen(true)
  }

  const confirmRestartMainChat = (): void => {
    setRestartConfirmOpen(false)
    if (bot) restartMainChat(bot)
  }

  const mainChatMenu = home ? (
    <>
      <ContextMenuItem
        onSelect={() => {
          if (bot) openBotChat(bot, home.id)
        }}
      >
        <MessageSquare className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        打开会话
      </ContextMenuItem>
      <ContextMenuItem onSelect={requestRestartMainChat}>
        <RotateCcw className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        重新开始
      </ContextMenuItem>
    </>
  ) : null

  const chatMenu = (entry: BotChatEntry): React.JSX.Element => (
    <>
      <ContextMenuItem
        onSelect={() => {
          if (bot) openBotChat(bot, entry.id)
        }}
      >
        <MessageSquare className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        打开会话
      </ContextMenuItem>
      <ContextMenuItem variant="destructive" onSelect={() => requestDelete(entry)}>
        <Trash2 className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        删除会话
      </ContextMenuItem>
    </>
  )

  const placeholderMainChatMenu = (
    <>
      <ContextMenuItem
        onSelect={() => {
          if (bot) void openMainChat(bot)
        }}
      >
        <MessageSquare className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        打开会话
      </ContextMenuItem>
      <ContextMenuItem onSelect={requestRestartMainChat}>
        <RotateCcw className="mr-2 size-3.5 shrink-0" aria-hidden="true" />
        重新开始
      </ContextMenuItem>
    </>
  )

  const headerActions = bot ? (
    <button
      type="button"
      data-testid="bot-chats-new-button"
      onClick={() => openBotDraft(bot)}
      aria-label="新建聊天"
      title="新建聊天"
      className={PANEL_ICON_BUTTON_CLASS}
    >
      <Plus size={14} aria-hidden="true" />
    </button>
  ) : undefined

  const subHeader =
    totalCount > 0 ? (
      <div className="shrink-0 border-b-[0.5px] border-border px-3 py-2">
        <div className="relative">
          <Search size={13} aria-hidden="true" className={PANEL_FIELD_ICON_CLASS} />
          <input
            type="text"
            aria-label="搜索会话"
            placeholder="搜索会话标题…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={cn(PANEL_FIELD_CLASS, 'h-7 w-full pr-7 pl-7')}
          />
          {query ? (
            <button
              type="button"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
              className={cn(
                'absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    ) : undefined

  return (
    <>
      <BotSidePanelShell
        botSlug={botSlug}
        activeTab="chats"
        testId="bot-chats-panel"
        headerActions={headerActions}
        subHeader={subHeader}
      >
        <div
          className={cn(
            SIDEBAR_SCROLL_CLASS,
            'flex h-full min-h-0 flex-col overflow-y-auto overflow-x-hidden'
          )}
        >
          {totalCount === 0 ? (
            <div className="m-auto flex max-w-[16rem] flex-col items-center gap-2.5 px-4 text-center">
              <span className="flex size-9 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground">
                <Chat size={16} aria-hidden="true" />
              </span>
              <div className="flex flex-col gap-1">
                <p className="text-xs font-medium text-foreground">还没有聊天记录</p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  向该 Bot 发送第一条消息，开启它的主聊天或新建独立对话。
                </p>
              </div>
              {bot ? (
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  onClick={() => void openMainChat(bot)}
                >
                  <Plus size={12} aria-hidden="true" />
                  开始首次对话
                </Button>
              ) : null}
            </div>
          ) : !hasMatches ? (
            <div className="m-auto flex max-w-[15rem] flex-col items-center gap-2 px-4 text-center">
              <p className="text-xs font-medium text-foreground">没有匹配的会话</p>
              <p className="text-2xs text-muted-foreground">换个关键词，或清空当前搜索条件。</p>
              <Button type="button" size="xs" variant="secondary" onClick={() => setQuery('')}>
                清空搜索
              </Button>
            </div>
          ) : (
            <div className="divide-y-[0.5px] divide-border">
              {!trimmedQuery || homeMatches ? (
                <section aria-label="主聊天" className="flex flex-col py-2">
                  <div className="flex items-center justify-between px-3 pb-1">
                    <h3 className="text-2xs font-medium text-muted-foreground">置顶主聊天</h3>
                  </div>
                  <div>
                    {home ? (
                      <BotChatRow
                        title="主聊天"
                        subtitle={displayChatTitle(home)}
                        isHome
                        lastActivityAt={home.lastActivityAt}
                        active={openChatId === home.id}
                        liveState={liveStateOf(home.id)}
                        onOpen={() => {
                          if (bot) openBotChat(bot, home.id)
                        }}
                        menu={mainChatMenu}
                        trailingAction={
                          bot ? (
                            <button
                              type="button"
                              aria-label="重新开始主聊天"
                              title="重新开始主聊天"
                              onClick={(event) => {
                                event.stopPropagation()
                                requestRestartMainChat()
                              }}
                              className={cn(
                                'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100',
                                FOCUS_RING_CLASS
                              )}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                            </button>
                          ) : undefined
                        }
                      />
                    ) : (
                      <ContextMenu>
                        <ContextMenuTrigger asChild>
                          <button
                            type="button"
                            onClick={() => {
                              if (bot) void openMainChat(bot)
                            }}
                            className={cn(
                              'flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.03] hover:text-foreground',
                              FOCUS_RING_CLASS
                            )}
                          >
                            <Home size={13} aria-hidden="true" className="shrink-0" />
                            <span className="min-w-0 flex-1 truncate">开启主聊天</span>
                            <Plus size={12} aria-hidden="true" className="shrink-0" />
                          </button>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="w-40">
                          {placeholderMainChatMenu}
                        </ContextMenuContent>
                      </ContextMenu>
                    )}
                  </div>
                </section>
              ) : null}

              {collabChats.length > 0 ? (
                <section aria-label="协作与任务会话" className="flex flex-col py-2">
                  <div className="flex items-center justify-between px-3 pb-1">
                    <h3 className="text-2xs font-medium text-muted-foreground">协作与任务会话</h3>
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {collabChats.length}
                    </span>
                  </div>
                  <div className="divide-y-[0.5px] divide-border/50">
                    {collabChats.map((entry) => (
                      <BotChatRow
                        key={entry.id}
                        title={displayChatTitle(entry)}
                        kind={entry.botSessionKind}
                        lastActivityAt={entry.lastActivityAt}
                        active={openChatId === entry.id}
                        liveState={liveStateOf(entry.id)}
                        onOpen={() => {
                          if (bot) openBotChat(bot, entry.id)
                        }}
                        menu={chatMenu(entry)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {regularChats.length > 0 ? (
                <section aria-label="历史对话" className="flex flex-col py-2">
                  <div className="flex items-center justify-between px-3 pb-1">
                    <h3 className="text-2xs font-medium text-muted-foreground">历史对话</h3>
                    <span className="text-2xs tabular-nums text-muted-foreground">
                      {regularChats.length}
                    </span>
                  </div>
                  <div className="divide-y-[0.5px] divide-border/50">
                    {regularChats.map((entry) => (
                      <BotChatRow
                        key={entry.id}
                        title={displayChatTitle(entry)}
                        lastActivityAt={entry.lastActivityAt}
                        active={openChatId === entry.id}
                        liveState={liveStateOf(entry.id)}
                        onOpen={() => {
                          if (bot) openBotChat(bot, entry.id)
                        }}
                        menu={chatMenu(entry)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </div>
      </BotSidePanelShell>
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title="删除会话"
        message={
          pendingDelete
            ? `确定要删除“${pendingDelete.title}”吗？聊天记录将被永久移除，无法恢复。`
            : ''
        }
        confirmLabel="删除"
        cancelLabel="取消"
        variant="danger"
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />
      <RestartMainChatDialog
        open={restartConfirmOpen}
        botName={bot?.name}
        onCancel={() => setRestartConfirmOpen(false)}
        onConfirm={confirmRestartMainChat}
      />
    </>
  )
}
