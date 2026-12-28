import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChatEntry } from '@/lib/bot-chats'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { BotChatsPanel } from './BotChatsPanel'

const originalOpenBotChat = useBotWorkspaceStore.getState().openBotChat
const originalOpenBotDraft = useBotWorkspaceStore.getState().openBotDraft
const originalOpenMainChat = useBotWorkspaceStore.getState().openMainChat
const originalRestartMainChat = useBotWorkspaceStore.getState().restartMainChat
const originalDeleteHistorySession = useAcpStore.getState().deleteHistorySession
const originalRemoveTab = useWorkspaceStore.getState().removeTab

const BOT = {
  slug: 'arch',
  name: '架构Bot',
  avatar: null,
  engineBinding: { kind: 'acp' as const, agentId: 'agent-1', providerId: null, model: null },
  memoryMode: 'trellis' as const,
  includeUserMd: true,
  mcpMode: 'inherit' as const,
  mcpServerIds: [],
  skillMode: 'inherit' as const,
  skillNames: [],
  permissionBias: 'same-as-chat' as const,
  enabled: true,
  extraArgs: [],
  defaultWorkingDir: null,
  soulBytes: 0,
  memoryLines: 0,
  skills: [],
  folderPath: 'C:/data/bots/arch'
}

const chatEntry = (overrides: Partial<BotChatEntry>): BotChatEntry => ({
  id: 's-home',
  title: '主会话记录',
  botSlug: 'arch',
  lastActivityAt: 100,
  ...overrides
})

afterEach(() => {
  cleanup()
  useBotWorkspaceStore.setState({
    bots: [],
    loaded: false,
    openBotChat: originalOpenBotChat,
    openBotDraft: originalOpenBotDraft,
    openMainChat: originalOpenMainChat,
    restartMainChat: originalRestartMainChat
  })
  useAcpStore.setState({ sessionIndex: [], deleteHistorySession: originalDeleteHistorySession })
  useWorkspaceStore.setState({ removeTab: originalRemoveTab })
})

