import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatEntry } from '@/lib/bot-chats'
import type { BotView } from '@/lib/bots-api'
import { BotTreeItem } from './BotTreeItem'

vi.mock('@/components/shell/use-project-chats', () => ({
  useChatLiveState: () => ({ liveState: 'idle' })
}))

const BOT: BotView = {
  slug: 'arch',
  name: '架构Bot',
  avatar: null,
  engineBinding: { kind: 'acp', agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis',
  includeUserMd: true,
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  permissionBias: 'same-as-chat',
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

const HOME: BotChatEntry = {
  id: 's-home',
  title: '主会话记录',
  botSlug: 'arch',
  botHome: true,
  lastActivityAt: 100
}

function renderTree(onRestartMainChat = vi.fn()): ReturnType<typeof vi.fn> {
  render(
    <BotTreeItem
      bot={BOT}
      chats={{ home: HOME, chats: [] }}
      expanded
      active={false}
      busy={false}
      paused={false}
      openChatId={null}
      onToggle={vi.fn()}
      onSelectBot={vi.fn()}
      onRestartMainChat={onRestartMainChat}
      onNewChat={vi.fn()}
      onToggleEnabled={vi.fn()}
      onOpenSettings={vi.fn()}
      onOpenFolder={vi.fn()}
      onCopyPath={vi.fn()}
      onRequestDelete={vi.fn()}
      onOpenChat={vi.fn()}
      onDeleteChat={vi.fn()}
      onStartHome={vi.fn()}
    />
  )
  return onRestartMainChat
}

afterEach(() => {
  cleanup()
})

describe('BotTreeItem restart main chat confirmation', () => {
  it('asks before restarting from the bot right-click menu and only restarts on confirm', async () => {
    const onRestart = renderTree()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open 架构Bot' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart main chat' }))

    const firstDialog = await screen.findByRole('alertdialog')
    expect(firstDialog).toHaveTextContent('将结束「架构Bot」的当前主聊天并开启新的主聊天')
    expect(firstDialog).toHaveTextContent('旧对话会保留在历史记录中')
    expect(within(firstDialog).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(within(firstDialog).getByRole('button', { name: '确认重新开始' })).toBeInTheDocument()
    expect(onRestart).not.toHaveBeenCalled()

    fireEvent.click(within(firstDialog).getByRole('button', { name: '取消' }))
    expect(onRestart).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open 架构Bot' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart main chat' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认重新开始' }))
    expect(onRestart).toHaveBeenCalledTimes(1)
  })

  it('asks before restarting from the main chat row context menu', async () => {
    const onRestart = renderTree()
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Main chat' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(onRestart).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(onRestart).not.toHaveBeenCalled()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Main chat' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restart' }))
    const confirm = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirm).getByRole('button', { name: '确认重新开始' }))
    expect(onRestart).toHaveBeenCalledTimes(1)
  })
})