describe('BotChatsPanel', () => {
  it('lists the main chat first, separates collaboration chats, supports search and opens chats', async () => {
    const openBotChat = vi.fn()
    const openBotDraft = vi.fn()
    const restartMainChat = vi.fn()
    useBotWorkspaceStore.setState({
      bots: [BOT],
      loaded: true,
      openBotChat,
      openBotDraft,
      restartMainChat
    })
    useAcpStore.setState({
      sessionIndex: [
        chatEntry({ id: 's-2', title: '修复构建', botHome: false, lastActivityAt: 200 }),
        chatEntry({
          id: 's-task',
          title: '跨 Bot 派发任务',
          botHome: false,
          botSessionKind: 'task',
          lastActivityAt: 250
        }),
        chatEntry({ id: 's-home', title: '主会话记录', botHome: true, lastActivityAt: 50 }),
        chatEntry({ id: 's-3', title: '其他 Bot 的聊天', botSlug: 'ui', lastActivityAt: 300 })
      ] as never
    })

    render(<BotChatsPanel botSlug="arch" />)
    expect(screen.getByTestId('bot-side-panel-title')).toHaveTextContent('架构Bot')
    expect(screen.getByTestId('bot-side-panel-view-label')).toHaveTextContent('会话')
    expect(screen.queryByTestId('bot-side-panel-tabs')).not.toBeInTheDocument()

    const buttons = screen.getAllByRole('button')
    const labels = buttons.map((button) => button.getAttribute('aria-label'))
    expect(labels).toContain('主聊天')
    expect(labels).toContain('跨 Bot 派发任务')
    expect(labels).toContain('修复构建')
    expect(labels).not.toContain('其他 Bot 的聊天')
    expect(labels.indexOf('主聊天')).toBeLessThan(labels.indexOf('修复构建'))

    fireEvent.click(screen.getByRole('button', { name: '修复构建' }))
    expect(openBotChat).toHaveBeenCalledWith(BOT, 's-2')

    fireEvent.click(screen.getByRole('button', { name: '新建聊天' }))
    expect(openBotDraft).toHaveBeenCalledWith(BOT)

    // Restarting the main chat asks first: the dialog explains the old chat
    // stays in history; cancel changes nothing, confirm actually restarts.
    fireEvent.click(screen.getByRole('button', { name: '重新开始主聊天' }))
    let restartDialog = await screen.findByRole('alertdialog')
    expect(restartDialog).toHaveTextContent('旧对话会保留在历史记录中')
    expect(restartMainChat).not.toHaveBeenCalled()
    fireEvent.click(within(restartDialog).getByRole('button', { name: '取消' }))
    expect(restartMainChat).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '重新开始主聊天' }))
    restartDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(restartDialog).getByRole('button', { name: '确认重新开始' }))
    expect(restartMainChat).toHaveBeenCalledWith(BOT)

    fireEvent.change(screen.getByLabelText('搜索会话'), { target: { value: '构建' } })
    expect(screen.getByRole('button', { name: '修复构建' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '跨 Bot 派发任务' })).toBeNull()
  })

  it('shows a Chinese empty state and opens the main chat on click', () => {
    const openMainChat = vi.fn(async () => null)
    useBotWorkspaceStore.setState({ bots: [BOT], loaded: true, openBotChat: vi.fn(), openMainChat })
    useAcpStore.setState({ sessionIndex: [] })
    render(<BotChatsPanel botSlug="arch" />)
    expect(screen.getByText('还没有聊天记录')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '开始首次对话' }))
    expect(openMainChat).toHaveBeenCalledWith(BOT)
  })

  it('exposes the same 2-item right-click menus for the main chat and other chats', async () => {
    const openBotChat = vi.fn()
    const restartMainChat = vi.fn()
    const deleteHistorySession = vi.fn(async (id: string) => {
      useAcpStore.setState((state) => ({
        sessionIndex: state.sessionIndex.filter((entry) => entry.id !== id)
      }))
    })
    const removeTab = vi.fn()
    useBotWorkspaceStore.setState({
      bots: [BOT],
      loaded: true,
      openBotChat,
      openBotDraft: vi.fn(),
      restartMainChat
    })
    useWorkspaceStore.setState({ removeTab })
    useAcpStore.setState({
      deleteHistorySession,
      sessionIndex: [
        chatEntry({ id: 's-home', title: '主会话记录', botHome: true, lastActivityAt: 50 }),
        chatEntry({ id: 's-2', title: '修复构建', botHome: false, lastActivityAt: 200 })
      ] as never
    })

    render(<BotChatsPanel botSlug="arch" />)

    // Main chat: exactly 打开会话 and 重新开始.
    fireEvent.contextMenu(screen.getByRole('button', { name: '主聊天' }))
    const mainItems = await screen.findAllByRole('menuitem')
    expect(mainItems.map((node) => node.textContent)).toEqual(['打开会话', '重新开始'])
    fireEvent.click(screen.getByRole('menuitem', { name: '打开会话' }))
    expect(openBotChat).toHaveBeenCalledWith(BOT, 's-home')

    fireEvent.contextMenu(screen.getByRole('button', { name: '主聊天' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '重新开始' }))
    const restartDialog = await screen.findByRole('alertdialog')
    expect(restartMainChat).not.toHaveBeenCalled()
    fireEvent.click(within(restartDialog).getByRole('button', { name: '取消' }))
    expect(restartMainChat).not.toHaveBeenCalled()
    fireEvent.contextMenu(screen.getByRole('button', { name: '主聊天' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '重新开始' }))
    const confirmRestart = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmRestart).getByRole('button', { name: '确认重新开始' }))
    expect(restartMainChat).toHaveBeenCalledWith(BOT)

    // Other chat: exactly 打开会话 and 删除会话, with a danger confirm before delete.
    const otherRow = screen.getByRole('button', { name: '修复构建' })
    fireEvent.contextMenu(otherRow)
    const otherItems = await screen.findAllByRole('menuitem')
    expect(otherItems.map((node) => node.textContent)).toEqual(['打开会话', '删除会话'])
    fireEvent.click(screen.getByRole('menuitem', { name: '打开会话' }))
    expect(openBotChat).toHaveBeenCalledWith(BOT, 's-2')

    fireEvent.contextMenu(otherRow)
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }))
    const cancelDialog = await screen.findByRole('alertdialog')
    expect(deleteHistorySession).not.toHaveBeenCalled()
    fireEvent.click(within(cancelDialog).getByRole('button', { name: '取消' }))
    expect(deleteHistorySession).not.toHaveBeenCalled()

    fireEvent.contextMenu(otherRow)
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(deleteHistorySession).toHaveBeenCalledWith('s-2'))
    expect(removeTab).toHaveBeenCalledWith('chat-s-2')
    expect(useAcpStore.getState().sessionIndex.some((entry) => entry.id === 's-2')).toBe(false)
  })
})
